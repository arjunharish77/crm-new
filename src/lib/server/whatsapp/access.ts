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
// lead. A chat with no lead yet is for people who can see every lead.

export type WhatsAppUser = {
  id: string; tenantId: string | null; teamId?: string | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null;
  role?: { permissions?: unknown } | string | null;
} & Record<string, unknown>;

const ERRORS = {
  WHATSAPP_OFF: ["WhatsApp isn't switched on for this workspace.", 403],
  WHATSAPP_PAUSED: ["Sending is paused by Unnatify for now. Try again later.", 503],
  NOT_ALLOWED: ["Your role can't do this. Ask a workspace admin.", 403],
  CHAT_NOT_FOUND: ["This chat isn't available.", 404],
  LEAD_NOT_FOUND: ["This lead isn't available.", 404],
  NOT_FOUND: ["This item isn't available any more. Refresh and try again.", 404],
  LEAD_HAS_NO_PHONE: ["This lead has no valid phone number.", 400],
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

/** Whether this person may use WhatsApp at all, before the workspace's switch is looked at. */
export function mayUseWhatsApp(user: WhatsAppUser, need: "read" | "write" | "admin", partnersAllowed = false): boolean {
  if (!user.tenantId) return false;
  if (isPartner(user)) return partnersAllowed && need !== "admin" && canUseModule(user as never, "leads", need);
  return need === "admin" ? isAdmin(user) : canUseModule(user as never, "leads", need);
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

/** Adds "this user may open the chat" to a query on "WhatsAppConversation" (alias c); $1 must be the workspace id. */
export function chatScopeSql(user: WhatsAppUser, values: unknown[]): string {
  const lead = ['l.id = c."leadId"', 'l."tenantId" = $1', 'l."deletedAt" is null'];
  applyRecordScopeClause(lead, values, user as never, "LEAD", 1, "l");
  const linked = `exists (select 1 from "Lead" l where ${lead.join(" and ")})`;
  // A chat with no lead, or whose lead was deleted, is for the people who look after unknown numbers:
  // hidden with its lead, it would take the customer's next messages where nobody can read them.
  return isAdmin(user) || recordAccessLevel(user as never) === "ALL" ? `(not ${LIVE_LEAD_SQL} or ${linked})` : linked;
}

export const inTenant = <T>(user: { id: string; tenantId: string | null }, fn: (tx: Queryable) => Promise<T>) =>
  withTransaction({ id: user.id, tenantId: user.tenantId } as never, fn);

/** Work without a signed-in user (webhooks, the worker) still runs inside one workspace. */
export const asWorkspace = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenantContext({ tenantId, userId: null, roleId: null }, fn);
export const inWorkspace = <T>(tenantId: string, fn: (tx: Queryable) => Promise<T>) =>
  asWorkspace(tenantId, () => withTransaction({ id: "", tenantId } as never, fn));
