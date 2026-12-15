import type { PoolClient } from "pg";
import { z } from "zod";
import { getPool } from "@/lib/db/pool";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import type { TransactionClient } from "@/lib/db/transaction";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { featureStateFromSnapshot } from "@/lib/communication-gates/registry";
import {
  CANARY_MAX_USERS,
  CANARY_SOURCES,
  campaignEmailEngineFor,
  evaluateCanaryHealth,
  evaluateReadiness,
  planEmailRoutingTransition,
  type CanaryHealth,
  type CanaryStats,
  type EmailRouting,
  type IntentCategory,
  type Readiness,
  type ReadinessFacts,
  type TransitionRequest,
} from "@/lib/communication-routing/email-routing";
import { loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { resolveSenderForSendNow } from "@/lib/server/comm-senders";
import { findPriceVersion, getIncludedQuotaStatus, loadCreditAccount } from "@/lib/server/comm-credits";
import { readEmailRouting } from "@/lib/server/comm-email-routing-read";
import { logEvent } from "@/lib/server/logger";
import { createPlatformAdminNotification, createUserNotification } from "@/lib/server/notifications";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// Communications P2 WP-N (P2_PLAN §7.10, §9; Q14 = (a)): the Super Admin control of a workspace's email
// route ("TenantEmailRouting", migration 0195), its readiness and canary health, the daily job that
// blocks the legacy email connector when the 14-day rollback window ends, and the P3 campaign-engine hook.
//
// - Super Admin only, on the owner path (withPlatformAdminTransaction: saved membership rechecked on the
//   same connection, app.tenant_id = the workspace), a typed confirmation (the action's name), a reason
//   and an optimistic version; audited in PlatformAuditLog in the same transaction (a failed audit rolls
//   the change back). Moving forward (START_CANARY, UPDATE_CANARY, MOVE_TO_SES) needs readiness: the
//   Communications email + workflow features, a verified domain, both configuration sets READY, a usable
//   sender for system (workflow) mail, a credit account with a price in force and credits or postpaid
//   headroom. MOVE_TO_SES also needs a healthy canary. ROLLBACK to LEGACY needs nothing (an emergency),
//   but from SES only before legacyRollbackUntil.
// - The daily job (processEmailRoutingRollbackExpiry) moves SES rows whose window has ended to BLOCKED,
//   audits as SYSTEM job "communications-email-routing" and notifies the workspace's admins and the
//   platform admins. Registration is the coordinator's (WP-N report §5).
// WhatsApp and SMS connectors are never read or changed here.

export const EMAIL_ROUTING_ERROR_STATUS = {
  INVALID_INPUT: 400,
  CONFIRMATION_MISMATCH: 400,
  CANARY_EMPTY: 400,
  CANARY_USER_NOT_FOUND: 400,
  FORBIDDEN: 403,
  TENANT_NOT_FOUND: 404,
  ROUTE_CHANGED: 409,
  TRANSITION_NOT_ALLOWED: 409,
  NOT_READY: 409,
  CANARY_UNHEALTHY: 409,
  ROLLBACK_WINDOW_CLOSED: 409,
  ROLLBACK_WINDOW_OPEN: 409,
} as const;
export type EmailRoutingErrorCode = keyof typeof EMAIL_ROUTING_ERROR_STATUS;

export class EmailRoutingError extends Error {
  readonly status: number;
  constructor(readonly code: EmailRoutingErrorCode, readonly details: Record<string, unknown> = {}) {
    super(code);
    this.name = "EmailRoutingError";
    this.status = EMAIL_ROUTING_ERROR_STATUS[code];
  }
}

const SYSTEM_JOB = "communications-email-routing";
const ID = /^[A-Za-z0-9._:-]{1,200}$/;

// ---------------------------------------------------------------------------------------------
// Readiness and canary health (read on the caller's transaction, scoped to the workspace)
// ---------------------------------------------------------------------------------------------
const CATEGORIES: IntentCategory[] = ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"];

export async function loadEmailRoutingReadinessFacts(client: Queryable, tenantId: string, now: Date): Promise<ReadinessFacts> {
  const snapshot = await loadTenantCommunicationGateSnapshot(client, tenantId);
  const on = (key: "COMMUNICATIONS_EMAIL" | "COMMUNICATIONS_EMAIL_WORKFLOW") => ["ON", "TRIAL"].includes(featureStateFromSnapshot(snapshot, key, now));
  const domains = (await client.query<{ n: number }>(
    `select count(*)::int as n from "CommunicationDomain" d
       join "CommunicationSesTenant" st on st.id = d."sesTenantId" and st."tenantId" = d."tenantId"
      where d."tenantId" = $1 and d.state = 'VERIFIED' and d."verifiedForSending" = true and st.state = 'ACTIVE' and st."sendingStatus" = 'ENABLED'`,
    [tenantId])).rows[0]?.n ?? 0;
  const sets = (await client.query<{ profile: "TX" | "MKT"; state: string }>(
    `select cs.profile, cs.state from "CommunicationConfigurationSet" cs
       join "CommunicationSesTenant" st on st.id = cs."sesTenantId" and st."tenantId" = cs."tenantId"
      where cs."tenantId" = $1`, [tenantId])).rows;
  const senders = {} as Record<IntentCategory, string | null>;
  for (const category of CATEGORIES) {
    const resolved = await resolveSenderForSendNow(client as TransactionClient, {
      tenantId, channel: "EMAIL", category, requestedSenderId: null, actor: { kind: "AUTOMATION", source: "WORKFLOW" },
    });
    senders[category] = resolved.ok ? null : resolved.code;
  }
  const account = await loadCreditAccount(client, tenantId);
  const price = account ? await findPriceVersion(client, tenantId, account.currency, now) : null;
  let available = 0;
  if (account) {
    const included = await getIncludedQuotaStatus(client, tenantId, now);
    const prepaid = (await client.query<{ n: string }>(
      `select coalesce(sum("grantedCredits" - "reservedCredits" - "capturedCredits" - "expiredCredits"), 0)::text as n
         from "CommunicationCreditBucket" where "tenantId" = $1 and kind = 'PREPAID' and ("expiresAt" is null or "expiresAt" > $2)`,
      [tenantId, now])).rows[0]?.n ?? "0";
    available = Math.max(0, included.remaining) + Math.max(0, Number(prepaid));
  }
  return {
    verifiedDomainCount: Number(domains),
    configurationSets: { TX: sets.find(s => s.profile === "TX")?.state ?? null, MKT: sets.find(s => s.profile === "MKT")?.state ?? null },
    senders,
    credits: { account: !!account, price: !!price, availableCredits: available, postpaidHeadroom: !!account?.postpaidEnabled && (account?.postpaidCapCredits ?? 0) > 0 },
    features: { email: on("COMMUNICATIONS_EMAIL"), workflow: on("COMMUNICATIONS_EMAIL_WORKFLOW") },
  };
}

export async function loadCanaryStats(client: Queryable, tenantId: string, since: Date | null): Promise<CanaryStats> {
  if (!since) return { total: 0, accepted: 0, failed: 0, bounced: 0, complained: 0, needsManualDecision: 0 };
  const row = (await client.query<CanaryStats>(
    `select count(*)::int as total,
            count(*) filter (where status = 'SENT' or "acceptedAt" is not null)::int as accepted,
            count(*) filter (where status = 'FAILED')::int as failed,
            count(*) filter (where "deliveryState" = 'BOUNCED')::int as bounced,
            count(*) filter (where "deliveryState" = 'COMPLAINED')::int as complained,
            count(*) filter (where "needsManualDecision")::int as "needsManualDecision"
       from "CommunicationOutbox" where "tenantId" = $1 and dispatcher = 'COMM_SERVICE' and "createdAt" >= $2`,
    [tenantId, since])).rows[0];
  return {
    total: Number(row?.total ?? 0), accepted: Number(row?.accepted ?? 0), failed: Number(row?.failed ?? 0),
    bounced: Number(row?.bounced ?? 0), complained: Number(row?.complained ?? 0), needsManualDecision: Number(row?.needsManualDecision ?? 0),
  };
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------
const iso = (value: Date | null) => (value ? value.toISOString() : null);

export type EmailRoutingView = {
  tenantId: string;
  state: EmailRouting["state"];
  canaryPercent: number;
  canaryUserIds: string[];
  canarySources: string[];
  marketingPurposeKey: string;
  canaryStartedAt: string | null;
  sesSince: string | null;
  legacyRollbackUntil: string | null;
  blockedAt: string | null;
  version: number;
  campaignEmailEngine: "LEGACY" | "COMM_V1";
};

export function emailRoutingView(tenantId: string, routing: EmailRouting): EmailRoutingView {
  return {
    tenantId, state: routing.state, canaryPercent: routing.canaryPercent, canaryUserIds: routing.canaryUserIds, canarySources: routing.canarySources,
    marketingPurposeKey: routing.marketingPurposeKey, canaryStartedAt: iso(routing.canaryStartedAt), sesSince: iso(routing.sesSince),
    legacyRollbackUntil: iso(routing.legacyRollbackUntil), blockedAt: iso(routing.blockedAt), version: routing.version,
    campaignEmailEngine: campaignEmailEngineFor(routing.state),
  };
}

/** Every workspace's route (owner path, read only; max 500). Missing row = LEGACY. */
export async function listEmailRoutingForPlatform() {
  const rows = await queryAsSystem<{ tenantId: string; tenantName: string; tenantStatus: string | null; state: string | null; canaryPercent: number | null; legacyRollbackUntil: Date | null; blockedAt: Date | null; version: number | null }>(
    `select t.id as "tenantId", t.name as "tenantName", t.status as "tenantStatus", r.state, r."canaryPercent", r."legacyRollbackUntil", r."blockedAt", r.version
       from "Tenant" t left join "TenantEmailRouting" r on r."tenantId" = t.id
      order by t.name asc, t.id asc limit 500`);
  return {
    tenants: rows.map(row => ({
      tenantId: row.tenantId, tenantName: row.tenantName, tenantStatus: row.tenantStatus, state: row.state ?? "LEGACY",
      canaryPercent: Number(row.canaryPercent ?? 0), legacyRollbackUntil: row.legacyRollbackUntil ? new Date(row.legacyRollbackUntil).toISOString() : null,
      blockedAt: row.blockedAt ? new Date(row.blockedAt).toISOString() : null, version: Number(row.version ?? 0),
    })),
  };
}

async function dbNow(client: Queryable): Promise<Date> {
  const value = (await client.query<{ now: Date }>("select now() as now")).rows[0]?.now;
  return value instanceof Date ? value : new Date(String(value));
}

async function assertTenant(client: Queryable, tenantId: string) {
  if (!ID.test(tenantId)) throw new EmailRoutingError("INVALID_INPUT");
  const found = (await client.query<{ id: string }>(`select id from "Tenant" where id = $1`, [tenantId])).rows[0];
  if (!found) throw new EmailRoutingError("TENANT_NOT_FOUND");
}

/** One workspace's route with its readiness and canary health (Super Admin; owner path, read only). */
export async function getEmailRoutingDetailForPlatform(admin: { id: string; isPlatformAdmin?: boolean | null }, tenantId: string) {
  if (!admin?.isPlatformAdmin) throw new EmailRoutingError("FORBIDDEN");
  if (typeof tenantId !== "string") throw new EmailRoutingError("INVALID_INPUT");
  return withPlatformAdminTransaction(admin, { tenantId }, async (tx: PoolClient) => {
    await assertTenant(tx, tenantId);
    const now = await dbNow(tx);
    const routing = await readEmailRouting(tx, tenantId);
    const readiness = evaluateReadiness(await loadEmailRoutingReadinessFacts(tx, tenantId, now));
    const stats = await loadCanaryStats(tx, tenantId, routing.canaryStartedAt);
    return { routing: emailRoutingView(tenantId, routing), readiness, canary: { stats, health: evaluateCanaryHealth(stats) } };
  });
}

// ---------------------------------------------------------------------------------------------
// Super Admin transitions
// ---------------------------------------------------------------------------------------------
const canarySchema = z.object({
  percent: z.number().int().min(0).max(100),
  userIds: z.array(z.string().regex(ID)).max(CANARY_MAX_USERS).default([]),
  sources: z.array(z.enum(CANARY_SOURCES)).max(CANARY_SOURCES.length).default([]),
}).strict();

export const emailRoutingChangeSchema = z.object({
  tenantId: z.string().regex(ID),
  action: z.enum(["START_CANARY", "UPDATE_CANARY", "MOVE_TO_SES", "ROLLBACK"]),
  reason: z.string().trim().min(5).max(1000),
  confirmation: z.string().max(40),
  expectedVersion: z.number().int().min(0),
  canary: canarySchema.optional(),
  marketingPurposeKey: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/).optional(),
}).strict();
export type EmailRoutingChangeInput = z.infer<typeof emailRoutingChangeSchema>;

export type EmailRoutingRequestContext = { requestId?: string | null; sourceIp?: string | null };

function auditSnapshot(routing: EmailRouting) {
  return {
    state: routing.state, canaryPercent: routing.canaryPercent, canaryUserCount: routing.canaryUserIds.length, canarySources: routing.canarySources,
    marketingPurposeKey: routing.marketingPurposeKey, sesSince: iso(routing.sesSince), legacyRollbackUntil: iso(routing.legacyRollbackUntil), version: routing.version,
  };
}

async function writeRouting(client: Queryable, tenantId: string, exists: boolean, next: EmailRouting, extra: { reason: string; updatedBy: string | null; rollback: boolean }) {
  const values = [
    tenantId, next.state, next.canaryPercent, next.canaryUserIds, next.canarySources, next.marketingPurposeKey, next.canaryStartedAt, next.sesSince,
    next.legacyRollbackUntil, next.blockedAt, extra.reason, next.version, extra.updatedBy, extra.rollback,
  ];
  if (exists) {
    const updated = await client.query(
      `update "TenantEmailRouting" set state = $2, "canaryPercent" = $3, "canaryUserIds" = $4::text[], "canarySources" = $5::text[], "marketingPurposeKey" = $6,
         "canaryStartedAt" = $7, "sesSince" = $8, "legacyRollbackUntil" = $9, "blockedAt" = $10, "lastChangeReason" = $11, version = $12, "updatedBy" = $13,
         "lastRollbackAt" = case when $14::boolean then now() else "lastRollbackAt" end, "updatedAt" = now()
       where "tenantId" = $1`, values);
    if (updated.rowCount !== 1) throw new EmailRoutingError("ROUTE_CHANGED");
    return;
  }
  await client.query(
    `insert into "TenantEmailRouting" ("tenantId", state, "canaryPercent", "canaryUserIds", "canarySources", "marketingPurposeKey", "canaryStartedAt", "sesSince",
       "legacyRollbackUntil", "blockedAt", "lastChangeReason", version, "updatedBy", "lastRollbackAt")
     values ($1, $2, $3, $4::text[], $5::text[], $6, $7, $8, $9, $10, $11, $12, $13, case when $14::boolean then now() else null end)`, values);
}

/**
 * One Super Admin change of a workspace's email route, decided on the locked current state with the
 * database clock. Returns the new view; refusals are EmailRoutingError with a stable code.
 */
export async function changeEmailRoutingForPlatform(admin: { id: string; isPlatformAdmin?: boolean | null }, raw: unknown, context: EmailRoutingRequestContext = {}) {
  if (!admin?.isPlatformAdmin) throw new EmailRoutingError("FORBIDDEN");
  const parsed = emailRoutingChangeSchema.safeParse(raw);
  if (!parsed.success) throw new EmailRoutingError("INVALID_INPUT");
  const input = parsed.data;
  if (input.confirmation !== input.action) throw new EmailRoutingError("CONFIRMATION_MISMATCH");
  const { tenantId } = input;
  return withPlatformAdminTransaction(admin, { tenantId }, async (tx: PoolClient) => {
    await assertTenant(tx, tenantId);
    // Serializes changes per workspace even before the row exists.
    await tx.query("select pg_advisory_xact_lock(hashtext('comm-email-routing:' || $1))", [tenantId]);
    const exists = !!(await tx.query(`select 1 from "TenantEmailRouting" where "tenantId" = $1 for update`, [tenantId])).rows[0];
    const current = await readEmailRouting(tx, tenantId);
    if (current.version !== input.expectedVersion) throw new EmailRoutingError("ROUTE_CHANGED");
    const now = await dbNow(tx);
    const forward = input.action !== "ROLLBACK";
    let readiness: Readiness | null = null;
    let health: CanaryHealth | null = null;
    if (forward) readiness = evaluateReadiness(await loadEmailRoutingReadinessFacts(tx, tenantId, now));
    if (input.action === "MOVE_TO_SES") health = evaluateCanaryHealth(await loadCanaryStats(tx, tenantId, current.canaryStartedAt));
    let request: TransitionRequest;
    if (input.action === "START_CANARY" || input.action === "UPDATE_CANARY") {
      if (!input.canary) throw new EmailRoutingError("INVALID_INPUT");
      const userIds = [...new Set(input.canary.userIds)];
      if (userIds.length) {
        const found = (await tx.query<{ id: string }>(`select id from "User" where "tenantId" = $1 and id = any($2::text[]) and "deletedAt" is null`, [tenantId, userIds])).rows;
        if (found.length !== userIds.length) throw new EmailRoutingError("CANARY_USER_NOT_FOUND");
      }
      request = { action: input.action, canary: { percent: input.canary.percent, userIds, sources: input.canary.sources } };
    } else {
      request = { action: input.action };
    }
    const plan = planEmailRoutingTransition(current, request, now, readiness, health);
    if (!plan.ok) throw new EmailRoutingError(plan.code, { ...(plan.blockers ? { blockers: plan.blockers } : {}), ...(plan.health ? { health: plan.health } : {}) });
    const next: EmailRouting = { ...plan.next, marketingPurposeKey: forward && input.marketingPurposeKey ? input.marketingPurposeKey : plan.next.marketingPurposeKey };
    await writeRouting(tx, tenantId, exists, next, { reason: input.reason, updatedBy: admin.id, rollback: input.action === "ROLLBACK" });
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: admin.id },
      action: "COMMUNICATION_EMAIL_ROUTING_CHANGED",
      target: { type: "TENANT_EMAIL_ROUTING", id: tenantId, tenantId },
      before: auditSnapshot(current),
      after: auditSnapshot(next),
      reason: input.reason,
      channel: "HTTP",
      requestId: context.requestId ?? null,
      sourceIp: context.sourceIp ?? null,
      metadata: { action: input.action, ...(readiness ? { warnings: readiness.warnings } : {}), ...(health ? { canaryHealth: health.code } : {}) },
    }, { authorityClient: tx });
    return { routing: emailRoutingView(tenantId, await readEmailRouting(tx, tenantId)), readiness };
  });
}

// ---------------------------------------------------------------------------------------------
// The daily job: rollback windows that ended -> BLOCKED (audited, notified)
// ---------------------------------------------------------------------------------------------
export type RollbackExpiryResult = { examined: number; blocked: number; skipped: number; failed: number };

async function notifyBlocked(client: Queryable, tenantId: string, tenantName: string | null, routing: EmailRouting) {
  const title = "Legacy email connector retired";
  const message = `Email for ${tenantName ?? "this workspace"} now goes only through Unnatify email (Amazon SES). The 14-day rollback window ended, so the workspace's own SMTP/HTTP email connector can no longer send new email. WhatsApp and SMS connectors are not affected.`;
  const data = { kind: "COMMUNICATION_EMAIL_ROUTING_BLOCKED", tenantId, legacyRollbackUntil: iso(routing.legacyRollbackUntil), version: routing.version };
  const admins = (await client.query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId" and r."tenantId" = u."tenantId"
      where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}
      order by u."createdAt" asc limit 50`, [tenantId])).rows;
  for (const admin of admins) await createUserNotification({ tenantId, userId: admin.id, title, message, data, category: "INTEGRATIONS" }, client);
  const platform = (await client.query<{ id: string }>(
    `select u.id from "PlatformAdmin" p join "User" u on u.id = p."userId" where p."isActive" = true and u."deletedAt" is null limit 50`)).rows;
  for (const admin of platform) await createPlatformAdminNotification({ userId: admin.id, title: `${title}: ${tenantName ?? tenantId}`, message, data, category: "INTEGRATIONS" }, client);
  return admins.length + platform.length;
}

async function blockOne(tenantId: string): Promise<"BLOCKED" | "SKIPPED"> {
  const client = await getPool().connect();
  try {
    await client.query("begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true), set_config('app.role_id', '', true)", [tenantId]);
      const current = await readEmailRouting(client, tenantId, { forUpdate: true });
      const now = await dbNow(client);
      const plan = planEmailRoutingTransition(current, { action: "BLOCK" }, now, null, null);
      if (!plan.ok) {
        await client.query("rollback");
        return "SKIPPED";
      }
      await writeRouting(client, tenantId, true, plan.next, { reason: "Legacy email rollback window ended (Q14, 14 days)", updatedBy: null, rollback: false });
      await writePlatformAuditRow(client, {
        actor: { kind: "SYSTEM", job: SYSTEM_JOB },
        action: "COMMUNICATION_EMAIL_ROUTING_BLOCKED",
        target: { type: "TENANT_EMAIL_ROUTING", id: tenantId, tenantId },
        before: { state: current.state, legacyRollbackUntil: iso(current.legacyRollbackUntil), version: current.version },
        after: { state: plan.next.state, legacyRollbackUntil: iso(plan.next.legacyRollbackUntil), blockedAt: iso(plan.next.blockedAt), version: plan.next.version },
        channel: "JOB",
      });
      const tenantName = (await client.query<{ name: string | null }>(`select name from "Tenant" where id = $1`, [tenantId])).rows[0]?.name ?? null;
      await notifyBlocked(client, tenantId, tenantName, plan.next);
      assertCommitted(await client.query("commit"));
      return "BLOCKED";
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

/**
 * Daily: every workspace on SES whose legacy rollback window has ended moves to BLOCKED (one owner
 * transaction each: locked row, database clock, audit and notifications together). Idempotent; a
 * workspace rolled back meanwhile is skipped.
 */
export async function processEmailRoutingRollbackExpiry(options: { limit?: number } = {}): Promise<RollbackExpiryResult> {
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 100)));
  const due = (await getPool().query<{ tenantId: string }>(
    `select "tenantId" from "TenantEmailRouting" where state = 'SES' and "legacyRollbackUntil" <= now() order by "legacyRollbackUntil" asc, "tenantId" asc limit $1`,
    [limit])).rows;
  const result: RollbackExpiryResult = { examined: due.length, blocked: 0, skipped: 0, failed: 0 };
  for (const row of due) {
    try {
      if ((await blockOne(row.tenantId)) === "BLOCKED") result.blocked += 1;
      else result.skipped += 1;
    } catch (error) {
      result.failed += 1;
      logEvent("error", "comm_email_routing_block_failed", {
        tenantId: row.tenantId,
        errorClass: error instanceof Error ? error.name.slice(0, 64) : typeof error,
        ...(typeof (error as { code?: unknown })?.code === "string" ? { sqlState: String((error as { code: string }).code).slice(0, 16) } : {}),
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// P3 hook (P3 LEDGER P3-03)
// ---------------------------------------------------------------------------------------------
/**
 * The email engine a new email campaign of this workspace uses: COMM_V1 once its email is on SES
 * (state SES or BLOCKED), LEGACY otherwise. Read on the caller's transaction (tenant or owner path).
 */
export async function campaignEmailEngineForTenant(client: Queryable, tenantId: string): Promise<"LEGACY" | "COMM_V1"> {
  return campaignEmailEngineFor((await readEmailRouting(client, tenantId)).state);
}
