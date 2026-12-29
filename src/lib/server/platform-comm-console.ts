import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { normalizeRecipientForHash, listPlatformEmailSuppressions, type PlatformSuppressionFilters, type PlatformSuppressionRow } from "@/lib/server/comm-suppression";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";
import { isSystemEmailConfigured } from "@/lib/server/system-email";

// Communications P1-4.7 (p1-4-auth-system-templates.md; P1_PLAN §7): the Super Admin console for
// platform (authentication/system) email. Route control, the canary allowlist, a message overview,
// the quarantined provider events and the platform suppression list.
//
// Rules kept here (every route calls this module after requirePlatformAdmin):
// - Every change runs in withPlatformAdminTransaction (saved membership rechecked on the same owner
//   connection) and writes its PlatformAuditLog row in that transaction: a failed audit rolls the
//   change back (the WP-9 pattern).
// - Owner decision 2026-12-13 (LEDGER "Owner decisions"): switching back to SMTP, or removing a
//   canary user, CANCELS that person's pending SES intents (they ask again); nothing is moved to
//   SMTP, so nothing is sent twice. Only QUEUED SES rows of the affected subjects change, in ONE
//   statement that also clears the sealed payload. SENDING and UNKNOWN_ACCEPTANCE rows are never
//   touched. The same eligibility rule as comm-intents.ts isPlatformCanarySubject / comm-rows.ts
//   platformEligibility decides who is affected, so the eager cancel matches what the claim would
//   do later anyway.
// - Addresses never leave this module unmasked except through the audited single-row reveal, and
//   are never logged or written to an audit row (domain only).
// - No sealed payload, subject or body is ever selected.

export type SystemEmailRoute = "SMTP" | "SES_CANARY" | "SES";
export const SYSTEM_EMAIL_ROUTES = ["SMTP", "SES_CANARY", "SES"] as const;
/** 0171: cardinality("canaryUserIds") <= 200. */
export const PLATFORM_CANARY_MAX = 200;
/** Error code written on intents this console cancels (the claim path writes FEATURE_DISABLED). */
export const ROUTE_CHANGE_CANCEL_CODE = "ROUTE_CHANGED";
export const PLATFORM_INTENT_PAGE_DEFAULT = 50;
export const PLATFORM_INTENT_PAGE_MAX = 100;

export type PlatformCommConsoleErrorCode =
  | "INVALID_INPUT"
  | "CONFIRMATION_MISMATCH"
  | "ROUTE_UNCHANGED"
  | "SMTP_NOT_SET_UP"
  | "SETTINGS_CHANGED"
  | "USER_NOT_FOUND"
  | "USER_AMBIGUOUS"
  | "CANARY_ALREADY_INCLUDED"
  | "CANARY_NOT_LISTED"
  | "CANARY_LIMIT_REACHED"
  | "SUPPRESSION_NOT_FOUND"
  | "ALREADY_SUPPRESSED"
  | "ALREADY_REVOKED"
  // Manual decision on a flagged intent (platform-comm-resolution.ts).
  | "INTENT_NOT_FOUND"
  | "INTENT_CHANGED"
  | "NOT_FLAGGED"
  | "STATUS_NOT_RESOLVABLE"
  | "ATTEMPT_IN_PROGRESS"
  | "ACCEPTANCE_EVIDENCE_EXISTS"
  | "TENANT_SCOPE_NOT_SUPPORTED";

const STATUS: Record<PlatformCommConsoleErrorCode, number> = {
  INVALID_INPUT: 400,
  CONFIRMATION_MISMATCH: 400,
  ROUTE_UNCHANGED: 409,
  SMTP_NOT_SET_UP: 409,
  SETTINGS_CHANGED: 409,
  USER_NOT_FOUND: 404,
  USER_AMBIGUOUS: 409,
  CANARY_ALREADY_INCLUDED: 409,
  CANARY_NOT_LISTED: 404,
  CANARY_LIMIT_REACHED: 409,
  SUPPRESSION_NOT_FOUND: 404,
  ALREADY_SUPPRESSED: 409,
  ALREADY_REVOKED: 409,
  INTENT_NOT_FOUND: 404,
  INTENT_CHANGED: 409,
  NOT_FLAGGED: 409,
  STATUS_NOT_RESOLVABLE: 409,
  ATTEMPT_IN_PROGRESS: 409,
  ACCEPTANCE_EVIDENCE_EXISTS: 409,
  TENANT_SCOPE_NOT_SUPPORTED: 400,
};

export class PlatformCommConsoleError extends Error {
  readonly status: number;
  constructor(readonly code: PlatformCommConsoleErrorCode) {
    super(code);
    this.name = "PlatformCommConsoleError";
    this.status = STATUS[code];
  }
}

export type ConsoleActor = { id: string };
export type ConsoleRequestContext = { requestId?: string | null; sourceIp?: string | null };

// ---------------------------------------------------------------------------------------------
// Masking
// ---------------------------------------------------------------------------------------------
/** "alice@example.com" -> "a***@example.com". Anything that isn't one plain address -> "***". */
export function maskEmailAddress(value: unknown): string {
  if (typeof value !== "string") return "***";
  const address = value.trim().toLowerCase();
  const at = address.lastIndexOf("@");
  if (at < 1 || at === address.length - 1 || address.indexOf("@") !== at) return "***";
  return `${Array.from(address)[0]}***@${address.slice(at + 1)}`;
}

/** The same mask computed in SQL, so list queries never bring a full address into the process. */
const MASKED_SQL = (column: string) =>
  `case when position('@' in ${column}) > 1 then left(${column}, 1) || '***@' || split_part(${column}, '@', 2) else '***' end`;

function domainOf(normalized: string) {
  return normalized.slice(normalized.lastIndexOf("@") + 1);
}

// ---------------------------------------------------------------------------------------------
// Input schemas (zod). Routes parse with these; nothing else reaches the database.
// ---------------------------------------------------------------------------------------------
export const reasonSchema = z.string().trim().min(3).max(500).refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value));
const userIdSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/);
export const rowIdSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/);
const routeSchema = z.enum(SYSTEM_EMAIL_ROUTES);

export const routeChangeSchema = z.object({
  route: routeSchema,
  /** The route the admin saw; a concurrent change answers SETTINGS_CHANGED instead of overwriting it. */
  expectedRoute: routeSchema,
  /** Typed confirmation: must equal `route` exactly. */
  confirmation: z.string().max(40),
  reason: reasonSchema,
}).strict();

export const canaryAddSchema = z.object({
  email: z.string().trim().min(3).max(320).optional(),
  userId: userIdSchema.optional(),
  reason: reasonSchema,
}).strict().refine(value => (value.email ? 1 : 0) + (value.userId ? 1 : 0) === 1);

export const canaryRemoveSchema = z.object({ userId: userIdSchema, reason: reasonSchema }).strict();

export const suppressionAddSchema = z.object({ address: z.string().trim().min(3).max(320), reason: reasonSchema }).strict();
export const suppressionRevokeSchema = z.object({ id: rowIdSchema, reason: reasonSchema }).strict();
export const suppressionRevealSchema = z.object({ id: rowIdSchema, reason: reasonSchema }).strict();

const cursorSchema = z.string().max(400);
export const intentListQuerySchema = z.object({
  window: z.enum(["24h", "7d"]).default("24h"),
  status: z.enum(["QUEUED", "SENDING", "SENT", "FAILED", "SUPPRESSED", "EXPIRED", "UNKNOWN_ACCEPTANCE", "CANCELLED"]).optional(),
  route: z.enum(["SMTP", "SES"]).optional(),
  category: z.enum(["AUTHENTICATION", "SYSTEM"]).optional(),
  manual: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(PLATFORM_INTENT_PAGE_MAX).default(PLATFORM_INTENT_PAGE_DEFAULT),
  cursor: cursorSchema.optional(),
}).strict();

export const quarantineQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  includeRetrying: z.enum(["true", "false"]).optional(),
  cursor: cursorSchema.optional(),
}).strict();

export const suppressionQuerySchema = z.object({
  state: z.enum(["ACTIVE", "REVOKED", "ALL"]).default("ACTIVE"),
  reason: z.enum(["HARD_BOUNCE", "COMPLAINT", "MANUAL"]).optional(),
  address: z.string().trim().min(3).max(320).optional(),
  domain: z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: cursorSchema.optional(),
}).strict();

/** Parses with a schema; any failure is INVALID_INPUT (no field values echoed back). */
export function parseInput<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new PlatformCommConsoleError("INVALID_INPUT");
  return result.data;
}

export function searchParamsObject(params: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of params) out[key] = value;
  return out;
}

// Keyset cursors: base64url JSON [isoTime, id].
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
export function encodeConsoleCursor(at: string, id: string) {
  return Buffer.from(JSON.stringify([at, id]), "utf8").toString("base64url");
}
export function decodeConsoleCursor(value: string): { at: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string"
      && ISO.test(parsed[0]) && /^[A-Za-z0-9._:-]{1,64}$/.test(parsed[1])) return { at: parsed[0], id: parsed[1] };
  } catch {
    // fall through
  }
  throw new PlatformCommConsoleError("INVALID_INPUT");
}

// ---------------------------------------------------------------------------------------------
// Eligibility (the same rule as isPlatformCanarySubject / platformEligibility) and the cancel.
// ---------------------------------------------------------------------------------------------
/**
 * SQL predicate: the intent row `i` may still use SES under (route, canary list). An active
 * platform admin whose user is not deleted is always a canary subject.
 */
const SES_ELIGIBLE_SQL = (route: string, canary: string) => `(
  ${route} = 'SES'
  or (${route} = 'SES_CANARY' and (
    i."subjectUserId" = any(${canary}::text[])
    or exists (select 1 from "PlatformAdmin" p join "User" u on u.id = p."userId"
               where p."userId" = i."subjectUserId" and p."isActive" = true and u."deletedAt" is null)
  ))
)`;

export type SettingsSnapshot = { systemEmailRoute: SystemEmailRoute; canaryUserIds: string[] };

/**
 * Cancels the QUEUED SES intents that the given settings no longer allow, limited to `subjects`
 * when given (null = every subject). One statement: status CANCELLED, sealed payload cleared,
 * error code ROUTE_CHANGED. SENDING / UNKNOWN_ACCEPTANCE / any other status is never matched; a
 * row a claim has locked is waited for and then skipped once it is SENDING (READ COMMITTED
 * re-evaluates the WHERE on the new row version). Returns the count per purpose.
 */
export async function cancelIneligibleQueuedSesIntents(
  client: Queryable,
  settings: SettingsSnapshot,
  subjects: string[] | null,
): Promise<{ total: number; byPurpose: Record<string, number> }> {
  const result = await client.query<{ purpose: string }>(
    `update "PlatformMessageIntent" i
        set status = 'CANCELLED', "sealedPayload" = null, "errorCode" = $4, "leaseExpiresAt" = null, "updatedAt" = clock_timestamp()
      where i.status = 'QUEUED' and i.route = 'SES'
        and ($3::text[] is null or i."subjectUserId" = any($3::text[]))
        and not ${SES_ELIGIBLE_SQL("$1::text", "$2")}
      returning i.purpose`,
    [settings.systemEmailRoute, settings.canaryUserIds, subjects, ROUTE_CHANGE_CANCEL_CODE],
  );
  const byPurpose: Record<string, number> = {};
  for (const row of result.rows) byPurpose[row.purpose] = (byPurpose[row.purpose] ?? 0) + 1;
  return { total: result.rows.length, byPurpose };
}

async function lockSettings(tx: PoolClient): Promise<SettingsSnapshot> {
  // The migration inserts the singleton; insert it again in case it was removed by hand.
  await tx.query(`insert into "PlatformCommunicationSettings" (id) values ('singleton') on conflict (id) do nothing`);
  const row = (await tx.query<SettingsSnapshot>(
    `select "systemEmailRoute", "canaryUserIds" from "PlatformCommunicationSettings" where id = 'singleton' for update`,
  )).rows[0];
  return { systemEmailRoute: row.systemEmailRoute, canaryUserIds: row.canaryUserIds ?? [] };
}

function auditBase(actor: ConsoleActor, ctx: ConsoleRequestContext) {
  return {
    actor: { kind: "PLATFORM_ADMIN" as const, userId: actor.id },
    channel: "HTTP" as const,
    requestId: ctx.requestId ?? null,
    sourceIp: ctx.sourceIp ?? null,
  };
}

async function auditCancel(tx: Queryable, actor: ConsoleActor, ctx: ConsoleRequestContext, reason: string, cause: string,
  settings: SettingsSnapshot, cancelled: { total: number; byPurpose: Record<string, number> }, subjectUserId: string | null) {
  if (cancelled.total === 0) return;
  await writePlatformAuditRow(tx, {
    ...auditBase(actor, ctx),
    action: "PLATFORM_EMAIL_INTENTS_CANCELLED",
    target: { type: "PLATFORM_MESSAGE_INTENTS", id: subjectUserId },
    reason,
    metadata: { cause, systemEmailRoute: settings.systemEmailRoute, cancelled: cancelled.total, byPurpose: cancelled.byPurpose, errorCode: ROUTE_CHANGE_CANCEL_CODE },
  });
}

// ---------------------------------------------------------------------------------------------
// Route control
// ---------------------------------------------------------------------------------------------
export type CanaryUserView = {
  userId: string;
  name: string | null;
  emailMasked: string;
  tenantId: string | null;
  tenantName: string | null;
  deleted: boolean;
  isPlatformAdmin: boolean;
  /** QUEUED SES intents removing this user would cancel (0 unless the route is SES_CANARY). */
  pendingSesIntents: number;
};

export type PlatformEmailRouteStatus = {
  route: SystemEmailRoute;
  /** The platform's own SMTP account is set on the server. Without it, SES is the only route. */
  smtpSetUp: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  canaryLimit: number;
  canaryUsers: CanaryUserView[];
  /** Always included while the route is SES_CANARY. */
  platformAdmins: Array<{ userId: string; name: string | null; emailMasked: string }>;
  queuedSesIntents: number;
  /** QUEUED SES intents a switch to each route would cancel now. */
  cancelPreview: Record<SystemEmailRoute, number>;
};

export async function getPlatformEmailRouteStatus(client?: Queryable): Promise<PlatformEmailRouteStatus> {
  const settings = (await queryAsSystem<{ systemEmailRoute: SystemEmailRoute; canaryUserIds: string[]; updatedAt: Date | null; updatedBy: string | null }>(
    `select "systemEmailRoute", "canaryUserIds", "updatedAt", "updatedBy" from "PlatformCommunicationSettings" where id = 'singleton'`, [], client,
  ))[0] ?? { systemEmailRoute: "SMTP" as const, canaryUserIds: [], updatedAt: null, updatedBy: null };
  const canary = settings.canaryUserIds ?? [];

  const users = await queryAsSystem<CanaryUserView & { pendingSesIntents: string | number }>(
    `select c.id as "userId", u.name, ${MASKED_SQL("lower(btrim(u.email))")} as "emailMasked", u."tenantId", t.name as "tenantName",
            (u.id is null or u."deletedAt" is not null) as deleted,
            exists (select 1 from "PlatformAdmin" p where p."userId" = c.id and p."isActive" = true and u."deletedAt" is null) as "isPlatformAdmin",
            (select count(*) from "PlatformMessageIntent" i
              where i.status = 'QUEUED' and i.route = 'SES' and i."subjectUserId" = c.id
                and $2::text = 'SES_CANARY'
                and not exists (select 1 from "PlatformAdmin" p join "User" pu on pu.id = p."userId"
                                where p."userId" = c.id and p."isActive" = true and pu."deletedAt" is null)) as "pendingSesIntents"
       from unnest($1::text[]) with ordinality as c(id, n)
       left join "User" u on u.id = c.id
       left join "Tenant" t on t.id = u."tenantId"
      order by c.n`,
    [canary, settings.systemEmailRoute], client,
  );
  const admins = await queryAsSystem<{ userId: string; name: string | null; emailMasked: string }>(
    `select u.id as "userId", u.name, ${MASKED_SQL("lower(btrim(u.email))")} as "emailMasked"
       from "PlatformAdmin" p join "User" u on u.id = p."userId"
      where p."isActive" = true and u."deletedAt" is null
      order by u.name, u.id`, [], client,
  );
  const counts = (await queryAsSystem<{ queued: string; smtp: string; canary: string }>(
    `select count(*) as queued,
            count(*) filter (where not ${SES_ELIGIBLE_SQL("'SMTP'::text", "$1")}) as smtp,
            count(*) filter (where not ${SES_ELIGIBLE_SQL("'SES_CANARY'::text", "$1")}) as canary
       from "PlatformMessageIntent" i where i.status = 'QUEUED' and i.route = 'SES'`, [canary], client,
  ))[0] ?? { queued: "0", smtp: "0", canary: "0" };

  return {
    route: settings.systemEmailRoute,
    smtpSetUp: isSystemEmailConfigured(),
    updatedAt: settings.updatedAt ? new Date(settings.updatedAt).toISOString() : null,
    updatedBy: settings.updatedBy,
    canaryLimit: PLATFORM_CANARY_MAX,
    canaryUsers: users.map(row => ({ ...row, pendingSesIntents: Number(row.pendingSesIntents) })),
    platformAdmins: admins,
    queuedSesIntents: Number(counts.queued),
    cancelPreview: { SMTP: Number(counts.smtp), SES_CANARY: Number(counts.canary), SES: 0 },
  };
}

export async function changePlatformEmailRoute(actor: ConsoleActor, input: z.infer<typeof routeChangeSchema>, ctx: ConsoleRequestContext = {}) {
  if (input.confirmation.trim() !== input.route) throw new PlatformCommConsoleError("CONFIRMATION_MISMATCH");
  // Both other routes send (some) sign-in email through the SMTP account: without one, nobody
  // outside the trial could reset a password.
  if (input.route !== "SES" && !isSystemEmailConfigured()) throw new PlatformCommConsoleError("SMTP_NOT_SET_UP");
  return withPlatformAdminTransaction(actor, {}, async tx => {
    const before = await lockSettings(tx);
    if (before.systemEmailRoute !== input.expectedRoute) throw new PlatformCommConsoleError("SETTINGS_CHANGED");
    if (before.systemEmailRoute === input.route) throw new PlatformCommConsoleError("ROUTE_UNCHANGED");
    await tx.query(
      `update "PlatformCommunicationSettings" set "systemEmailRoute" = $1, "updatedBy" = $2, "updatedAt" = clock_timestamp() where id = 'singleton'`,
      [input.route, actor.id],
    );
    const after: SettingsSnapshot = { systemEmailRoute: input.route, canaryUserIds: before.canaryUserIds };
    const cancelled = await cancelIneligibleQueuedSesIntents(tx, after, null);
    await writePlatformAuditRow(tx, {
      ...auditBase(actor, ctx),
      action: "PLATFORM_EMAIL_ROUTE_CHANGED",
      target: { type: "PLATFORM_COMMUNICATION_SETTINGS", id: "singleton" },
      reason: input.reason,
      before: { systemEmailRoute: before.systemEmailRoute },
      after: { systemEmailRoute: input.route },
      metadata: { cancelledQueuedSesIntents: cancelled.total, canaryUserCount: before.canaryUserIds.length },
    });
    await auditCancel(tx, actor, ctx, input.reason, "ROUTE_CHANGED", after, cancelled, null);
    return { route: input.route, previousRoute: before.systemEmailRoute, cancelledQueuedSesIntents: cancelled.total };
  });
}

// ---------------------------------------------------------------------------------------------
// Canary users
// ---------------------------------------------------------------------------------------------
async function findUser(tx: Queryable, input: { email?: string; userId?: string }) {
  const rows = input.userId
    ? (await tx.query<{ id: string; tenantId: string | null }>(`select id, "tenantId" from "User" where id = $1 and "deletedAt" is null`, [input.userId])).rows
    : (await tx.query<{ id: string; tenantId: string | null }>(
      `select id, "tenantId" from "User" where lower(btrim(email)) = $1 and "deletedAt" is null limit 2`, [String(input.email).trim().toLowerCase()])).rows;
  if (rows.length === 0) throw new PlatformCommConsoleError("USER_NOT_FOUND");
  if (rows.length > 1) throw new PlatformCommConsoleError("USER_AMBIGUOUS");
  return rows[0];
}

async function isActivePlatformAdmin(tx: Queryable, userId: string) {
  const result = await tx.query(
    `select 1 from "PlatformAdmin" p join "User" u on u.id = p."userId" where p."userId" = $1 and p."isActive" = true and u."deletedAt" is null limit 1`, [userId]);
  return (result.rowCount ?? 0) > 0;
}

export async function addPlatformCanaryUser(actor: ConsoleActor, input: z.infer<typeof canaryAddSchema>, ctx: ConsoleRequestContext = {}) {
  return withPlatformAdminTransaction(actor, {}, async tx => {
    const before = await lockSettings(tx);
    const user = await findUser(tx, input);
    if (before.canaryUserIds.includes(user.id) || await isActivePlatformAdmin(tx, user.id)) throw new PlatformCommConsoleError("CANARY_ALREADY_INCLUDED");
    if (before.canaryUserIds.length >= PLATFORM_CANARY_MAX) throw new PlatformCommConsoleError("CANARY_LIMIT_REACHED");
    const next = [...before.canaryUserIds, user.id];
    await tx.query(
      `update "PlatformCommunicationSettings" set "canaryUserIds" = $1::text[], "updatedBy" = $2, "updatedAt" = clock_timestamp() where id = 'singleton'`,
      [next, actor.id],
    );
    await writePlatformAuditRow(tx, {
      ...auditBase(actor, ctx),
      action: "PLATFORM_EMAIL_CANARY_USER_ADDED",
      target: { type: "USER", id: user.id, tenantId: user.tenantId },
      reason: input.reason,
      before: { canaryUserIds: before.canaryUserIds },
      after: { canaryUserIds: next },
      metadata: { systemEmailRoute: before.systemEmailRoute, lookup: input.email ? "EMAIL" : "USER_ID" },
    });
    return { userId: user.id, canaryUserCount: next.length };
  });
}

export async function removePlatformCanaryUser(actor: ConsoleActor, input: z.infer<typeof canaryRemoveSchema>, ctx: ConsoleRequestContext = {}) {
  return withPlatformAdminTransaction(actor, {}, async tx => {
    const before = await lockSettings(tx);
    if (!before.canaryUserIds.includes(input.userId)) throw new PlatformCommConsoleError("CANARY_NOT_LISTED");
    const next = before.canaryUserIds.filter(id => id !== input.userId);
    await tx.query(
      `update "PlatformCommunicationSettings" set "canaryUserIds" = $1::text[], "updatedBy" = $2, "updatedAt" = clock_timestamp() where id = 'singleton'`,
      [next, actor.id],
    );
    const after: SettingsSnapshot = { systemEmailRoute: before.systemEmailRoute, canaryUserIds: next };
    // Only this subject is affected. While the route is SES everyone stays eligible (nothing
    // cancelled); a platform admin stays a canary subject whatever the list says.
    const cancelled = await cancelIneligibleQueuedSesIntents(tx, after, [input.userId]);
    const tenantId = (await tx.query<{ tenantId: string | null }>(`select "tenantId" from "User" where id = $1`, [input.userId])).rows[0]?.tenantId ?? null;
    await writePlatformAuditRow(tx, {
      ...auditBase(actor, ctx),
      action: "PLATFORM_EMAIL_CANARY_USER_REMOVED",
      target: { type: "USER", id: input.userId, tenantId },
      reason: input.reason,
      before: { canaryUserIds: before.canaryUserIds },
      after: { canaryUserIds: next },
      metadata: { systemEmailRoute: before.systemEmailRoute, cancelledQueuedSesIntents: cancelled.total },
    });
    await auditCancel(tx, actor, ctx, input.reason, "CANARY_USER_REMOVED", after, cancelled, input.userId);
    return { userId: input.userId, canaryUserCount: next.length, cancelledQueuedSesIntents: cancelled.total };
  });
}

// ---------------------------------------------------------------------------------------------
// Message overview
// ---------------------------------------------------------------------------------------------
export type PlatformMessageOverview = {
  window: "24h" | "7d";
  total: number;
  byStatus: Record<string, number>;
  byRoute: Record<string, number>;
  byCategory: Record<string, number>;
  /**
   * Open manual decisions, all time: every flagged intent (review I-1/M-5: UNKNOWN_ACCEPTANCE rows
   * flagged after ageing or near expiry, rows that expired while UNKNOWN_ACCEPTANCE, and SENT rows
   * with evidence of a possible double send).
   */
  needsManualDecision: number;
};

const WINDOW_INTERVAL = { "24h": "24 hours", "7d": "7 days" } as const;

export async function getPlatformMessageOverview(window: "24h" | "7d", client?: Queryable): Promise<PlatformMessageOverview> {
  const rows = await queryAsSystem<{ status: string; route: string; category: string; n: string }>(
    `select status, route, category, count(*) as n from "PlatformMessageIntent"
      where "createdAt" >= clock_timestamp() - $1::interval group by status, route, category`,
    [WINDOW_INTERVAL[window]], client,
  );
  const manual = (await queryAsSystem<{ n: string }>(
    `select count(*) as n from "PlatformMessageIntent" where "needsManualDecision" = true`, [], client,
  ))[0];
  const overview: PlatformMessageOverview = { window, total: 0, byStatus: {}, byRoute: {}, byCategory: {}, needsManualDecision: Number(manual?.n ?? 0) };
  for (const row of rows) {
    const n = Number(row.n);
    overview.total += n;
    overview.byStatus[row.status] = (overview.byStatus[row.status] ?? 0) + n;
    overview.byRoute[row.route] = (overview.byRoute[row.route] ?? 0) + n;
    overview.byCategory[row.category] = (overview.byCategory[row.category] ?? 0) + n;
  }
  return overview;
}

export type PlatformIntentListRow = {
  id: string;
  purpose: string;
  category: string;
  route: string;
  status: string;
  attempts: number;
  recipientMasked: string;
  subjectUserId: string;
  templateId: string;
  templateVersion: number;
  errorCode: string | null;
  deliveryState: string;
  latestEventType: string | null;
  needsManualDecision: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  acceptedAt: string | null;
};

/** One page of recent platform intents, newest first. Never selects the payload or the full address. */
export async function listPlatformIntents(query: z.infer<typeof intentListQuerySchema>, client?: Queryable): Promise<{ rows: PlatformIntentListRow[]; nextCursor: string | null }> {
  const values: unknown[] = [WINDOW_INTERVAL[query.window]];
  const clauses = [`"createdAt" >= clock_timestamp() - $1::interval`];
  const add = (sql: (p: string) => string, value: unknown) => { values.push(value); clauses.push(sql(`$${values.length}`)); };
  if (query.status) add(p => `status = ${p}`, query.status);
  if (query.route) add(p => `route = ${p}`, query.route);
  if (query.category) add(p => `category = ${p}`, query.category);
  if (query.manual === "true") clauses.push(`"needsManualDecision" = true`);
  if (query.cursor) {
    const cursor = decodeConsoleCursor(query.cursor);
    values.push(cursor.at, cursor.id);
    clauses.push(`("createdAt", id) < ($${values.length - 1}::timestamptz, $${values.length})`);
  }
  values.push(query.limit + 1);
  const rows = await queryAsSystem<Omit<PlatformIntentListRow, "createdAt" | "updatedAt" | "expiresAt" | "acceptedAt"> & {
    createdAt: string; updatedAt: Date; expiresAt: Date; acceptedAt: Date | null;
  }>(
    `select id, purpose, category, route, status, attempts, ${MASKED_SQL("recipient")} as "recipientMasked", "subjectUserId",
            "templateId", "templateVersion", "errorCode", "deliveryState", "latestEventType", "needsManualDecision",
            to_char("createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAt", "updatedAt", "expiresAt", "acceptedAt"
       from "PlatformMessageIntent"
      where ${clauses.join(" and ")}
      order by "createdAt" desc, id desc
      limit $${values.length}`,
    values, client,
  );
  const page = rows.slice(0, query.limit).map((row): PlatformIntentListRow => ({
    ...row,
    updatedAt: new Date(row.updatedAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
    acceptedAt: row.acceptedAt ? new Date(row.acceptedAt).toISOString() : null,
  }));
  const last = page[page.length - 1];
  return { rows: page, nextCursor: rows.length > query.limit && last ? encodeConsoleCursor(last.createdAt, last.id) : null };
}

// ---------------------------------------------------------------------------------------------
// Suppressions
// ---------------------------------------------------------------------------------------------
export type MaskedSuppressionRow = Omit<PlatformSuppressionRow, "address"> & { addressMasked: string };

export function maskSuppressionRow(row: PlatformSuppressionRow): MaskedSuppressionRow {
  const { address, ...rest } = row;
  return { ...rest, addressMasked: maskEmailAddress(address) };
}

export async function listMaskedSuppressions(query: z.infer<typeof suppressionQuerySchema>, client?: Queryable) {
  const filters: PlatformSuppressionFilters = { state: query.state, limit: query.limit };
  if (query.reason) filters.reason = query.reason;
  if (query.address) {
    if (!normalizeRecipientForHash(query.address)) throw new PlatformCommConsoleError("INVALID_INPUT");
    filters.address = query.address;
  }
  if (query.domain) filters.domain = query.domain.toLowerCase().replace(/\.$/, "");
  if (query.cursor) {
    const cursor = decodeConsoleCursor(query.cursor);
    filters.cursor = { createdAt: cursor.at, id: cursor.id };
  }
  const result = await listPlatformEmailSuppressions(filters, client);
  return { rows: result.rows.map(maskSuppressionRow), nextCursor: result.nextCursor };
}

export async function addManualSuppression(actor: ConsoleActor, input: z.infer<typeof suppressionAddSchema>, ctx: ConsoleRequestContext = {}) {
  const recipient = normalizeRecipientForHash(input.address);
  if (!recipient || recipient.normalized.length > 320) throw new PlatformCommConsoleError("INVALID_INPUT");
  return withPlatformAdminTransaction(actor, {}, async tx => {
    const active = await tx.query(`select 1 from "PlatformEmailSuppression" where "addressHash" = $1 and "revokedAt" is null limit 1`, [recipient.hash]);
    if (active.rowCount) throw new PlatformCommConsoleError("ALREADY_SUPPRESSED");
    const id = randomUUID();
    const inserted = await tx.query(
      `insert into "PlatformEmailSuppression" (id, "addressHash", address, reason, "createdBy")
       values ($1, $2, $3, 'MANUAL', $4)
       on conflict ("addressHash", reason) where "revokedAt" is null do nothing`,
      [id, recipient.hash, recipient.normalized, actor.id],
    );
    if (inserted.rowCount !== 1) throw new PlatformCommConsoleError("ALREADY_SUPPRESSED");
    await writePlatformAuditRow(tx, {
      ...auditBase(actor, ctx),
      action: "PLATFORM_EMAIL_SUPPRESSION_MANUAL_ADDED",
      target: { type: "PLATFORM_EMAIL_SUPPRESSION", id },
      reason: input.reason,
      metadata: { reason: "MANUAL", recipientDomain: recipient.domain },
    });
    return { id, addressMasked: maskEmailAddress(recipient.normalized) };
  });
}

export async function revokeSuppression(actor: ConsoleActor, input: z.infer<typeof suppressionRevokeSchema>, ctx: ConsoleRequestContext = {}) {
  return withPlatformAdminTransaction(actor, {}, async tx => {
    const current = (await tx.query<{ address: string; reason: string; revokedAt: Date | null }>(
      `select address, reason, "revokedAt" from "PlatformEmailSuppression" where id = $1 for update`, [input.id])).rows[0];
    if (!current) throw new PlatformCommConsoleError("SUPPRESSION_NOT_FOUND");
    if (current.revokedAt) throw new PlatformCommConsoleError("ALREADY_REVOKED");
    await tx.query(
      `update "PlatformEmailSuppression" set "revokedAt" = clock_timestamp(), "revokedBy" = $2, "revokeReason" = $3 where id = $1 and "revokedAt" is null`,
      [input.id, actor.id, input.reason],
    );
    await writePlatformAuditRow(tx, {
      ...auditBase(actor, ctx),
      action: "PLATFORM_EMAIL_SUPPRESSION_REVOKED",
      target: { type: "PLATFORM_EMAIL_SUPPRESSION", id: input.id },
      reason: input.reason,
      before: { revoked: false },
      after: { revoked: true },
      metadata: { reason: current.reason, recipientDomain: domainOf(current.address) },
    });
    return { id: input.id, revoked: true };
  });
}

/** The one place a full address leaves this module: one row, a stated reason, audited first. */
export async function revealSuppressionAddress(actor: ConsoleActor, input: z.infer<typeof suppressionRevealSchema>, ctx: ConsoleRequestContext = {}) {
  return withPlatformAdminTransaction(actor, {}, async tx => {
    const row = (await tx.query<{ address: string }>(`select address from "PlatformEmailSuppression" where id = $1`, [input.id])).rows[0];
    if (!row) throw new PlatformCommConsoleError("SUPPRESSION_NOT_FOUND");
    await writePlatformAuditRow(tx, {
      ...auditBase(actor, ctx),
      action: "PLATFORM_EMAIL_SUPPRESSION_REVEALED",
      target: { type: "PLATFORM_EMAIL_SUPPRESSION", id: input.id },
      reason: input.reason,
      metadata: { recipientDomain: domainOf(row.address) },
    });
    return { id: input.id, address: row.address };
  });
}
