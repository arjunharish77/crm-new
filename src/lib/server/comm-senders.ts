import { randomUUID, timingSafeEqual } from "crypto";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { appBaseUrlString } from "@/lib/app-url";
import { writeAuditRow } from "@/lib/server/audit-write";
import { connectionOf } from "@/lib/server/client-ip";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { CommGateError, assertCommunicationAction, loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { featureStateFromSnapshot, isCommunicationFeatureOn } from "@/lib/communication-gates/registry";
import { addressDomain, addressOnDomain, normalizeFromName, parseSenderAddress, sameAddress } from "@/lib/communication-senders/address";
import {
  AUTOMATION_PRINCIPALS,
  DEFAULT_PERSONAL_SENDER_CATEGORIES,
  SENDER_AUDIT,
  SENDER_CATEGORIES,
  SENDER_LIMITS,
  isSenderCategory,
  type SenderCategory,
  type SenderPrincipalType,
} from "@/lib/communication-senders/constants";
import {
  ROUTING_AUDIT,
  evaluateRoutingRules,
  type RoutingConditionMatcher,
  type RoutingContext,
  type RoutingOwnerFacts,
  type RoutingRecordFacts,
  type RoutingRule,
} from "@/lib/communication-senders/routing";
import {
  actorMayUseSender,
  domainBlockReason,
  replyToUsable,
  resolveSenderWithRouting,
  usableSenders,
  type RoutingDecision,
  type SenderActor,
  type SenderDomainRow,
  type SenderPermissionRow,
  type SenderResolution,
  type SenderRow,
  type SenderSettingsRow,
  type SenderSnapshot,
} from "@/lib/communication-senders/resolve";
import { issueReplyToToken, verifyReplyToToken } from "@/lib/server/comm-reply-to-token";

// Communications P2 WP-G (P2_PLAN §5 WP-G, §7.2; spec §4, §11, §14; owner decision Q7): Communications
// email senders. Tenant Admins create SHARED senders on the workspace's VERIFIED domains, limited to
// roles, teams, users or automations and to message categories; they set the default per category,
// turn personal senders on, and confirm outside Reply-To mailboxes by a signed, expiring link. Each
// user may opt in to a PERSONAL sender: their own login email, only on a verified domain of the
// workspace. Nobody sends as another user. Every human write is audited ("AuditLog").
//
// resolveSenderForSendNow is the one call WP-J makes (at intent time and again in the claim): it
// reloads everything on the caller's transaction and applies the pure resolveSenderForSend.
//
// Database access: every statement runs inside withTransaction with app.tenant_id set to the
// session's workspace (the restricted runtime pool when ENFORCE_TENANT_RLS=true), so row security
// applies; there is no cross-workspace read anywhere in this file, including the public Reply-To
// confirmation (the workspace id rides, integrity-protected, in the signed token).
//
// Nothing here sends. The Reply-To confirmation email is a hook (setReplyToConfirmationHook) that
// WP-J wires to the send path; until then the link is never shown to anyone (an admin who could see
// it could confirm a mailbox they don't own).
//
// Legacy senders ("SenderIdentity".kind NULL, the B10 provider path) are not touched.

export type SenderUser = {
  id: string;
  tenantId: string | null;
  email?: string | null;
  roleId?: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
  role?: { permissions?: unknown } | string | null;
  permissionTemplates?: Array<{ permissions?: unknown }> | null;
};

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------
export const SENDER_ERROR_STATUS = {
  TENANT_CONTEXT_REQUIRED: 400,
  FORBIDDEN: 403,
  INVALID_INPUT: 400,
  NAME_INVALID: 400,
  ADDRESS_INVALID: 400,
  CATEGORIES_INVALID: 400,
  DOMAIN_NOT_FOUND: 404,
  DOMAIN_NOT_VERIFIED: 409,
  SENDER_NOT_FOUND: 404,
  SENDER_ADDRESS_TAKEN: 409,
  SENDER_ADDRESS_BELONGS_TO_USER: 409,
  SENDER_LIMIT_REACHED: 409,
  SENDER_ARCHIVED: 409,
  SENDER_NOT_SHARED: 409,
  SENDER_INACTIVE: 409,
  DEFAULT_CATEGORY_NOT_ALLOWED: 409,
  PRINCIPAL_NOT_FOUND: 400,
  PERMISSION_LIMIT: 400,
  REPLY_TO_INVALID: 400,
  REPLY_TO_UNCONFIRMED: 409,
  PERSONAL_SENDERS_DISABLED: 403,
  PERSONAL_SENDER_EXISTS: 409,
  PERSONAL_SENDER_NOT_FOUND: 404,
  PERSONAL_DOMAIN_NOT_VERIFIED: 409,
  IMPERSONATION_NOT_ALLOWED: 403,
  REPLY_TO_LIMIT_REACHED: 409,
  REPLY_TO_RESEND_TOO_SOON: 429,
  // Review M-7: rolling 24-hour caps on confirmation emails (workspace, requester, target mailbox).
  REPLY_TO_DAILY_LIMIT_REACHED: 429,
  REPLY_TO_NOT_FOUND: 404,
  REPLY_TO_LINK_INVALID: 400,
  REPLY_TO_LINK_EXPIRED: 410,
  RATE_LIMITED: 429,
  SETTINGS_INVALID: 400,
} as const;
export type SenderErrorCode = keyof typeof SENDER_ERROR_STATUS;

export const SENDER_ERROR_MESSAGES: Record<SenderErrorCode, string> = {
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
  FORBIDDEN: "Only workspace admins can manage email senders.",
  INVALID_INPUT: "Some of the details aren't valid.",
  NAME_INVALID: "Enter a sender name of up to 100 characters, without @, quotes, angle brackets or line breaks.",
  ADDRESS_INVALID: "Enter the part before the @ using letters, digits, dots, hyphens or similar characters.",
  CATEGORIES_INVALID: "Choose at least one kind of message.",
  DOMAIN_NOT_FOUND: "That domain isn't one of this workspace's email domains.",
  DOMAIN_NOT_VERIFIED: "That domain isn't verified for sending. Finish its DNS setup first.",
  SENDER_NOT_FOUND: "Sender not found.",
  SENDER_ADDRESS_TAKEN: "Another sender already uses this address.",
  SENDER_ADDRESS_BELONGS_TO_USER: "This address is a team member's sign-in email. They can turn it on as their own personal sender instead.",
  SENDER_LIMIT_REACHED: "This workspace has reached its shared sender limit.",
  SENDER_ARCHIVED: "This sender is archived and can't be changed.",
  SENDER_NOT_SHARED: "Only shared senders can be changed here or used as a default.",
  SENDER_INACTIVE: "That sender is turned off.",
  DEFAULT_CATEGORY_NOT_ALLOWED: "That sender isn't allowed for this kind of message.",
  PRINCIPAL_NOT_FOUND: "One of the chosen roles, teams or people isn't in this workspace.",
  PERMISSION_LIMIT: "Too many roles, teams or people on one sender.",
  REPLY_TO_INVALID: "Enter a valid Reply-To email address.",
  REPLY_TO_UNCONFIRMED: "That Reply-To address isn't on a verified domain and hasn't been confirmed yet.",
  PERSONAL_SENDERS_DISABLED: "Personal senders are turned off for this workspace.",
  PERSONAL_SENDER_EXISTS: "You already have a personal sender.",
  PERSONAL_SENDER_NOT_FOUND: "You don't have a personal sender.",
  PERSONAL_DOMAIN_NOT_VERIFIED: "Your sign-in email's domain isn't verified for sending in this workspace.",
  IMPERSONATION_NOT_ALLOWED: "Personal senders can't be changed while signed in as someone else.",
  REPLY_TO_LIMIT_REACHED: "This workspace has reached its limit of outside Reply-To addresses.",
  REPLY_TO_RESEND_TOO_SOON: "A confirmation was requested a moment ago. Try again in a minute.",
  REPLY_TO_DAILY_LIMIT_REACHED: "Too many Reply-To confirmation emails were requested in the last 24 hours. Try again tomorrow.",
  REPLY_TO_NOT_FOUND: "Reply-To address not found.",
  REPLY_TO_LINK_INVALID: "This confirmation link isn't valid. Ask for a new one.",
  REPLY_TO_LINK_EXPIRED: "This confirmation link has expired. Ask for a new one.",
  RATE_LIMITED: "Too many attempts. Try again later.",
  SETTINGS_INVALID: "Choose on or off and at least one kind of message.",
};

export class SenderServiceError extends Error {
  readonly status: number;
  constructor(readonly code: SenderErrorCode, readonly retryAfterSeconds?: number) {
    super(code);
    this.name = "SenderServiceError";
    this.status = SENDER_ERROR_STATUS[code];
  }
}

// ---------------------------------------------------------------------------------------------
// WP-A gate, behind a small interface (the WP-A registry is canonical; swap in tests).
// ---------------------------------------------------------------------------------------------
export type SenderGate = {
  /** communication.sender.manage (WP-A: COMMUNICATIONS_EMAIL on + workspace admin). */
  assertManage(user: SenderUser, client: TransactionClient): Promise<void>;
  /** Seeing and using senders: COMMUNICATIONS_EMAIL on for an active workspace; partners never. */
  assertUse(user: SenderUser, client: TransactionClient): Promise<void>;
};

const wpaGate: SenderGate = {
  async assertManage(user, client) {
    await assertCommunicationAction(user, "communication.sender.manage", { client });
  },
  async assertUse(user, client) {
    if (user.isPartner) throw new CommGateError("FORBIDDEN");
    const snapshot = await loadTenantCommunicationGateSnapshot(client, user.tenantId as string);
    if (snapshot.tenantStatus !== "ACTIVE") throw new CommGateError("TENANT_INACTIVE");
    const state = featureStateFromSnapshot(snapshot, "COMMUNICATIONS_EMAIL", new Date());
    if (!isCommunicationFeatureOn(state)) throw new CommGateError(state === "TRIAL_EXPIRED" ? "TRIAL_EXPIRED" : "FEATURE_DISABLED");
  },
};
let gate: SenderGate = wpaGate;
/** Tests only. */
export function setSenderGate(next: SenderGate | null) {
  gate = next ?? wpaGate;
}
/** P3 WP-3J: routing rules are sender configuration; the routing service uses the same gate. */
export function currentSenderGate(): SenderGate {
  return gate;
}

// ---------------------------------------------------------------------------------------------
// Reply-To confirmation delivery hook (WP-J wires the real send; nothing sends here).
// ---------------------------------------------------------------------------------------------
export type ReplyToConfirmationMessage = { tenantId: string; replyToId: string; address: string; confirmUrl: string; expiresAt: Date };
export type ReplyToConfirmationHook = (message: ReplyToConfirmationMessage) => Promise<"QUEUED" | "NOT_SENT">;
const notWiredHook: ReplyToConfirmationHook = async () => "NOT_SENT";
let replyToHook: ReplyToConfirmationHook = notWiredHook;
export function setReplyToConfirmationHook(hook: ReplyToConfirmationHook | null) {
  replyToHook = hook ?? notWiredHook;
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
function requireTenant(user: SenderUser): string {
  if (!user?.id || !user.tenantId) throw new SenderServiceError("TENANT_CONTEXT_REQUIRED");
  return user.tenantId;
}

/** The audit writer's view of the session user (platform flags verified by writeAuditRow itself). */
function auditor(user: SenderUser) {
  return { id: user.id, tenantId: user.tenantId, isPlatformAdmin: user.isPlatformAdmin === true, isImpersonating: user.isImpersonating ?? null, impersonatedBy: user.impersonatedBy ?? null };
}

function iso(value: unknown): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/** One transaction scoped to the workspace (row security). Restricted pool when ENFORCE_TENANT_RLS=true. */
function inTenant<T>(tenantId: string, userId: string, work: (tx: TransactionClient) => Promise<T>) {
  return withTransaction({ id: userId, tenantId }, work);
}

/** The lock the legacy sender save uses (communications.ts), so defaults never race across both paths. */
async function lockSenders(tx: TransactionClient, tenantId: string) {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`communication-senders:${tenantId}:EMAIL`]);
}

function pgCode(error: unknown): string | undefined {
  return (error as { code?: string })?.code;
}
function pgMessage(error: unknown): string {
  return String((error as Error)?.message ?? "");
}
/** Database refusals with a stable code (constraint or trigger) become service errors. */
function mapDatabaseError(error: unknown): never {
  if (error instanceof SenderServiceError || error instanceof CommGateError) throw error;
  const message = pgMessage(error);
  if (message.includes("SENDER_ADDRESS_BELONGS_TO_USER")) throw new SenderServiceError("SENDER_ADDRESS_BELONGS_TO_USER");
  if (message.includes("SENDER_NOT_OWN_ADDRESS")) throw new SenderServiceError("FORBIDDEN");
  if (message.includes("SENDER_DOMAIN_MISMATCH")) throw new SenderServiceError("DOMAIN_NOT_FOUND");
  if (message.includes("SENDER_NOT_SHARED")) throw new SenderServiceError("SENDER_NOT_SHARED");
  if (message.includes("SENDER_ARCHIVED") || message.includes("SENDER_IDENTITY_IMMUTABLE")) throw new SenderServiceError("SENDER_ARCHIVED");
  if (pgCode(error) === "23505") {
    if (message.includes("personal_live")) throw new SenderServiceError("PERSONAL_SENDER_EXISTS");
    if (message.includes("CommunicationReplyToAddress")) throw new SenderServiceError("REPLY_TO_LIMIT_REACHED");
    throw new SenderServiceError("SENDER_ADDRESS_TAKEN");
  }
  throw error;
}

export function parseCategories(input: unknown, options: { allowEmpty?: boolean } = {}): SenderCategory[] {
  if (!Array.isArray(input)) throw new SenderServiceError("CATEGORIES_INVALID");
  const set = new Set<SenderCategory>();
  for (const value of input) {
    if (!isSenderCategory(value)) throw new SenderServiceError("CATEGORIES_INVALID");
    set.add(value);
  }
  if (!set.size && !options.allowEmpty) throw new SenderServiceError("CATEGORIES_INVALID");
  return SENDER_CATEGORIES.filter(category => set.has(category));
}

export type PrincipalInput = { type: SenderPrincipalType; id: string };

export function parsePrincipals(input: unknown): PrincipalInput[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new SenderServiceError("INVALID_INPUT");
  if (input.length > SENDER_LIMITS.permissionsPerSender) throw new SenderServiceError("PERMISSION_LIMIT");
  const seen = new Map<string, PrincipalInput>();
  for (const raw of input) {
    const type = (raw as { type?: unknown })?.type;
    const id = (raw as { id?: unknown })?.id;
    if (type !== "ROLE" && type !== "TEAM" && type !== "USER" && type !== "AUTOMATION") throw new SenderServiceError("INVALID_INPUT");
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new SenderServiceError("INVALID_INPUT");
    if (type === "AUTOMATION" && !(AUTOMATION_PRINCIPALS as readonly string[]).includes(id)) throw new SenderServiceError("INVALID_INPUT");
    seen.set(`${type}:${id}`, { type, id });
  }
  return [...seen.values()];
}

function parseReplyTo(input: unknown): string | null {
  if (input === undefined || input === null || input === "") return null;
  const parsed = parseSenderAddress(input);
  if (!parsed.ok) throw new SenderServiceError("REPLY_TO_INVALID");
  return parsed.value.address;
}

// ---------------------------------------------------------------------------------------------
// Loads (always on a tenant-scoped transaction)
// ---------------------------------------------------------------------------------------------
const SENDER_COLUMNS = `s.id, s.kind, s.status, s.name, s.address, s."domainId", s."ownerUserId", s.categories, s."replyToAddress",
  s."createdAt", s."updatedAt", s."archivedAt"`;

type SenderDbRow = SenderRow & { createdAt?: Date | string | null; updatedAt?: Date | string | null; archivedAt?: Date | string | null };

export async function loadSenderSettings(tx: TransactionClient, tenantId: string): Promise<SenderSettingsRow> {
  const row = (await tx.query<{ personalSendersEnabled: boolean; personalSenderCategories: string[] }>(
    `select "personalSendersEnabled", "personalSenderCategories" from "CommunicationSenderSettings" where "tenantId" = $1`, [tenantId])).rows[0];
  // Missing row = personal senders OFF.
  return { personalSendersEnabled: row?.personalSendersEnabled === true, personalSenderCategories: row?.personalSenderCategories ?? [...DEFAULT_PERSONAL_SENDER_CATEGORIES] };
}

type DomainDbRow = SenderDomainRow & { displayDomain: string };
type LoadedSnapshot = Omit<SenderSnapshot, "senders" | "domains"> & { senders: SenderDbRow[]; domains: DomainDbRow[] };

async function loadDomains(tx: TransactionClient, tenantId: string): Promise<DomainDbRow[]> {
  return (await tx.query<DomainDbRow>(
    `select d.id, d.domain, d."displayDomain", d.state, d."verifiedForSending", d."dkimStatus", d."mailFromStatus", d."associationPresent",
            d."driftCodes", st.state as "sesTenantState", st."sendingStatus" as "sesTenantSendingStatus"
       from "CommunicationDomain" d
       join "CommunicationSesTenant" st on st."tenantId" = d."tenantId" and st.id = d."sesTenantId"
      where d."tenantId" = $1 and d.state <> 'REMOVED'
      order by d.domain`, [tenantId])).rows;
}

/**
 * Everything resolveSenderForSend needs, read now. `senderIds` limits the senders read (the send
 * path reads only the requested one or the category default); omitted = every live sender.
 */
export async function loadSenderSnapshot(tx: TransactionClient, tenantId: string, options: { senderIds?: string[] } = {}): Promise<LoadedSnapshot> {
  const settings = await loadSenderSettings(tx, tenantId);
  const defaults = (await tx.query<{ category: string; senderId: string }>(
    `select category, "senderId" from "CommunicationSenderDefault" where "tenantId" = $1 and channel = 'EMAIL'`, [tenantId])).rows;
  const senders = options.senderIds
    ? (options.senderIds.length
      ? (await tx.query<SenderDbRow>(`select ${SENDER_COLUMNS} from "SenderIdentity" s where s."tenantId" = $1 and s.kind is not null and s.id = any($2::text[])`, [tenantId, options.senderIds])).rows
      : [])
    : (await tx.query<SenderDbRow>(`select ${SENDER_COLUMNS} from "SenderIdentity" s where s."tenantId" = $1 and s.kind is not null and s.status <> 'ARCHIVED' order by s.kind, s.name, s.address`, [tenantId])).rows;
  const ids = senders.map(row => row.id);
  const permissions = ids.length
    ? (await tx.query<SenderPermissionRow>(`select "senderId", "principalType", "principalId" from "CommunicationSenderPermission" where "tenantId" = $1 and "senderId" = any($2::text[])`, [tenantId, ids])).rows
    : [];
  const domains = await loadDomains(tx, tenantId);
  const confirmedReplyTo = (await tx.query<{ address: string }>(
    `select address from "CommunicationReplyToAddress" where "tenantId" = $1 and state = 'CONFIRMED'`, [tenantId])).rows.map(row => row.address);
  const sharedAddresses = senders.filter(row => row.kind === "SHARED").map(row => row.address.toLowerCase());
  const userLoginAddresses = sharedAddresses.length
    ? (await tx.query<{ email: string }>(
      `select lower(email) as email from "User" where "tenantId" = $1 and "deletedAt" is null and lower(email) = any($2::text[])`, [tenantId, sharedAddresses])).rows.map(row => row.email)
    : [];
  return { settings, defaults, senders, permissions, domains, confirmedReplyTo, userLoginAddresses };
}

type ActorInput =
  | { kind: "USER"; userId: string; isTenantAdmin?: boolean | null; isPartner?: boolean | null; isImpersonating?: boolean | null }
  | { kind: "AUTOMATION"; source: "WORKFLOW" | "API" };

/** The actor's facts read now (login email, role, teams), never from the session token. Null = no such active user. */
export async function loadSenderActor(tx: TransactionClient, tenantId: string, input: ActorInput): Promise<SenderActor | null> {
  if (input.kind === "AUTOMATION") return { kind: "AUTOMATION", source: input.source };
  const user = (await tx.query<{ email: string; roleId: string | null; teamId: string | null; status: string | null }>(
    `select email, "roleId", "teamId"::text as "teamId", status from "User" where id = $1 and "tenantId" = $2 and "deletedAt" is null`, [input.userId, tenantId])).rows[0];
  if (!user || (user.status && user.status !== "ACTIVE")) return null;
  const teams = (await tx.query<{ teamId: string }>(
    `select "teamId"::text as "teamId" from "TeamMember" where "tenantId" = $1 and "userId" = $2`, [tenantId, input.userId])).rows.map(row => row.teamId);
  const teamIds = [...new Set([...(user.teamId ? [user.teamId] : []), ...teams])];
  return {
    kind: "USER",
    userId: input.userId,
    email: user.email ?? null,
    roleId: user.roleId ?? null,
    teamIds,
    isTenantAdmin: input.isTenantAdmin === true,
    isPartner: input.isPartner === true,
    isImpersonating: input.isImpersonating === true,
  };
}

// ---------------------------------------------------------------------------------------------
// P3 WP-3J: routing rules at resolve time
// ---------------------------------------------------------------------------------------------
/** What the caller knows about the message, for the routing rules (all optional). */
export type SenderRoutingInput = {
  entryPoint?: string | null;
  /** Each recipient's record as the caller loaded it (through the actor's record scope for users). */
  records?: ReadonlyArray<{ lead: Record<string, unknown> | null; opportunity: Record<string, unknown> | null }>;
  campaignId?: string | null;
  /** A campaign run (CAMPAIGN entry point): its campaign is read here. */
  campaignRunId?: string | null;
  automationId?: string | null;
  purposeKey?: string | null;
  /** Preview only: evaluate these rules instead of the saved ones. */
  rulesOverride?: readonly RoutingRule[];
  /** Preview only: keep the per-rule trace. */
  trace?: boolean;
};

type RoutingRuleDbRow = { id: string; version: number; priority: number; name: string; channel: string; status: string; categories: string[]; conditions: unknown; senderId: string };

let routingTablePresent = false;
/** Whether migration 0201 is applied (cached once true). Before it, there are no rules: the P2 order applies. */
async function routingRulesAvailable(tx: TransactionClient): Promise<boolean> {
  if (routingTablePresent) return true;
  const row = (await tx.query<{ present: boolean }>(`select to_regclass('public."CommunicationRoutingRule"') is not null as present`)).rows[0];
  routingTablePresent = row?.present === true;
  return routingTablePresent;
}

export function routingRuleFromRow(row: RoutingRuleDbRow): RoutingRule {
  const raw = row.conditions && typeof row.conditions === "object" ? row.conditions as { conditions?: unknown; conditionLogic?: unknown } : {};
  return {
    id: row.id,
    version: Number(row.version),
    priority: Number(row.priority),
    name: row.name,
    channel: row.channel as RoutingRule["channel"],
    status: row.status as RoutingRule["status"],
    categories: row.categories ?? [],
    conditions: { conditions: Array.isArray(raw.conditions) ? raw.conditions as RoutingRule["conditions"]["conditions"] : [], conditionLogic: raw.conditionLogic === "OR" ? "OR" : "AND" },
    senderId: row.senderId,
  };
}

/** The workspace's ACTIVE email rules, in priority order (on the caller's tenant-scoped transaction). */
export async function loadActiveRoutingRules(tx: TransactionClient, tenantId: string): Promise<RoutingRule[]> {
  if (!(await routingRulesAvailable(tx))) return [];
  return (await tx.query<RoutingRuleDbRow>(
    `select id, version, priority, name, channel, status, categories, conditions, "senderId" from "CommunicationRoutingRule"
      where "tenantId" = $1 and channel = 'EMAIL' and status = 'ACTIVE' order by priority, id`, [tenantId])).rows.map(routingRuleFromRow);
}

/** Record owner facts: the owner's role, primary team and that team's department (the CRM's business unit). */
async function loadRoutingOwners(tx: TransactionClient, tenantId: string, ownerIds: string[]): Promise<Map<string, RoutingOwnerFacts>> {
  const owners = new Map<string, RoutingOwnerFacts>();
  if (!ownerIds.length) return owners;
  const rows = (await tx.query<{ id: string; roleId: string | null; teamId: string | null; department: string | null }>(
    `select u.id, u."roleId", u."teamId"::text as "teamId", t.department
       from "User" u left join "Team" t on t."tenantId" = u."tenantId" and t.id = u."teamId"
      where u."tenantId" = $1 and u.id = any($2::text[])`, [tenantId, ownerIds])).rows;
  for (const row of rows) owners.set(row.id, { id: row.id, roleId: row.roleId ?? null, teamId: row.teamId ?? null, department: row.department ?? null });
  return owners;
}

/** The context the rules see for this message (records, owners, campaign). */
export async function loadRoutingContext(tx: TransactionClient, tenantId: string, category: string, routing: SenderRoutingInput = {}): Promise<RoutingContext> {
  const records = routing.records ?? [];
  const ownerOf = (record: { lead: Record<string, unknown> | null; opportunity: Record<string, unknown> | null }) => {
    const value = (record.opportunity ?? record.lead)?.ownerId;
    return typeof value === "string" && value ? value : null;
  };
  const owners = await loadRoutingOwners(tx, tenantId, [...new Set(records.map(ownerOf).filter((id): id is string => !!id))]);
  let campaignId = routing.campaignId ?? null;
  if (!campaignId && routing.campaignRunId) {
    campaignId = (await tx.query<{ campaignId: string }>(`select "campaignId" from "MarketingCampaignRun" where "tenantId" = $1 and id = $2`, [tenantId, routing.campaignRunId])).rows[0]?.campaignId ?? null;
  }
  const facts: RoutingRecordFacts[] = records.map(record => {
    const ownerId = ownerOf(record);
    return { lead: record.lead, opportunity: record.opportunity, owner: ownerId ? (owners.get(ownerId) ?? { id: ownerId, roleId: null, teamId: null, department: null }) : null };
  });
  return {
    message: { channel: "EMAIL", category, entryPoint: routing.entryPoint ?? null, campaignId, automationId: routing.automationId ?? null, purposeKey: routing.purposeKey ?? null },
    records: facts,
  };
}

let matcherCache: RoutingConditionMatcher | null = null;
/** The CRM's own condition matcher (automations, NBA, call scripts), loaded only when a rule exists. */
async function routingMatcher(): Promise<RoutingConditionMatcher> {
  if (matcherCache) return matcherCache;
  const { automationConditionMatches } = await import("@/lib/server/crm");
  matcherCache = (record, conditions) => automationConditionMatches(record, conditions);
  return matcherCache;
}

/**
 * THE call WP-J makes, on its own transaction (app.tenant_id = tenantId), at intent time and again
 * inside the claim. Returns the sender or a stable refusal code (constants.ts SENDER_REFUSAL_MESSAGES).
 * The WP-A eligibility chain (stop, entitlement, permissions) stays with the WP-J policy function.
 * P3 WP-3J: explicit choice -> first matching routing rule -> permitted default -> SENDER_REQUIRED.
 */
export async function resolveSenderForSendNow(
  client: TransactionClient,
  input: { tenantId: string; channel: string; category: string; requestedSenderId?: string | null; actor: ActorInput; routing?: SenderRoutingInput },
): Promise<SenderResolution> {
  return (await resolveSenderWithRoutingNow(client, input)).resolution;
}

/** resolveSenderForSendNow plus why (the rule id, version and reason stored on each message). */
export async function resolveSenderWithRoutingNow(
  client: TransactionClient,
  input: { tenantId: string; channel: string; category: string; requestedSenderId?: string | null; actor: ActorInput; routing?: SenderRoutingInput },
): Promise<{ resolution: SenderResolution; decision: RoutingDecision }> {
  if (!input.tenantId) throw new SenderServiceError("TENANT_CONTEXT_REQUIRED");
  const actor = await loadSenderActor(client, input.tenantId, input.actor);
  const requested = typeof input.requestedSenderId === "string" && input.requestedSenderId.trim() ? input.requestedSenderId.trim() : null;
  if (!actor) return { resolution: { ok: false, code: "SENDER_NOT_PERMITTED", reason: "USER_INACTIVE" }, decision: { reason: requested ? "EXPLICIT_CHOICE" : null, ruleId: null, ruleVersion: null } };
  let senderIds: string[];
  let routing: { rules: readonly RoutingRule[]; context: RoutingContext; matcher: RoutingConditionMatcher } | undefined;
  if (requested) senderIds = [requested];
  else {
    // An explicit choice never reads the rules; otherwise the rules come first, then the default.
    const rules = input.routing?.rulesOverride ? [...input.routing.rulesOverride] : (input.channel === "EMAIL" ? await loadActiveRoutingRules(client, input.tenantId) : []);
    senderIds = [];
    if (rules.length) {
      const context = await loadRoutingContext(client, input.tenantId, input.category, input.routing);
      routing = { rules, context, matcher: await routingMatcher() };
      const evaluation = evaluateRoutingRules(rules, { ...context, message: { ...context.message, category: input.category } }, routing.matcher);
      if (evaluation.kind === "MATCH") senderIds.push(evaluation.rule.senderId);
    }
    const fallback = (await client.query<{ senderId: string }>(
      `select "senderId" from "CommunicationSenderDefault" where "tenantId" = $1 and channel = 'EMAIL' and category = $2`, [input.tenantId, input.category])).rows[0];
    if (fallback && !senderIds.includes(fallback.senderId)) senderIds.push(fallback.senderId);
  }
  const snapshot = await loadSenderSnapshot(client, input.tenantId, { senderIds });
  return resolveSenderWithRouting(
    { channel: input.channel, category: input.category, requestedSenderId: requested, actor, snapshot, ...(routing ? { routing } : {}) },
    { trace: input.routing?.trace === true },
  );
}

// ---------------------------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------------------------
function senderBlockReason(sender: SenderRow, snapshot: SenderSnapshot): string | null {
  if (sender.status !== "ACTIVE") return sender.status === "DISABLED" ? "SENDER_DISABLED" : "SENDER_ARCHIVED";
  const domainReason = domainBlockReason(snapshot.domains.find(row => row.id === sender.domainId));
  if (domainReason) return domainReason;
  if (sender.kind === "SHARED" && snapshot.userLoginAddresses.some(address => sameAddress(address, sender.address))) return "SENDER_ADDRESS_BELONGS_TO_USER";
  if (sender.kind === "PERSONAL" && !snapshot.settings.personalSendersEnabled) return "PERSONAL_SENDERS_DISABLED";
  if (!replyToUsable(sender.replyToAddress, snapshot)) return "REPLY_TO_UNVERIFIED";
  return null;
}

function serializeSender(sender: SenderDbRow, snapshot: LoadedSnapshot, owners: Map<string, { name: string }>) {
  const domain = snapshot.domains.find(row => row.id === sender.domainId);
  return {
    id: sender.id,
    kind: sender.kind,
    status: sender.status,
    name: sender.name,
    address: sender.address,
    domainId: sender.domainId,
    displayDomain: domain?.displayDomain ?? null,
    categories: sender.categories,
    replyToAddress: sender.replyToAddress,
    owner: sender.ownerUserId ? { id: sender.ownerUserId, name: owners.get(sender.ownerUserId)?.name ?? null } : null,
    permissions: snapshot.permissions.filter(row => row.senderId === sender.id).map(row => ({ type: row.principalType, id: row.principalId })),
    defaultFor: snapshot.defaults.filter(row => row.senderId === sender.id).map(row => row.category),
    blockedReason: senderBlockReason(sender, snapshot),
    createdAt: iso(sender.createdAt),
    updatedAt: iso(sender.updatedAt),
  };
}

type ReplyToDbRow = { id: string; address: string; state: string; tokenExpiresAt: Date | string | null; lastRequestedAt: Date | string | null; confirmedAt: Date | string | null; requestCount: number };

// ---------------------------------------------------------------------------------------------
// Tenant Admin
// ---------------------------------------------------------------------------------------------
export async function listSendersForAdmin(user: SenderUser) {
  const tenantId = requireTenant(user);
  return inTenant(tenantId, user.id, async tx => {
    await gate.assertManage(user, tx);
    const snapshot = await loadSenderSnapshot(tx, tenantId);
    const ownerIds = [...new Set(snapshot.senders.map(row => row.ownerUserId).filter((id): id is string => !!id))];
    const owners = new Map<string, { name: string }>();
    if (ownerIds.length) {
      for (const row of (await tx.query<{ id: string; name: string }>(`select id, name from "User" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, ownerIds])).rows) owners.set(row.id, { name: row.name });
    }
    const replyTo = (await tx.query<ReplyToDbRow>(
      `select id, address, state, "tokenExpiresAt", "lastRequestedAt", "confirmedAt", "requestCount" from "CommunicationReplyToAddress"
        where "tenantId" = $1 and state in ('PENDING', 'CONFIRMED', 'EXPIRED') order by address limit 100`, [tenantId])).rows;
    const roles = (await tx.query<{ id: string; name: string }>(
      `select r.id, r.name from "Role" r where r."tenantId" = $1
       union select r.id, r.name from "Role" r where r.id in (select distinct u."roleId" from "User" u where u."tenantId" = $1 and u."deletedAt" is null)
       order by 2 limit 200`, [tenantId])).rows;
    const teams = (await tx.query<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 and "isActive" = true order by name limit 200`, [tenantId])).rows;
    const users = (await tx.query<{ id: string; name: string; email: string }>(
      `select id, name, email from "User" where "tenantId" = $1 and "deletedAt" is null and status = 'ACTIVE' order by name limit 500`, [tenantId])).rows;
    const now = Date.now();
    return {
      settings: snapshot.settings,
      domains: snapshot.domains.map(row => ({ id: row.id, domain: row.domain, displayDomain: row.displayDomain, state: row.state, blockedReason: domainBlockReason(row) })),
      shared: snapshot.senders.filter(row => row.kind === "SHARED").map(row => serializeSender(row, snapshot, owners)),
      personal: snapshot.senders.filter(row => row.kind === "PERSONAL").map(row => serializeSender(row, snapshot, owners)),
      defaults: Object.fromEntries(SENDER_CATEGORIES.map(category => [category, snapshot.defaults.find(row => row.category === category)?.senderId ?? null])),
      replyTo: replyTo.map(row => ({
        id: row.id,
        address: row.address,
        // A PENDING link past its expiry shows as expired (a new request issues a new link).
        state: row.state === "PENDING" && row.tokenExpiresAt && new Date(row.tokenExpiresAt).getTime() <= now ? "EXPIRED" : row.state,
        expiresAt: iso(row.tokenExpiresAt),
        lastRequestedAt: iso(row.lastRequestedAt),
        confirmedAt: iso(row.confirmedAt),
      })),
      principals: { roles, teams, users },
      limits: { shared: SENDER_LIMITS.sharedPerTenant, replyTo: SENDER_LIMITS.replyToPerTenant },
    };
  });
}

async function assertPrincipalsExist(tx: TransactionClient, tenantId: string, principals: PrincipalInput[]) {
  const of = (type: SenderPrincipalType) => principals.filter(row => row.type === type).map(row => row.id);
  const roles = of("ROLE");
  if (roles.length) {
    const found = (await tx.query<{ id: string }>(
      `select id from "Role" where "tenantId" = $1 and id = any($2::text[])
       union select distinct "roleId" from "User" where "tenantId" = $1 and "roleId" = any($2::text[])`, [tenantId, roles])).rows;
    if (new Set(found.map(row => row.id)).size !== roles.length) throw new SenderServiceError("PRINCIPAL_NOT_FOUND");
  }
  const teams = of("TEAM");
  if (teams.length) {
    const found = (await tx.query<{ id: string }>(`select id::text as id from "Team" where "tenantId" = $1 and id::text = any($2::text[])`, [tenantId, teams])).rows;
    if (found.length !== teams.length) throw new SenderServiceError("PRINCIPAL_NOT_FOUND");
  }
  const users = of("USER");
  if (users.length) {
    const found = (await tx.query<{ id: string }>(`select id from "User" where "tenantId" = $1 and "deletedAt" is null and id = any($2::text[])`, [tenantId, users])).rows;
    if (found.length !== users.length) throw new SenderServiceError("PRINCIPAL_NOT_FOUND");
  }
}

async function writePermissions(tx: TransactionClient, tenantId: string, senderId: string, principals: PrincipalInput[], actorId: string) {
  await tx.query(`delete from "CommunicationSenderPermission" where "tenantId" = $1 and "senderId" = $2`, [tenantId, senderId]);
  for (const principal of principals) {
    await tx.query(
      `insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId", "createdBy") values ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), tenantId, senderId, principal.type, principal.id, actorId]);
  }
}

async function assertReplyToUsable(tx: TransactionClient, tenantId: string, replyTo: string | null, domains: SenderDomainRow[]) {
  if (!replyTo) return;
  const confirmed = (await tx.query<{ address: string }>(
    `select address from "CommunicationReplyToAddress" where "tenantId" = $1 and state = 'CONFIRMED' and lower(address) = lower($2)`, [tenantId, replyTo])).rows.map(row => row.address);
  if (!replyToUsable(replyTo, { domains, confirmedReplyTo: confirmed })) throw new SenderServiceError("REPLY_TO_UNCONFIRMED");
}

async function loadSenderForUpdate(tx: TransactionClient, tenantId: string, id: unknown): Promise<SenderDbRow> {
  if (typeof id !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new SenderServiceError("SENDER_NOT_FOUND");
  const row = (await tx.query<SenderDbRow>(`select ${SENDER_COLUMNS} from "SenderIdentity" s where s."tenantId" = $1 and s.id = $2 and s.kind is not null for update`, [tenantId, id])).rows[0];
  if (!row) throw new SenderServiceError("SENDER_NOT_FOUND");
  return row;
}

export async function createSharedSender(user: SenderUser, input: Record<string, unknown>) {
  const tenantId = requireTenant(user);
  const name = normalizeFromName(input?.name);
  if (!name) throw new SenderServiceError("NAME_INVALID");
  const categories = parseCategories(input?.categories);
  const principals = parsePrincipals(input?.permissions);
  const replyTo = parseReplyTo(input?.replyToAddress);
  if (typeof input?.domainId !== "string") throw new SenderServiceError("DOMAIN_NOT_FOUND");
  const domainId = input.domainId;
  try {
    return await inTenant(tenantId, user.id, async tx => {
      await gate.assertManage(user, tx);
      await lockSenders(tx, tenantId);
      const domains = await loadDomains(tx, tenantId);
      const domain = domains.find(row => row.id === domainId);
      if (!domain) throw new SenderServiceError("DOMAIN_NOT_FOUND");
      if (domainBlockReason(domain)) throw new SenderServiceError("DOMAIN_NOT_VERIFIED");
      const parsed = addressOnDomain(input?.localPart, domain.domain);
      if (!parsed.ok) throw new SenderServiceError("ADDRESS_INVALID");
      const address = parsed.value.address;
      const live = (await tx.query<{ count: number }>(`select count(*)::int as count from "SenderIdentity" where "tenantId" = $1 and kind = 'SHARED' and status <> 'ARCHIVED'`, [tenantId])).rows[0]?.count ?? 0;
      if (live >= SENDER_LIMITS.sharedPerTenant) throw new SenderServiceError("SENDER_LIMIT_REACHED");
      const taken = await tx.query(`select 1 from "SenderIdentity" where "tenantId" = $1 and kind is not null and status <> 'ARCHIVED' and lower(address) = lower($2)`, [tenantId, address]);
      if (taken.rowCount) throw new SenderServiceError("SENDER_ADDRESS_TAKEN");
      // Nobody sends as another user: a shared sender can't be a workspace user's login email.
      const someone = await tx.query(`select 1 from "User" where "tenantId" = $1 and "deletedAt" is null and lower(email) = lower($2)`, [tenantId, address]);
      if (someone.rowCount) throw new SenderServiceError("SENDER_ADDRESS_BELONGS_TO_USER");
      await assertPrincipalsExist(tx, tenantId, principals);
      await assertReplyToUsable(tx, tenantId, replyTo, domains);
      const id = randomUUID();
      await tx.query(
        `insert into "SenderIdentity" (id, "tenantId", channel, name, address, "providerConfigId", "isDefault", "isVerified", metadata, "createdBy",
                                       kind, "domainId", status, categories, "replyToAddress", "updatedBy")
         values ($1, $2, 'EMAIL', $3, $4, null, false, false, '{}'::jsonb, $5, 'SHARED', $6, 'ACTIVE', $7::text[], $8, $5)`,
        [id, tenantId, name, address, user.id, domain.id, categories, replyTo]);
      await writePermissions(tx, tenantId, id, principals, user.id);
      await writeAuditRow(auditor(user), {
        action: SENDER_AUDIT.CREATED, entityType: "SenderIdentity", entityId: id,
        after: { kind: "SHARED", name, address, domain: domain.domain, categories, replyToAddress: replyTo, permissions: principals },
      }, tx);
      return { id, address };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

export async function updateSharedSender(user: SenderUser, id: string, input: Record<string, unknown>) {
  const tenantId = requireTenant(user);
  const name = input?.name === undefined ? undefined : normalizeFromName(input.name);
  if (name === null) throw new SenderServiceError("NAME_INVALID");
  const categories = input?.categories === undefined ? undefined : parseCategories(input.categories);
  const principals = input?.permissions === undefined ? undefined : parsePrincipals(input.permissions);
  const replyTo = input?.replyToAddress === undefined ? undefined : parseReplyTo(input.replyToAddress);
  const status = input?.status;
  if (status !== undefined && status !== "ACTIVE" && status !== "DISABLED") throw new SenderServiceError("INVALID_INPUT");
  try {
    return await inTenant(tenantId, user.id, async tx => {
      await gate.assertManage(user, tx);
      await lockSenders(tx, tenantId);
      const current = await loadSenderForUpdate(tx, tenantId, id);
      if (current.kind !== "SHARED") throw new SenderServiceError("SENDER_NOT_SHARED");
      if (current.status === "ARCHIVED") throw new SenderServiceError("SENDER_ARCHIVED");
      const beforePermissions = (await tx.query<SenderPermissionRow>(`select "senderId", "principalType", "principalId" from "CommunicationSenderPermission" where "tenantId" = $1 and "senderId" = $2`, [tenantId, current.id])).rows
        .map(row => ({ type: row.principalType, id: row.principalId }));
      if (principals) await assertPrincipalsExist(tx, tenantId, principals);
      if (replyTo !== undefined && replyTo !== null && !sameAddress(replyTo, current.replyToAddress)) await assertReplyToUsable(tx, tenantId, replyTo, await loadDomains(tx, tenantId));
      const next = {
        name: name ?? current.name,
        categories: categories ?? [...current.categories],
        replyToAddress: replyTo === undefined ? current.replyToAddress : replyTo,
        status: (status as string | undefined) ?? current.status,
      };
      await tx.query(
        `update "SenderIdentity" set name = $3, categories = $4::text[], "replyToAddress" = $5, status = $6, "updatedBy" = $7, "updatedAt" = now()
         where "tenantId" = $1 and id = $2`,
        [tenantId, current.id, next.name, next.categories, next.replyToAddress, next.status, user.id]);
      // A category the sender no longer allows can't keep it as that category's default.
      const dropped = (await tx.query<{ category: string }>(
        `delete from "CommunicationSenderDefault" where "tenantId" = $1 and "senderId" = $2 and not (category = any($3::text[])) returning category`,
        [tenantId, current.id, next.categories])).rows.map(row => row.category);
      if (principals) await writePermissions(tx, tenantId, current.id, principals, user.id);
      await writeAuditRow(auditor(user), {
        action: SENDER_AUDIT.UPDATED, entityType: "SenderIdentity", entityId: current.id,
        before: { name: current.name, categories: current.categories, replyToAddress: current.replyToAddress, status: current.status, permissions: beforePermissions },
        after: { ...next, permissions: principals ?? beforePermissions, ...(dropped.length ? { defaultsRemoved: dropped } : {}) },
      }, tx);
      return { id: current.id, ...next };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

/** Archive (final). Admins may archive any sender, including someone's personal sender (stops its use). */
export async function archiveSender(user: SenderUser, id: string) {
  const tenantId = requireTenant(user);
  try {
    return await inTenant(tenantId, user.id, async tx => {
      await gate.assertManage(user, tx);
      await lockSenders(tx, tenantId);
      const current = await loadSenderForUpdate(tx, tenantId, id);
      if (current.status === "ARCHIVED") throw new SenderServiceError("SENDER_ARCHIVED");
      await tx.query(
        `update "SenderIdentity" set status = 'ARCHIVED', "archivedAt" = now(), "archivedBy" = $3, "updatedBy" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
        [tenantId, current.id, user.id]);
      const dropped = (await tx.query<{ category: string }>(`delete from "CommunicationSenderDefault" where "tenantId" = $1 and "senderId" = $2 returning category`, [tenantId, current.id])).rows.map(row => row.category);
      // P3 WP-3J: active routing rules that chose this sender are turned off (they would only block sends now).
      const rulesOff = current.kind === "SHARED" && await routingRulesAvailable(tx)
        ? (await tx.query<{ id: string }>(
          `update "CommunicationRoutingRule" set status = 'DISABLED', "updatedBy" = $3, "updatedAt" = now()
            where "tenantId" = $1 and "senderId" = $2 and status = 'ACTIVE' returning id`, [tenantId, current.id, user.id])).rows.map(row => row.id)
        : [];
      await writeAuditRow(auditor(user), {
        action: current.kind === "PERSONAL" ? SENDER_AUDIT.PERSONAL_ARCHIVED : SENDER_AUDIT.ARCHIVED, entityType: "SenderIdentity", entityId: current.id,
        before: { status: current.status, address: current.address },
        after: { status: "ARCHIVED", ...(dropped.length ? { defaultsRemoved: dropped } : {}), ...(rulesOff.length ? { routingRulesDisabled: rulesOff } : {}) },
      }, tx);
      if (rulesOff.length) {
        await writeAuditRow(auditor(user), {
          action: ROUTING_AUDIT.DISABLED_BY_SENDER_ARCHIVE, entityType: "CommunicationRoutingRule", entityId: current.id,
          before: { status: "ACTIVE", ruleIds: rulesOff }, after: { status: "DISABLED", ruleIds: rulesOff, reason: "SENDER_ARCHIVED" },
        }, tx);
      }
      return { id: current.id, status: "ARCHIVED" as const };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

export async function setSenderDefault(user: SenderUser, input: Record<string, unknown>) {
  const tenantId = requireTenant(user);
  const category = input?.category;
  if (!isSenderCategory(category)) throw new SenderServiceError("CATEGORIES_INVALID");
  const senderId = input?.senderId === null || input?.senderId === "" ? null : input?.senderId;
  if (senderId !== null && typeof senderId !== "string") throw new SenderServiceError("SENDER_NOT_FOUND");
  try {
    return await inTenant(tenantId, user.id, async tx => {
      await gate.assertManage(user, tx);
      await lockSenders(tx, tenantId);
      const before = (await tx.query<{ senderId: string }>(`select "senderId" from "CommunicationSenderDefault" where "tenantId" = $1 and channel = 'EMAIL' and category = $2`, [tenantId, category])).rows[0]?.senderId ?? null;
      if (senderId === null) {
        await tx.query(`delete from "CommunicationSenderDefault" where "tenantId" = $1 and channel = 'EMAIL' and category = $2`, [tenantId, category]);
      } else {
        const sender = await loadSenderForUpdate(tx, tenantId, senderId);
        if (sender.kind !== "SHARED") throw new SenderServiceError("SENDER_NOT_SHARED");
        if (sender.status !== "ACTIVE") throw new SenderServiceError("SENDER_INACTIVE");
        if (!sender.categories.includes(category)) throw new SenderServiceError("DEFAULT_CATEGORY_NOT_ALLOWED");
        await tx.query(
          `insert into "CommunicationSenderDefault" ("tenantId", channel, category, "senderId", "updatedBy", "updatedAt") values ($1, 'EMAIL', $2, $3, $4, now())
           on conflict ("tenantId", channel, category) do update set "senderId" = excluded."senderId", "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
          [tenantId, category, sender.id, user.id]);
      }
      await writeAuditRow(auditor(user), { action: SENDER_AUDIT.DEFAULT_CHANGED, entityType: "CommunicationSenderDefault", entityId: `EMAIL:${category}`, before: { senderId: before }, after: { senderId } }, tx);
      return { category, senderId };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

export async function setSenderSettings(user: SenderUser, input: Record<string, unknown>) {
  const tenantId = requireTenant(user);
  if (typeof input?.personalSendersEnabled !== "boolean") throw new SenderServiceError("SETTINGS_INVALID");
  const enabled = input.personalSendersEnabled;
  let categories: SenderCategory[] | undefined;
  try {
    categories = input.personalSenderCategories === undefined ? undefined : parseCategories(input.personalSenderCategories);
  } catch {
    throw new SenderServiceError("SETTINGS_INVALID");
  }
  return inTenant(tenantId, user.id, async tx => {
    await gate.assertManage(user, tx);
    const before = await loadSenderSettings(tx, tenantId);
    const after = { personalSendersEnabled: enabled, personalSenderCategories: categories ?? [...before.personalSenderCategories] };
    await tx.query(
      `insert into "CommunicationSenderSettings" ("tenantId", "personalSendersEnabled", "personalSenderCategories", "updatedBy", "updatedAt") values ($1, $2, $3::text[], $4, now())
       on conflict ("tenantId") do update set "personalSendersEnabled" = excluded."personalSendersEnabled", "personalSenderCategories" = excluded."personalSenderCategories",
         "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
      [tenantId, after.personalSendersEnabled, after.personalSenderCategories, user.id]);
    await writeAuditRow(auditor(user), { action: SENDER_AUDIT.SETTINGS_CHANGED, entityType: "CommunicationSenderSettings", entityId: tenantId, before, after }, tx);
    return after;
  });
}

// ---------------------------------------------------------------------------------------------
// Users: the senders they may use, and their own personal sender (opt-in)
// ---------------------------------------------------------------------------------------------
export async function listAvailableSenders(user: SenderUser, options: { category?: unknown } = {}) {
  const tenantId = requireTenant(user);
  const category = options.category === undefined || options.category === null || options.category === "" ? null : options.category;
  if (category !== null && !isSenderCategory(category)) throw new SenderServiceError("CATEGORIES_INVALID");
  return inTenant(tenantId, user.id, async tx => {
    await gate.assertUse(user, tx);
    const actor = await loadSenderActor(tx, tenantId, { kind: "USER", userId: user.id, isTenantAdmin: user.isTenantAdmin, isPartner: user.isPartner, isImpersonating: user.isImpersonating });
    const snapshot = await loadSenderSnapshot(tx, tenantId);
    const senders = actor ? usableSenders(snapshot, actor, category) : [];
    const usableIds = new Set(senders.map(row => row.senderId));
    const mineRow = snapshot.senders.find(row => row.kind === "PERSONAL" && row.ownerUserId === user.id) ?? null;
    const emailDomain = actor?.kind === "USER" && actor.email ? addressDomain(actor.email) : null;
    const emailDomainRow = emailDomain ? snapshot.domains.find(row => row.domain === emailDomain) : undefined;
    let mineBlocked: string | null = null;
    if (mineRow && actor) {
      const check = actorMayUseSender(mineRow, snapshot.permissions, actor, snapshot.settings);
      mineBlocked = check.ok ? senderBlockReason(mineRow, snapshot) : check.code;
    }
    return {
      senders: senders.map(row => ({ id: row.senderId, kind: row.kind, name: row.fromName, address: row.fromAddress, replyTo: row.replyTo, categories: row.categories })),
      // Defaults this user may actually use (others are not shown: no leak of senders they can't use).
      defaults: Object.fromEntries(SENDER_CATEGORIES.map(cat => {
        const id = snapshot.defaults.find(row => row.category === cat)?.senderId ?? null;
        return [cat, id && usableIds.has(id) && senders.find(row => row.senderId === id)?.categories.includes(cat) ? id : null];
      })),
      personal: {
        enabled: snapshot.settings.personalSendersEnabled,
        categories: snapshot.settings.personalSenderCategories,
        mine: mineRow ? { id: mineRow.id, name: mineRow.name, address: mineRow.address, status: mineRow.status, blockedReason: mineBlocked } : null,
        signInEmail: actor?.kind === "USER" ? actor.email : null,
        emailDomainVerified: !!emailDomainRow && domainBlockReason(emailDomainRow) === null,
        canCreate: !mineRow && snapshot.settings.personalSendersEnabled && !user.isImpersonating && !user.isPartner && !!emailDomainRow && domainBlockReason(emailDomainRow) === null,
      },
    };
  });
}

export async function createMyPersonalSender(user: SenderUser, input: Record<string, unknown>) {
  const tenantId = requireTenant(user);
  if (user.isImpersonating) throw new SenderServiceError("IMPERSONATION_NOT_ALLOWED");
  if (user.isPartner) throw new SenderServiceError("FORBIDDEN");
  const name = normalizeFromName(input?.name);
  if (!name) throw new SenderServiceError("NAME_INVALID");
  try {
    return await inTenant(tenantId, user.id, async tx => {
      await gate.assertUse(user, tx);
      await lockSenders(tx, tenantId);
      const settings = await loadSenderSettings(tx, tenantId);
      if (!settings.personalSendersEnabled) throw new SenderServiceError("PERSONAL_SENDERS_DISABLED");
      // The address is ALWAYS the user's own current login email, read now; never from the request.
      const me = (await tx.query<{ email: string }>(`select email from "User" where id = $1 and "tenantId" = $2 and "deletedAt" is null and coalesce(status, 'ACTIVE') = 'ACTIVE'`, [user.id, tenantId])).rows[0];
      if (!me) throw new SenderServiceError("FORBIDDEN");
      const parsed = parseSenderAddress(me.email);
      if (!parsed.ok) throw new SenderServiceError("PERSONAL_DOMAIN_NOT_VERIFIED");
      const domain = (await loadDomains(tx, tenantId)).find(row => row.domain === parsed.value.domain);
      if (!domain || domainBlockReason(domain)) throw new SenderServiceError("PERSONAL_DOMAIN_NOT_VERIFIED");
      const existing = await tx.query(`select 1 from "SenderIdentity" where "tenantId" = $1 and kind = 'PERSONAL' and "ownerUserId" = $2 and status <> 'ARCHIVED'`, [tenantId, user.id]);
      if (existing.rowCount) throw new SenderServiceError("PERSONAL_SENDER_EXISTS");
      const taken = await tx.query(`select 1 from "SenderIdentity" where "tenantId" = $1 and kind is not null and status <> 'ARCHIVED' and lower(address) = lower($2)`, [tenantId, parsed.value.address]);
      if (taken.rowCount) throw new SenderServiceError("SENDER_ADDRESS_TAKEN");
      const id = randomUUID();
      await tx.query(
        `insert into "SenderIdentity" (id, "tenantId", channel, name, address, "providerConfigId", "isDefault", "isVerified", metadata, "createdBy",
                                       kind, "domainId", "ownerUserId", status, categories, "updatedBy")
         values ($1, $2, 'EMAIL', $3, $4, null, false, false, '{}'::jsonb, $5, 'PERSONAL', $6, $5, 'ACTIVE', $7::text[], $5)`,
        [id, tenantId, name, parsed.value.address, user.id, domain.id, settings.personalSenderCategories]);
      await writeAuditRow(auditor(user), { action: SENDER_AUDIT.PERSONAL_CREATED, entityType: "SenderIdentity", entityId: id, after: { kind: "PERSONAL", name, address: parsed.value.address, domain: domain.domain } }, tx);
      return { id, name, address: parsed.value.address };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

export async function archiveMyPersonalSender(user: SenderUser) {
  const tenantId = requireTenant(user);
  if (user.isImpersonating) throw new SenderServiceError("IMPERSONATION_NOT_ALLOWED");
  return inTenant(tenantId, user.id, async tx => {
    await lockSenders(tx, tenantId);
    const row = (await tx.query<{ id: string; address: string }>(
      `select id, address from "SenderIdentity" where "tenantId" = $1 and kind = 'PERSONAL' and "ownerUserId" = $2 and status <> 'ARCHIVED' for update`, [tenantId, user.id])).rows[0];
    if (!row) throw new SenderServiceError("PERSONAL_SENDER_NOT_FOUND");
    await tx.query(`update "SenderIdentity" set status = 'ARCHIVED', "archivedAt" = now(), "archivedBy" = $3, "updatedBy" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, row.id, user.id]);
    await writeAuditRow(auditor(user), { action: SENDER_AUDIT.PERSONAL_ARCHIVED, entityType: "SenderIdentity", entityId: row.id, before: { status: "ACTIVE", address: row.address }, after: { status: "ARCHIVED" } }, tx);
    return { id: row.id, status: "ARCHIVED" as const };
  });
}

// ---------------------------------------------------------------------------------------------
// Reply-To confirmation (signed, expiring link; hash only)
// ---------------------------------------------------------------------------------------------
export function replyToConfirmUrl(token: string) {
  // Fragment, not query: the token never reaches a server access log or a Referer header.
  return `${appBaseUrlString()}/reply-to/confirm#token=${token}`;
}

/**
 * Review M-7: confirmation emails requested in the last 24 hours (from the audit trail: every request,
 * new or resend, writes one COMMUNICATION_REPLY_TO_REQUESTED row) for the workspace, the requester and
 * the target mailbox. Read under the workspace's Reply-To advisory lock, so concurrent requests are
 * counted one after another.
 */
export async function replyToRequestCounts(tx: Pick<TransactionClient, "query">, input: { tenantId: string; requesterId: string; address: string; since: Date }) {
  const row = (await tx.query<{ workspace: number; requester: number; address: number }>(
    `select count(*)::int as workspace,
            count(*) filter (where "userId" = $3)::int as requester,
            count(*) filter (where lower(after->>'address') = lower($4))::int as address
       from "AuditLog" where "tenantId" = $1 and action = $2 and "createdAt" > $5::timestamptz`,
    [input.tenantId, SENDER_AUDIT.REPLY_TO_REQUESTED, input.requesterId, input.address, input.since.toISOString()])).rows[0];
  return { workspace: row?.workspace ?? 0, requester: row?.requester ?? 0, address: row?.address ?? 0 };
}

/** Review M-7 (pure): which rolling-24-hour cap (if any) a new confirmation request would exceed. */
export function replyToDailyCapReached(counts: { workspace: number; requester: number; address: number }): "WORKSPACE" | "REQUESTER" | "ADDRESS" | null {
  if (counts.workspace >= SENDER_LIMITS.replyToRequestsPerTenantPerDay) return "WORKSPACE";
  if (counts.requester >= SENDER_LIMITS.replyToRequestsPerRequesterPerDay) return "REQUESTER";
  if (counts.address >= SENDER_LIMITS.replyToRequestsPerAddressPerDay) return "ADDRESS";
  return null;
}

export async function requestReplyToConfirmation(user: SenderUser, input: Record<string, unknown>, options: { now?: Date } = {}) {
  const tenantId = requireTenant(user);
  const parsed = parseSenderAddress(input?.address);
  if (!parsed.ok) throw new SenderServiceError("REPLY_TO_INVALID");
  const address = parsed.value.address;
  const now = options.now ?? new Date();
  const result = await inTenant(tenantId, user.id, async tx => {
    await gate.assertManage(user, tx);
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`communication-reply-to:${tenantId}`]);
    const domains = await loadDomains(tx, tenantId);
    if (domains.some(row => row.domain === parsed.value.domain && domainBlockReason(row) === null)) {
      return { state: "VERIFIED_DOMAIN" as const, address };
    }
    const existing = (await tx.query<ReplyToDbRow>(
      `select id, address, state, "tokenExpiresAt", "lastRequestedAt", "confirmedAt", "requestCount" from "CommunicationReplyToAddress"
        where "tenantId" = $1 and lower(address) = lower($2) and state in ('PENDING', 'CONFIRMED') for update`, [tenantId, address])).rows[0];
    if (existing?.state === "CONFIRMED") return { state: "CONFIRMED" as const, id: existing.id, address: existing.address };
    // Review M-7: every path below sends a confirmation email; cap them per workspace, requester and mailbox.
    const counts = await replyToRequestCounts(tx, { tenantId, requesterId: user.id, address, since: new Date(now.getTime() - 24 * 3600_000) });
    if (replyToDailyCapReached(counts)) throw new SenderServiceError("REPLY_TO_DAILY_LIMIT_REACHED");
    const expiresAt = new Date(now.getTime() + SENDER_LIMITS.replyToTokenTtlSeconds * 1000);
    let id: string;
    if (existing) {
      const last = existing.lastRequestedAt ? new Date(existing.lastRequestedAt).getTime() : 0;
      const wait = Math.ceil((last + SENDER_LIMITS.replyToResendSeconds * 1000 - now.getTime()) / 1000);
      if (wait > 0) throw new SenderServiceError("REPLY_TO_RESEND_TOO_SOON", wait);
      id = existing.id;
    } else {
      const live = (await tx.query<{ count: number }>(`select count(*)::int as count from "CommunicationReplyToAddress" where "tenantId" = $1 and state in ('PENDING', 'CONFIRMED')`, [tenantId])).rows[0]?.count ?? 0;
      if (live >= SENDER_LIMITS.replyToPerTenant) throw new SenderServiceError("REPLY_TO_LIMIT_REACHED");
      id = randomUUID();
    }
    const { token, tokenHash } = issueReplyToToken({ tenantId, rowId: id, expiresAt });
    if (existing) {
      await tx.query(
        `update "CommunicationReplyToAddress" set "tokenHash" = $3, "tokenExpiresAt" = $4, "requestCount" = least("requestCount" + 1, 1000), "lastRequestedAt" = $5, "updatedAt" = $5
         where "tenantId" = $1 and id = $2`, [tenantId, id, tokenHash, expiresAt.toISOString(), now.toISOString()]);
    } else {
      await tx.query(
        `insert into "CommunicationReplyToAddress" (id, "tenantId", address, state, "tokenHash", "tokenExpiresAt", "requestedBy", "lastRequestedAt", "createdAt", "updatedAt")
         values ($1, $2, $3, 'PENDING', $4, $5, $6, $7, $7, $7)`, [id, tenantId, address, tokenHash, expiresAt.toISOString(), user.id, now.toISOString()]);
    }
    await writeAuditRow(auditor(user), { action: SENDER_AUDIT.REPLY_TO_REQUESTED, entityType: "CommunicationReplyToAddress", entityId: id, after: { address, resend: !!existing, expiresAt: expiresAt.toISOString() } }, tx);
    return { state: "PENDING" as const, id, address, expiresAt, token };
  });
  if (result.state !== "PENDING") return result;
  // After commit, so a link never exists for a rolled-back row. The link goes ONLY to the hook.
  let delivery: "QUEUED" | "NOT_SENT" | "FAILED" = "NOT_SENT";
  try {
    delivery = await replyToHook({ tenantId, replyToId: result.id, address: result.address, confirmUrl: replyToConfirmUrl(result.token), expiresAt: result.expiresAt });
  } catch {
    delivery = "FAILED";
  }
  return { state: "PENDING" as const, id: result.id, address: result.address, expiresAt: result.expiresAt.toISOString(), delivery };
}

/** Public: the mailbox owner confirms with the link's token (POST only; a GET never confirms). */
export async function confirmReplyTo(input: { token?: unknown }, options: { sourceIp?: string | null; now?: Date } = {}) {
  const limit = await checkRateLimit({ key: `comm-reply-to-confirm:${connectionOf(options.sourceIp || "unknown")}`, limit: 20, windowSeconds: 600 });
  if (!limit.allowed) throw new SenderServiceError("RATE_LIMITED", limit.resetSeconds);
  const now = options.now ?? new Date();
  const check = verifyReplyToToken(input?.token, { now });
  if (!check.ok) throw new SenderServiceError(check.code);
  const outcome = await withTransaction({ id: "", tenantId: check.tenantId }, async tx => {
    const row = (await tx.query<{ id: string; address: string; state: string; tokenHash: string | null; tokenExpiresAt: Date | string | null; requestedBy: string }>(
      `select id, address, state, "tokenHash", "tokenExpiresAt", "requestedBy" from "CommunicationReplyToAddress" where "tenantId" = $1 and id = $2 for update`,
      [check.tenantId, check.rowId])).rows[0];
    const stored = Buffer.from(row?.tokenHash ?? "");
    const given = Buffer.from(check.tokenHash);
    if (!row || row.state !== "PENDING" || stored.length !== given.length || !timingSafeEqual(stored, given)) return { result: "INVALID" as const };
    if (!row.tokenExpiresAt || new Date(row.tokenExpiresAt).getTime() <= now.getTime()) {
      await tx.query(`update "CommunicationReplyToAddress" set state = 'EXPIRED', "tokenHash" = null, "updatedAt" = $3 where "tenantId" = $1 and id = $2`, [check.tenantId, row.id, now.toISOString()]);
      return { result: "EXPIRED" as const };
    }
    await tx.query(
      `update "CommunicationReplyToAddress" set state = 'CONFIRMED', "tokenHash" = null, "tokenExpiresAt" = null, "confirmedAt" = $3, "updatedAt" = $3 where "tenantId" = $1 and id = $2`,
      [check.tenantId, row.id, now.toISOString()]);
    // The person confirming is the mailbox owner, not a workspace user: the row names the admin who
    // asked, and the metadata says the link confirmed it.
    await writeAuditRow({ id: row.requestedBy, tenantId: check.tenantId }, {
      action: SENDER_AUDIT.REPLY_TO_CONFIRMED, entityType: "CommunicationReplyToAddress", entityId: row.id,
      before: { state: "PENDING" }, after: { state: "CONFIRMED", address: row.address }, extraMetadata: { confirmedVia: "EMAIL_LINK" },
    }, tx);
    return { result: "CONFIRMED" as const, address: row.address };
  });
  if (outcome.result === "INVALID") throw new SenderServiceError("REPLY_TO_LINK_INVALID");
  if (outcome.result === "EXPIRED") throw new SenderServiceError("REPLY_TO_LINK_EXPIRED");
  return { confirmed: true, address: outcome.address };
}

export async function revokeReplyTo(user: SenderUser, id: string) {
  const tenantId = requireTenant(user);
  if (typeof id !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new SenderServiceError("REPLY_TO_NOT_FOUND");
  return inTenant(tenantId, user.id, async tx => {
    await gate.assertManage(user, tx);
    const row = (await tx.query<{ id: string; address: string; state: string }>(
      `select id, address, state from "CommunicationReplyToAddress" where "tenantId" = $1 and id = $2 and state in ('PENDING', 'CONFIRMED', 'EXPIRED') for update`, [tenantId, id])).rows[0];
    if (!row) throw new SenderServiceError("REPLY_TO_NOT_FOUND");
    await tx.query(
      `update "CommunicationReplyToAddress" set state = 'REVOKED', "tokenHash" = null, "revokedAt" = now(), "revokedBy" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [tenantId, row.id, user.id]);
    await writeAuditRow(auditor(user), { action: SENDER_AUDIT.REPLY_TO_REVOKED, entityType: "CommunicationReplyToAddress", entityId: row.id, before: { state: row.state }, after: { state: "REVOKED", address: row.address } }, tx);
    return { id: row.id, state: "REVOKED" as const };
  });
}
