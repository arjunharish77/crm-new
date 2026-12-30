import { query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { isSignInCode } from "@/lib/communication-preferences/eligibility";
import { getTenantTimeZone, zonedWallClockParts } from "@/lib/server/date-format";
import { withUserManagementContext, type UserManagementActor } from "@/lib/server/user-management-context";
import { randomUUID } from "node:crypto";
import { enqueuePlatformAlert } from "@/lib/server/platform-alert-outbox";
import { createUserNotification } from "@/lib/server/notifications";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// Per-tenant usage limits (Module 21; decisions confirmed 2026-09-29). A NULL limit is unlimited.
// Tenant and platform admins are notified at 80% and 100%; at 100% only NEW usage is refused --
// existing users, files and data keep working, and transactional messages are never counted.

export type UsageMetric = "ACTIVE_USERS" | "PARTNER_LOGINS" | "STORAGE" | "MONTHLY_MESSAGES";

export type TenantUsageLimits = {
  maxActiveUsers: number | null;
  maxPartnerLogins: number | null;
  maxStorageMb: number | null;
  maxMonthlyMessages: number | null;
};

const METRIC_LABEL: Record<UsageMetric, string> = {
  ACTIVE_USERS: "active users",
  PARTNER_LOGINS: "partner logins",
  STORAGE: "file storage",
  MONTHLY_MESSAGES: "messages this month",
};

// Outbox sourceTypes that are NOT counted toward the monthly message limit: internal test sends,
// staff report deliveries and automatic case acknowledgements. Everything else (campaigns,
// automations and journeys, one-to-one user/AI/case replies, surveys) counts. Transactional mail
// such as password resets does not go through this outbox at all.
const UNCOUNTED_MESSAGE_SOURCES = new Set(["MARKETING_CAMPAIGN_TEST", "REPORT_SCHEDULE", "CASE_AUTO_ACK"]);

export class UsageLimitError extends Error {
  constructor(readonly metric: UsageMetric, readonly limit: number, readonly explanation: string) {
    super(`USAGE_LIMIT_REACHED:${metric}`);
  }
}

export async function getTenantUsageLimits(tenantId: string, client?: Queryable): Promise<TenantUsageLimits> {
  const row = await queryOne<TenantUsageLimits>(
    `select "maxActiveUsers", "maxPartnerLogins", "maxStorageMb", "maxMonthlyMessages" from "TenantUsageLimit" where "tenantId" = $1`,
    [tenantId],
    client,
  );
  return row ?? { maxActiveUsers: null, maxPartnerLogins: null, maxStorageMb: null, maxMonthlyMessages: null };
}

export async function setTenantUsageLimits(actor: { id: string; tenantId?: string | null; isPlatformAdmin?: boolean; roleId?: string | null }, tenantId: string, input: Partial<TenantUsageLimits>) {
  const clean = (value: unknown, min: number) => {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    if (!Number.isInteger(number) || number < min || number > 10_000_000) throw new Error("USAGE_LIMIT_INVALID");
    return number;
  };
  const next = {
    maxActiveUsers: clean(input.maxActiveUsers, 1),
    maxPartnerLogins: clean(input.maxPartnerLogins, 0),
    maxStorageMb: clean(input.maxStorageMb, 1),
    maxMonthlyMessages: clean(input.maxMonthlyMessages, 0),
  };
  const resolved = actor.tenantId !== undefined ? actor as UserManagementActor : undefined;
  return withUserManagementContext(tenantId, resolved, context => withTransaction(context, async client => {
    const before = actor.isPlatformAdmin ? await getTenantUsageLimits(tenantId, client) : null;
    await query(
      `insert into "TenantUsageLimit" ("tenantId", "maxActiveUsers", "maxPartnerLogins", "maxStorageMb", "maxMonthlyMessages", "updatedBy", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, now())
       on conflict ("tenantId") do update set "maxActiveUsers" = excluded."maxActiveUsers", "maxPartnerLogins" = excluded."maxPartnerLogins",
         "maxStorageMb" = excluded."maxStorageMb", "maxMonthlyMessages" = excluded."maxMonthlyMessages", "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
      [tenantId, next.maxActiveUsers, next.maxPartnerLogins, next.maxStorageMb, next.maxMonthlyMessages, actor.id], client,
    );
    // B21: a platform admin's change carries its platform audit row in this same transaction
    // (restricted execution: the INSERT policy allows only this workspace's platform-admin rows).
    if (actor.isPlatformAdmin) {
      const { writePlatformAuditRow } = await import("@/lib/server/platform-audit");
      await writePlatformAuditRow(client, {
        actor: { kind: "PLATFORM_ADMIN", userId: actor.id }, action: "TENANT_USAGE_LIMITS_CHANGED",
        target: { type: "TENANT", id: tenantId, tenantId }, before, after: next, channel: "HTTP",
      });
    }
    // A lowered/raised limit may cross a threshold; re-arm warnings for seats/storage accordingly.
    const usage = await getTenantUsage(tenantId, client);
    for (const metric of ["ACTIVE_USERS", "PARTNER_LOGINS", "STORAGE"] as const) {
      await evaluateThresholds(tenantId, metric, usage.used[metric], usageLimitFor(usage.limits, metric), "current", client);
    }
    return usage;
  }));
}

function usageLimitFor(limits: TenantUsageLimits, metric: UsageMetric) {
  if (metric === "ACTIVE_USERS") return limits.maxActiveUsers;
  if (metric === "PARTNER_LOGINS") return limits.maxPartnerLogins;
  if (metric === "STORAGE") return limits.maxStorageMb === null ? null : limits.maxStorageMb * 1024 * 1024;
  return limits.maxMonthlyMessages;
}

async function monthPeriod(tenantId: string, client?: Queryable) {
  const { year, month } = zonedWallClockParts(new Date(), await getTenantTimeZone(tenantId, client));
  return `${year}-${String(month).padStart(2, "0")}`;
}

async function countSeats(tenantId: string, client?: Queryable) {
  const row = await queryOne<{ internal: number; partner: number }>(
    `select count(*) filter (where coalesce((r.permissions ->> 'isPartnerRole')::boolean, false) = false)::int as internal,
            count(*) filter (where coalesce((r.permissions ->> 'isPartnerRole')::boolean, false) = true)::int as partner
     from "User" u left join "Role" r on r.id = u."roleId"
     where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'`,
    [tenantId],
    client,
  );
  return { internal: row?.internal ?? 0, partner: row?.partner ?? 0 };
}

async function storageBytes(tenantId: string, client?: Queryable) {
  const row = await queryOne<{ bytes: string | null }>(`select coalesce(sum("byteSize"), 0)::text as bytes from "FileObject" where "tenantId" = $1`, [tenantId], client);
  return Number(row?.bytes ?? 0);
}

/** Current usage and limits for the platform-admin tenant page and the tenant's own Modules page. */
export async function getTenantUsage(tenantId: string, client?: Queryable) {
  const [limits, seats, bytes, period] = client
    ? [await getTenantUsageLimits(tenantId, client), await countSeats(tenantId, client), await storageBytes(tenantId, client), await monthPeriod(tenantId, client)]
    : await Promise.all([getTenantUsageLimits(tenantId), countSeats(tenantId), storageBytes(tenantId), monthPeriod(tenantId)]);
  const counter = await queryOne<{ count: number }>(`select count from "TenantUsageCounter" where "tenantId" = $1 and metric = 'MONTHLY_MESSAGES' and period = $2`, [tenantId, period], client);
  return {
    limits,
    period,
    used: { ACTIVE_USERS: seats.internal, PARTNER_LOGINS: seats.partner, STORAGE: bytes, MONTHLY_MESSAGES: counter?.count ?? 0 } as Record<UsageMetric, number>,
  };
}

// ------------------------------------------------------------------------------ enforcement

export async function lockTenantSeats(tx: TransactionClient, tenantId: string) {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`tenant-seats:${tenantId}`]);
}

async function isPartnerRole(roleId: string | null | undefined, client?: Queryable) {
  if (!roleId) return false;
  const row = await queryOne<{ partner: boolean }>(`select coalesce((permissions ->> 'isPartnerRole')::boolean, false) as partner from "Role" where id = $1`, [roleId], client);
  return !!row?.partner;
}

/**
 * Refuses a new ACTIVE seat (a created user, a reactivation, or a role change that moves a user
 * between internal and partner) when it would exceed the limit. Call inside a transaction that
 * holds lockTenantSeats(), before the write, with the user's resulting role and status.
 */
export async function assertSeatAvailable(tx: TransactionClient, tenantId: string, change: { roleId: string | null | undefined; becomesActive: boolean; previous?: { roleId: string | null; active: boolean } }) {
  if (!change.becomesActive) return;
  const [limits, partner] = await Promise.all([getTenantUsageLimits(tenantId, tx), isPartnerRole(change.roleId, tx)]);
  const limit = partner ? limits.maxPartnerLogins : limits.maxActiveUsers;
  if (limit === null) return;
  // Unchanged seat (already active with the same kind of role): nothing new is consumed.
  if (change.previous?.active && (await isPartnerRole(change.previous.roleId, tx)) === partner) return;
  const seats = await countSeats(tenantId, tx);
  const used = partner ? seats.partner : seats.internal;
  const metric: UsageMetric = partner ? "PARTNER_LOGINS" : "ACTIVE_USERS";
  if (used + 1 > limit) {
    throw new UsageLimitError(metric, limit, `This workspace has reached its limit of ${limit} ${METRIC_LABEL[metric]}. Deactivate one, or ask your platform administrator to raise the limit.`);
  }
}

// User management calls this only AFTER its transaction releases the seat lock/connection
// (or after a seat-limit rejection rolls back). Nested warning queries inside the seat
// transaction can exhaust a small pool under concurrent requests and advertise rolled-back
// changes. Observe committed usage and keep the existing dedupe/rearm/notification mechanism.
export async function evaluateSeatUsageThresholds(tenantId: string, actor?: UserManagementActor) {
  // Existing callers already have a verified tenant scope after their seat transaction commits.
  // A headless caller may pass its resolved real actor; input tenant alone is not authority.
  // Reuse the existing context boundary and retain RLS-off CLI compatibility.
  return withUserManagementContext(tenantId, actor, context => withTransaction(context, async client => {
    const limits = await getTenantUsageLimits(tenantId, client);
    const seats = await countSeats(tenantId, client);
    await evaluateThresholds(tenantId, "ACTIVE_USERS", seats.internal, limits.maxActiveUsers, "current", client);
    await evaluateThresholds(tenantId, "PARTNER_LOGINS", seats.partner, limits.maxPartnerLogins, "current", client);
  }));
}

/**
 * Refuses a new upload that would take stored files past the limit. A job with no signed-in person
 * (the WhatsApp file download) passes the workspace transaction it already has in `within`.
 */
export async function assertStorageAvailable(tenantId: string, addBytes: number, within?: Queryable) {
  const refusal = await inUsageTransaction(tenantId, within, async client => {
    const { maxStorageMb } = await getTenantUsageLimits(tenantId, client);
    if (maxStorageMb === null) return null;
    const limitBytes = maxStorageMb * 1024 * 1024;
    const used = await storageBytes(tenantId, client);
    if (used + Math.max(0, addBytes) > limitBytes) {
      await evaluateThresholds(tenantId, "STORAGE", used, limitBytes, "current", client);
      return new UsageLimitError("STORAGE", maxStorageMb, `This workspace has used its ${maxStorageMb} MB of file storage. Remove files, or ask your platform administrator to raise the limit.`);
    }
    // Preserve existing projected-upload threshold behavior; this transaction is the alert
    // unit, not an atomic reservation of the separately written file/storage bytes.
    await evaluateThresholds(tenantId, "STORAGE", used + addBytes, limitBytes, "current", client);
    return null;
  });
  if (refusal) throw refusal;
}

/**
 * The same check where nobody is signed in (a portal's visitor, a one-time upload link): in the workspace's own
 * transaction. A refusal is thrown after it, so that the notice about the limit stays.
 */
export async function assertStorageForWorkspace(tenantId: string, addBytes: number) {
  const refusal = await withTransaction({ id: "", tenantId }, (tx) => assertStorageAvailable(tenantId, addBytes, tx).then(() => null, (error) => {
    if (error instanceof UsageLimitError) return error;
    throw error;
  }));
  if (refusal) throw refusal;
}

/**
 * Reserves one message against this month's limit. Returns false (do not send) when the limit is
 * reached. Atomic: the increment only happens while the counter is below the limit. Uncounted
 * sources always return true. A sign-in code always goes out: it counts, and may take the count past the limit. Pass the caller's transaction client so a rolled-back send does
 * not consume the allowance.
 */
export async function reserveMonthlyMessage(tenantId: string, sourceType: string | null | undefined, client?: Queryable) {
  if (sourceType && UNCOUNTED_MESSAGE_SOURCES.has(sourceType)) return true;
  return inUsageTransaction(tenantId, client, async tx => {
    // Read sequentially on a supplied pg client. Its uncommitted timezone configuration and
    // tenant context must be used, without checking out a second connection from a held pool.
    const { maxMonthlyMessages: limit } = await getTenantUsageLimits(tenantId, tx);
    const period = await monthPeriod(tenantId, tx);
    const row = limit === null || isSignInCode(sourceType)
      ? await queryOne<{ count: number }>(
          `insert into "TenantUsageCounter" ("tenantId", metric, period, count) values ($1, 'MONTHLY_MESSAGES', $2, 1)
           on conflict ("tenantId", metric, period) do update set count = "TenantUsageCounter".count + 1 returning count`,
          [tenantId, period],
          tx,
        )
      : await queryOne<{ count: number }>(
          `insert into "TenantUsageCounter" ("tenantId", metric, period, count) select $1, 'MONTHLY_MESSAGES', $2, 1 where $3::int > 0
           on conflict ("tenantId", metric, period) do update set count = "TenantUsageCounter".count + 1 where "TenantUsageCounter".count < $3::int
           returning count`,
          [tenantId, period, limit],
          tx,
        );
    if (limit !== null) await evaluateThresholds(tenantId, "MONTHLY_MESSAGES", row ? row.count : limit, limit, period, tx);
    return !!row;
  });
}

// A supplied client stays in its caller transaction. Standalone usage operations establish
// verified tenant execution and commit their counter/marker/tenant notice/platform intent once.
async function inUsageTransaction<T>(tenantId: string, client: Queryable | undefined, work: (tx: Queryable) => Promise<T>) {
  if (client) return work(client);
  return withUserManagementContext(tenantId, undefined, context => withTransaction(context, work));
}

// ---------------------------------------------------------------------------- notifications

/** Sends each 80% / 100% notice once per period; re-arms seat/storage notices below the level. */
async function evaluateThresholds(tenantId: string, metric: UsageMetric, used: number, limit: number | null, period: string, client: Queryable) {
  if (limit === null || limit <= 0) return;
  for (const level of [80, 100] as const) {
    const reached = used >= Math.ceil((limit * level) / 100);
    if (!reached) {
      if (period === "current") await query(`delete from "TenantUsageAlert" where "tenantId" = $1 and metric = $2 and period = $3 and level = $4`, [tenantId, metric, period, level], client);
      continue;
    }
    const inserted = await queryOne<{ level: number }>(
      `insert into "TenantUsageAlert" ("tenantId", metric, period, level) values ($1, $2, $3, $4) on conflict do nothing returning level`,
      [tenantId, metric, period, level], client,
    );
    if (!inserted) continue;
    const shown = metric === "STORAGE" ? `${Math.round(limit / 1024 / 1024)} MB` : String(limit);
    const title = level === 100 ? `Limit reached: ${METRIC_LABEL[metric]}` : `80% of ${METRIC_LABEL[metric]} limit used`;
    const message = level === 100
      ? `This workspace has reached its limit (${shown} ${METRIC_LABEL[metric]}). New ${metric === "MONTHLY_MESSAGES" ? "messages are not sent (sign-in codes of portals still are)" : metric === "STORAGE" ? "uploads are refused" : "activations are refused"} until the limit is raised${metric === "MONTHLY_MESSAGES" ? " or the month resets" : ""}. Existing data keeps working.`
      : `This workspace has used 80% of its limit of ${shown} ${METRIC_LABEL[metric]}.`;
    await notifyAdmins(tenantId, title, message, { event: level === 100 ? "USAGE_LIMIT_REACHED" : "USAGE_LIMIT_WARNING", metric, level, limit }, { metric, period, level, occurrenceId: randomUUID() }, client);
  }
}

async function notifyAdmins(
  tenantId: string, title: string, message: string,
  data: { event: "USAGE_LIMIT_WARNING" | "USAGE_LIMIT_REACHED"; metric: UsageMetric; level: 80 | 100; limit: number },
  source: { metric: UsageMetric; period: string; level: 80 | 100; occurrenceId: string }, client: Queryable,
) {
  const tenantAdmins = await query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId"
     where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'
       and ${TENANT_ADMIN_ROLE_SQL}`, [tenantId], client,
  );
  for (const { id } of tenantAdmins) await createUserNotification({ tenantId, userId: id, title, message, data }, client);
  await enqueuePlatformAlert(tenantId, { kind: "USAGE_LIMIT", title, message, source, data }, client);
}
