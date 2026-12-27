import type { Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { decideTenantCommunicationGate, featureStateFromSnapshot, isCommunicationFeatureOn, type CommunicationGateSnapshot } from "@/lib/communication-gates/registry";
import { canUseModule } from "@/lib/module-access";
import { SEND_ERRORS, type SendErrorCode } from "@/lib/whatsapp/rules";
import { FILE_ERRORS, type FileErrorCode } from "@/lib/whatsapp/files";
import { loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { applyRecordScopeClause, recordAccessLevel } from "@/lib/server/record-scope";

// Who may use WhatsApp, and when it's on (docs/crm/WHATSAPP_DESIGN.md, W3). A chat is as visible as its
// lead, or as an opportunity of that lead: the student's name, phone and email count as the opportunity's
// own fields (owner decision, 27 Dec 2026). A chat with no lead yet is for people who can see every lead.

export type WhatsAppUser = {
  id: string; tenantId: string | null; teamId?: string | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null;
  role?: { permissions?: unknown } | string | null;
} & Record<string, unknown>;

const ERRORS = {
  WHATSAPP_OFF: ["WhatsApp isn't switched on for this workspace.", 403],
  WHATSAPP_PAUSED: ["Sending is paused by Unnatify for now. Try again later.", 503],
  NOT_ALLOWED: ["Your role can't do this. Ask a workspace admin.", 403],
  CHAT_NOT_FOUND: ["This chat isn't available.", 404],
  CHAT_READ_ONLY: ["You can read this chat, but your role can't write in it.", 403],
  LEAD_NOT_FOUND: ["This lead isn't available.", 404],
  NOT_FOUND: ["This item isn't available any more. Refresh and try again.", 404],
  LEAD_HAS_NO_PHONE: ["This lead has no valid phone number.", 400],
  OPPORTUNITY_HAS_NO_PHONE: ["This opportunity has no valid phone number.", 400],
  LEAD_CLOSED: ["You can't open this chat's lead, so you can't change who owns it.", 403],
  NO_NUMBER: ["No WhatsApp number is connected yet. Ask a workspace admin.", 409],
  TEXT_REQUIRED: ["Write a message first.", 400],
  TEXT_TOO_LONG: ["The message is too long. WhatsApp allows 4,096 characters.", 400],
  CAPTION_TOO_LONG: ["The text with a file can have up to 1,024 characters. Send the rest as its own message.", 400],
  REQUEST_INVALID: ["Something in this request isn't valid. Refresh and try again.", 400],
  SENDING_TOO_FAST: ["You're sending messages very fast. Wait a minute, then carry on.", 429],
  CHAT_LINKED: ["This chat already belongs to a lead.", 409],
  FIELDS_REQUIRED: ["Fill in every field.", 400],
  ACCOUNT_IN_USE: ["This WhatsApp Business account is already connected.", 409],
  NUMBER_IN_USE: ["One of this account's numbers is already connected somewhere else.", 409],
  ACCESS_TOKEN_REFUSED: ["Meta doesn't accept this access token. It may be mistyped, expired or removed. Make a new permanent token and enter it here.", 400],
  ACCESS_TOKEN_LIMITED: ["The access token can't manage this WhatsApp account. Give its system user the account, with whatsapp_business_messaging and whatsapp_business_management.", 400],
  PAYMENT_METHOD_MISSING: ["Meta needs a payment method on this WhatsApp Business account. Add one in Meta Business settings.", 409],
  ACCOUNT_RESTRICTED: ["Meta has restricted this WhatsApp account. See Account quality in WhatsApp Manager.", 409],
  APP_SECRET_INVALID: ["Meta says the app secret doesn't belong to this access token's app.", 400],
  ACCOUNT_NOT_FOUND: ["Meta can't find this WhatsApp Business account with this access token.", 400],
  NO_NUMBERS: ["This WhatsApp Business account has no phone number yet. Add one in Meta first.", 400],
  META_UNAVAILABLE: ["Meta didn't answer. Try again in a minute.", 502],
  TEMPLATE_VARIABLES_INVALID: ["One of the template's fields isn't valid.", 400],
  TEMPLATE_DRAFT_INVALID: ["Something in this template isn't valid. Check the notes under the form.", 400],
  // The inbox page: assigning a chat changes its lead's owner; a chat that isn't a lead yet becomes one first.
  CHAT_NOT_A_LEAD: ["This chat isn't a lead yet. Add it as a lead or link it to one first.", 409],
  ASSIGNEE_NOT_FOUND: ["Choose someone who is active in this workspace.", 400],
  ALREADY_OWNER: ["That person already owns this lead.", 409],
  ASSIGN_REASON_REQUIRED: ["Say why you are assigning this chat.", 400],
  ASSIGN_WAITING_APPROVAL: ["An owner change for this lead is already waiting for approval.", 409],
  ASSIGN_LIMIT_REACHED: ["This lead's owner has been changed too often lately. Ask a workspace admin.", 409],
  LEAD_NAME_REQUIRED: ["Give the lead a name.", 400],
  LEAD_WITH_NUMBER_EXISTS: ["A lead with this number already exists. Link the chat to it instead.", 409],
  // A template's blanks (W12, W13), templates per number (W14) and numbers per team (W16).
  BLANK_LOCKED: ["A value of this template is set by your admin and can't be changed. Open the template again and send it as it is.", 400],
  BLANK_EMPTY: ["A field this template uses is empty, and the template has no fallback text for it. Ask a workspace admin.", 400],
  TEMPLATE_NOT_SET_UP: ["An admin needs to set up this template's blanks.", 409],
  OPPORTUNITY_REQUIRED: ["Choose which opportunity this message is about.", 400],
  OPPORTUNITY_NOT_FOUND: ["This opportunity isn't available for this lead.", 404],
  TEMPLATE_NOT_ON_NUMBER: ["This template may not be sent from this number. Choose another template, or ask a workspace admin.", 409],
  NUMBER_NOT_FOR_TEAM: ["Your team can't start chats from this number. Choose another one, or ask a workspace admin.", 403],
  TEAM_NOT_FOUND: ["One of these teams isn't in this workspace any more. Refresh and try again.", 400],
  TEAM_DEFAULT_NOT_ALLOWED: ["A team's default number must be one that team may use. Add the team to the number first.", 400],
  NUMBERS_INVALID: ["Choose numbers of this template's own WhatsApp account.", 400],
  // Every template type (W15): a heading's file, a coupon or login code.
  VALUE_TOO_LONG: ["A coupon code can have up to 20 characters (15 in a limited-time offer) and a login code up to 15. Shorten it.", 400],
  HEADER_FILE_TYPE: ["This template takes another type of file here: a JPG or PNG picture, an MP4 video, or a document such as a PDF, as its heading says.", 400],
  TEMPLATE_NO_FILE_BLANK: ["This template has no picture, video or file at this place.", 400],
  // A picture, video or file heading written in the CRM (owner, 26 Dec 2026): Meta reviews it with a sample file, uploaded under the Meta app's id.
  APP_ID_MISSING: ["This WhatsApp account has no App ID yet. Meta needs it to take the sample picture, video or file. Add it in Settings › WhatsApp › Accounts and numbers › Edit name or keys, then send the template again.", 409],
  APP_ID_REFUSED: ["Meta doesn't know this App ID with this access token. Check the App ID in Settings › WhatsApp › Accounts and numbers › Edit name or keys: it is at the top of the app's page in Meta for Developers, and it must be the app the access token was made for.", 400],
  SAMPLE_UPLOAD_NOT_ALLOWED: ["The access token isn't allowed to upload a file for this App ID. Check that the App ID is the one of the app the token was made for. If it is, give the token's system user that app (Manage app) in Meta Business settings, make a new token and enter it under Edit name or keys.", 400],
  SAMPLE_FILE_TYPE: ["Meta reviews a template with a JPG or PNG picture, an MP4 video or a PDF. Choose a sample of that type.", 400],
  SAMPLE_FILE_REFUSED: ["Meta didn't accept the sample file. Save it again as a JPG or PNG picture, an MP4 video or a PDF, and try once more.", 400],
} as const;
export type WhatsAppErrorCode = keyof typeof ERRORS | SendErrorCode | FileErrorCode;

export class WhatsAppError extends Error {
  readonly status: number;
  readonly userMessage: string;
  constructor(readonly code: WhatsAppErrorCode) {
    super(code);
    this.name = "WhatsAppError";
    const known = (ERRORS as Record<string, readonly [string, number]>)[code];
    this.userMessage = known ? known[0] : FILE_ERRORS[code as FileErrorCode] ?? SEND_ERRORS[code as SendErrorCode];
    this.status = known ? known[1] : code in FILE_ERRORS ? 400 : 409;
  }
}

/**
 * ON, OFF or PAUSED from the workspace's switches. The WhatsApp switch is read first: the emergency stop
 * and an inactive workspace pause a workspace that HAS WhatsApp, they never make one that doesn't look
 * merely paused (it could otherwise connect an account while the stop is on). Email reputation doesn't count.
 */
export function whatsAppStateOf(snapshot: CommunicationGateSnapshot, now: Date = new Date()): "ON" | "OFF" | "PAUSED" {
  if (!isCommunicationFeatureOn(featureStateFromSnapshot(snapshot, "COMMUNICATIONS_WHATSAPP", now))) return "OFF";
  const decision = decideTenantCommunicationGate({ ...snapshot, reputation: undefined }, { features: ["COMMUNICATIONS_WHATSAPP"], now });
  return decision.ok ? "ON" : decision.action === "HOLD" ? "PAUSED" : "OFF";
}

/** ON, OFF (not switched on for the workspace) or PAUSED (emergency stop, inactive workspace). */
export async function whatsAppState(client: Queryable, tenantId: string): Promise<"ON" | "OFF" | "PAUSED"> {
  return whatsAppStateOf(await loadTenantCommunicationGateSnapshot(client, tenantId));
}

const isAdmin = (user: WhatsAppUser) => user.isTenantAdmin === true || user.isPlatformAdmin === true;
/**
 * A partner's login. Owner, 24 Dec 2026: each workspace decides (Settings › WhatsApp, "Partner logins",
 * off by default). When it is on, a partner chats with its own leads only: the chat scope is the lead's,
 * unlinked chats stay with admins, and nothing a partner does needs the admin level.
 */
const isPartner = (user: WhatsAppUser) => user.isPartner === true || (!!user.role && typeof user.role === "object" && (user.role.permissions as { isPartnerRole?: unknown } | null | undefined)?.isPartnerRole === true);

/** A partner login, for rules that leave partners as they are (numbers per team, W16). */
export const isPartnerLogin = (user: WhatsAppUser): boolean => isPartner(user);

type Need = "read" | "write";
/** The Leads module of this person's role. What a chat does to a lead (link, add, assign) and what shows leads needs it. */
export const usesLeads = (user: WhatsAppUser, need: Need): boolean => canUseModule(user as never, "leads", need);
/** Whether opportunities open chats for this person. Never for a partner login: it chats with its own leads only. */
export const usesOpportunities = (user: WhatsAppUser, need: Need): boolean => !isPartner(user) && canUseModule(user as never, "opportunities", need);

/**
 * Whether this person may use WhatsApp at all, before the workspace's switch is looked at. Leads or
 * Opportunities at that level is enough (owner decision, 27 Dec 2026); which chats: `chatScopeSql`.
 */
export function mayUseWhatsApp(user: WhatsAppUser, need: "read" | "write" | "admin", partnersAllowed = false): boolean {
  if (!user.tenantId) return false;
  if (isPartner(user)) return partnersAllowed && need !== "admin" && usesLeads(user, need);
  return need === "admin" ? isAdmin(user) : usesLeads(user, need) || usesOpportunities(user, need);
}

/** The workspace's own choice for partner logins (false when it has never been set). */
export async function partnersAllowed(client: Queryable, tenantId: string): Promise<boolean> {
  return (await client.query<{ partnerAccess: boolean }>(`select "partnerAccess" from public."WhatsAppSettings" where "tenantId" = $1`, [tenantId])).rows[0]?.partnerAccess === true;
}

/** The workspace id, after checking that WhatsApp is on and the user may do this. */
export async function requireWhatsApp(client: Queryable, user: WhatsAppUser, need: "read" | "write" | "admin"): Promise<string> {
  // A partner never does anything at the admin level; refused before the database is asked.
  if (!user.tenantId || (isPartner(user) && need === "admin")) throw new WhatsAppError("NOT_ALLOWED");
  // A pause stops sending (checked when a message is sent), not reading.
  if ((await whatsAppState(client, user.tenantId)) === "OFF") throw new WhatsAppError("WHATSAPP_OFF");
  const partners = isPartner(user) ? await partnersAllowed(client, user.tenantId) : false;
  if (!mayUseWhatsApp(user, need, partners)) throw new WhatsAppError("NOT_ALLOWED");
  return user.tenantId;
}

/** True for a chat (alias c) whose lead is still there. A deleted lead's chat is a chat with someone who isn't a lead. */
export const LIVE_LEAD_SQL = `exists (select 1 from "Lead" x where x.id = c."leadId" and x."tenantId" = $1 and x."deletedAt" is null)`;

/** Sees every lead of the workspace: the Leads module and access to all records. */
export const opensEveryLead = (user: WhatsAppUser): boolean => usesLeads(user, "read") && recordAccessLevel(user as never) === "ALL";

/** "This person can open this lead" (a live one); `ref`: the lead's id in the query; $1 must be the workspace id. */
function openLeadArm(user: WhatsAppUser, values: unknown[], need: Need, ref = 'c."leadId"'): string | null {
  if (!usesLeads(user, need)) return null;
  const lead = [`l.id = ${ref}`, 'l."tenantId" = $1', 'l."deletedAt" is null'];
  applyRecordScopeClause(lead, values, user as never, "LEAD", 1, "l");
  return `exists (select 1 from "Lead" l where ${lead.join(" and ")})`;
}

/** What makes an opportunity (alias op) one this person can open; null when none is. $1 must be the workspace id. */
function openOpportunityRules(user: WhatsAppUser, values: unknown[], need: Need): string[] | null {
  if (!usesOpportunities(user, need)) return null;
  const rules = ['op."tenantId" = $1', 'op."deletedAt" is null', 'op."mergedIntoId" is null'];
  applyRecordScopeClause(rules, values, user as never, "OPPORTUNITY", 1, "op");
  return rules;
}

/**
 * Adds "this user may open the chat" to a query on "WhatsAppConversation" (alias c); $1 must be the workspace id.
 * They can open its lead, or a live opportunity of that lead (owner decision, 27 Dec 2026: the opportunity
 * counts as a record with a phone of its own). `need` "write": of the records their role lets them edit, to send.
 */
export function chatScopeSql(user: WhatsAppUser, values: unknown[], need: Need = "read"): string {
  const everything = recordAccessLevel(user as never) === "ALL", leads = usesLeads(user, need);
  const lead = openLeadArm(user, values, need);
  // Every lead is open already: its opportunities add nothing.
  const rules = leads && everything ? null : openOpportunityRules(user, values, need);
  const arms = [
    // A chat with no lead, or whose lead was deleted, is for the people who look after unknown numbers:
    // hidden with its lead, it would take the customer's next messages where nobody can read them.
    ...(leads && (isAdmin(user) || everything) ? [`not ${LIVE_LEAD_SQL}`] : []),
    ...(lead ? [lead] : []),
    ...(rules ? [`exists (select 1 from "Opportunity" op join "Lead" ol on ol.id = op."leadId" and ol."tenantId" = $1 and ol."deletedAt" is null where op."leadId" = c."leadId" and ${rules.join(" and ")})`] : []),
  ];
  return !arms.length ? "false" : arms.length === 1 ? arms[0] : `(${arms.join(" or ")})`;
}

/** "This person can open the chat's lead" as a value of a query on chats (alias c): "true" at once for someone who sees every lead. */
export const leadOpenSql = (user: WhatsAppUser, values: unknown[], ref?: string): string => (opensEveryLead(user) ? "true" : openLeadArm(user, values, "read", ref) ?? "false");

/**
 * A chat this person has through an opportunity while its lead is closed to them: the opportunity it links
 * to (the one changed last), and every one of that lead they can open.
 */
export type ClosedLead = { opportunityId: string | null; title: string | null; typeId: string | null; opportunityIds: ReadonlySet<string> };
export type ClosedLeads = ReadonlyMap<string, ClosedLead>;

/** Of these rows (`leadOpen` from `leadOpenSql`), the closed leads by lead id. Asks nothing when every lead is open. */
export async function closedLeads(client: Queryable, user: WhatsAppUser, rows: ReadonlyArray<{ leadId?: string | null; leadOpen?: boolean }>): Promise<ClosedLeads> {
  const ids = [...new Set(rows.flatMap((row) => (row.leadId && row.leadOpen === false ? [row.leadId] : [])))];
  if (!ids.length) return new Map();
  const values: unknown[] = [user.tenantId, ids];
  const rules = openOpportunityRules(user, values, "read");
  const found = rules ? (await client.query<{ id: string; leadId: string; title: string | null; typeId: string | null }>(
    `select op.id, op."leadId", op.title, op."opportunityTypeId" as "typeId" from "Opportunity" op where op."leadId" = any($2::text[]) and ${rules.join(" and ")} order by op."updatedAt" desc, op.id`, values)).rows : [];
  return new Map(ids.map((id) => {
    const own = found.filter((row) => row.leadId === id);
    return [id, { opportunityId: own[0]?.id ?? null, title: own[0]?.title ?? null, typeId: own[0]?.typeId ?? null, opportunityIds: new Set(own.map((row) => row.id)) }];
  }));
}

/** Whether this person may write to this lead from an opportunity of it (this one, when it is given). */
export const writesThroughOpportunity = (client: Queryable, user: WhatsAppUser, leadId: string, opportunityId?: string | null): Promise<boolean> => reachesOpportunity(client, user, "write", leadId, opportunityId);
/** Whether this person can open this opportunity, and it is this lead's. */
export const opensOpportunity = (client: Queryable, user: WhatsAppUser, leadId: string, opportunityId: string): Promise<boolean> => reachesOpportunity(client, user, "read", leadId, opportunityId);

async function reachesOpportunity(client: Queryable, user: WhatsAppUser, need: Need, leadId: string, opportunityId?: string | null): Promise<boolean> {
  const values: unknown[] = [user.tenantId, leadId];
  const rules = openOpportunityRules(user, values, need);
  if (!rules) return false;
  if (opportunityId) { values.push(opportunityId); rules.push(`op.id = $${values.length}`); }
  return !!(await client.query(`select 1 from "Opportunity" op join "Lead" l on l.id = op."leadId" and l."tenantId" = $1 and l."deletedAt" is null where op."leadId" = $2 and ${rules.join(" and ")} limit 1`, values)).rows[0];
}

export const inTenant = <T>(user: { id: string; tenantId: string | null }, fn: (tx: Queryable) => Promise<T>) =>
  withTransaction({ id: user.id, tenantId: user.tenantId } as never, fn);

/** Work without a signed-in user (webhooks, the worker) still runs inside one workspace. */
export const asWorkspace = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenantContext({ tenantId, userId: null, roleId: null }, fn);
export const inWorkspace = <T>(tenantId: string, fn: (tx: Queryable) => Promise<T>) =>
  asWorkspace(tenantId, () => withTransaction({ id: "", tenantId } as never, fn));
