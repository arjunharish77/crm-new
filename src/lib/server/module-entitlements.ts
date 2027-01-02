import { randomUUID } from "crypto";
import type { QueryResultRow } from "pg";
import { query, queryOne, queryAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { dependencyViolations, dependentModules, moduleChangeBlockedReason, type ModuleStates } from "@/lib/module-dependencies";
import { MODULE_FEATURE_KEYS, type TenantFeatureKey } from "@/lib/tenant-provisioning";
import { platformModuleAvailability } from "@/lib/server/platform-modules";
import { hasInlineTrialExpiry, isEntitlementStatusOn, moduleStatusWhenNoRow } from "@/lib/module-availability";
import { pauseModuleWork, restoreModuleWork } from "@/lib/server/module-lifecycle";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { moduleRowOfRequest } from "@/lib/server/request-modules";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isPlatformAdmin?: boolean;
};

export type ModuleStatus = "ENABLED" | "DISABLED" | "SUSPENDED" | "TRIAL";

const MODULE_COLUMNS = `id, "tenantId", "moduleKey", status, reason, "effectiveAt", "updatedBy", "createdAt", "updatedAt", "trialEndsAt"`;

export async function getModuleCatalog(client?: Queryable) {
  return query<any>(`select "key", name, description, category, "isCore" from "PlatformModule" order by category, name`, [], client);
}

export async function getTenantModuleEntitlements(tenantId: string, client?: Queryable) {
  const reads = [
    () => getModuleCatalog(client),
    () => query<any>(`select ${MODULE_COLUMNS} from "TenantModuleEntitlement" where "tenantId" = $1`, [tenantId], client),
    () => query<{ moduleKey: string; count: number }>(`select "moduleKey", count(*)::int as count from "ModulePausedItem" where "tenantId" = $1 and "restoredAt" is null group by "moduleKey"`, [tenantId], client),
  ] as const;
  const [catalog, entitlements, paused] = client
    ? [await reads[0](), await reads[1](), await reads[2]()] : await Promise.all(reads.map(read => read()));
  const pausedByKey = new Map(paused.map((row) => [row.moduleKey, row.count]));
  const entitlementByKey = new Map(entitlements.map((row) => [row.moduleKey, row]));
  // A module with no explicit row defaults to ENABLED -- matches the same "missing ->
  // enabled" convention already established by TenantFeature's DEFAULT_TENANT_FEATURE_FLAGS,
  // so introducing a new module never silently locks out existing tenants. Exception (P2 WP-A,
  // audit F13): the Communications keys default to DISABLED (module-availability.ts).
  return catalog.map((catalogEntry) => ({
    ...catalogEntry,
    availability: platformModuleAvailability(catalogEntry.key),
    status: (entitlementByKey.get(catalogEntry.key)?.status as ModuleStatus) ?? moduleStatusWhenNoRow(catalogEntry.key),
    reason: entitlementByKey.get(catalogEntry.key)?.reason ?? null,
    trialEndsAt: entitlementByKey.get(catalogEntry.key)?.trialEndsAt ?? null,
    // Live items this module paused when it was switched off; restored when it is switched on.
    pausedCount: pausedByKey.get(catalogEntry.key) ?? 0,
    updatedAt: entitlementByKey.get(catalogEntry.key)?.updatedAt ?? null,
  }));
}

// `client`: read on the caller's transaction (e.g. a public form submission, which has no request
// tenant context for RLS and must not take a second pooled connection while it holds one).
export async function isModuleEnabledForTenant(tenantId: string | null | undefined, moduleKey: string, client?: Queryable): Promise<boolean> {
  if (!tenantId) return false;
  if (platformModuleAvailability(moduleKey) !== "AVAILABLE") return false;
  // Only keys with inline trial expiry need the end date; other keys keep the original statement.
  const row = await queryOne<{ status: ModuleStatus; trialEndsAt?: string | Date | null }>(
    hasInlineTrialExpiry(moduleKey)
      ? `select status, "trialEndsAt" from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = $2 limit 1`
      : `select status from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = $2 limit 1`,
    [tenantId, moduleKey],
    client,
  );
  // No explicit row (or no status) -> ENABLED, except the Communications keys (DISABLED); their
  // TRIAL also ends inline at trialEndsAt (P2 WP-A, module-availability.ts).
  return isEntitlementStatusOn(moduleKey, row?.status, row?.trialEndsAt);
}

/**
 * assertModuleEnabled for a request user (platform admins bypass, matching the rest of the app). The person of a request
 * brings the modules that were read with them, so it costs no statement (BE-104); for anyone else the database is asked.
 */
export async function assertTenantModule(user: { tenantId?: string | null; isPlatformAdmin?: boolean }, moduleKey: string) {
  const known = user.isPlatformAdmin ? undefined : moduleRowOfRequest(user, moduleKey);
  if (known !== undefined) {
    if (platformModuleAvailability(moduleKey) !== "AVAILABLE" || !isEntitlementStatusOn(moduleKey, known?.status, known?.trialEndsAt)) throw new Error(`MODULE_DISABLED:${moduleKey}`);
    return;
  }
  return assertModuleEnabled(user.tenantId, moduleKey, { isPlatformAdmin: user.isPlatformAdmin });
}

export async function assertModuleEnabled(
  tenantId: string | null | undefined,
  moduleKey: string,
  opts: { isPlatformAdmin?: boolean } = {}
) {
  // Unbuilt and platform-off modules refuse everyone, platform admins included.
  if (platformModuleAvailability(moduleKey) !== "AVAILABLE") throw new Error(`MODULE_DISABLED:${moduleKey}`);
  if (opts.isPlatformAdmin) return;
  if (!tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  if (!(await isModuleEnabledForTenant(tenantId, moduleKey))) throw new Error(`MODULE_DISABLED:${moduleKey}`);
}

const ENABLED_STATUSES = new Set<string>(["ENABLED", "TRIAL"]);

async function rows<T extends QueryResultRow>(tx: TransactionClient | undefined, sql: string, params: unknown[]): Promise<T[]> {
  return tx ? ((await tx.query(sql, params)).rows as T[]) : query<T>(sql, params);
}

/**
 * Effective on/off state of every catalog module for a tenant: its entitlement (no row = enabled)
 * AND, for the six modules that also have a legacy feature flag, that flag (no TenantFeature row
 * = the documented defaults, all of which are on for these six). This is the same rule the
 * runtime gates apply (entitlements.ts / effectiveTenantFeatures), so dependency checks agree
 * with what users actually experience.
 */
export async function getEffectiveModuleStates(tenantId: string, tx?: TransactionClient) {
  const reads = [
    () => rows<{ key: string; name: string }>(tx, `select "key", name from "PlatformModule"`, []),
    () => rows<{ moduleKey: string; status: string; trialEndsAt: string | Date | null }>(tx, `select "moduleKey", status, "trialEndsAt" from "TenantModuleEntitlement" where "tenantId" = $1`, [tenantId]),
  ] as const;
  // One pg client runs one query at a time (concurrent calls on a client are deprecated in pg), so
  // inside a transaction read sequentially; outside one, the pool can serve them in parallel.
  const [catalog, entitlements] = tx
    ? [await reads[0](), await reads[1]()]
    : await Promise.all([reads[0](), reads[1]()]);
  const statusByKey = new Map(entitlements.map((row) => [row.moduleKey, row.status]));
  const trialEndByKey = new Map(entitlements.map((row) => [row.moduleKey, row.trialEndsAt]));
  const on = (key: string) => platformModuleAvailability(key) === "AVAILABLE" && isEntitlementStatusOn(key, statusByKey.get(key), trialEndByKey.get(key));
  const states: ModuleStates = {};
  const names: Record<string, string> = {};
  // The module entitlement alone decides (decision 15, migration 0126): the six feature flags
  // that overlapped a module are no longer read.
  for (const entry of catalog) {
    names[entry.key] = entry.name;
    states[entry.key] = on(entry.key);
  }
  return {
    states,
    names,
    entitled: on,
    // Kept for callers written when a feature flag could also switch a module off; always on now.
    flagOn: (_key: string) => true,
  };
}

export class ModuleDependencyError extends Error {
  constructor(readonly explanation: string) {
    super(`MODULE_DEPENDENCY: ${explanation}`);
  }
}

// Serializes every entitlement/overlapping-flag change for one tenant, so two platform admins
// changing dependent modules at the same moment cannot both pass the dependency check.
export async function lockTenantModules(tx: TransactionClient, tenantId: string) {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`tenant-modules:${tenantId}`]);
}

/** Checked CRM module operation; callback uses the target's ordinary tenant transaction. */
export async function withPlatformModuleTransaction<T>(
  actor: { id: string }, tenantId: string, work: (tx: TransactionClient) => Promise<T>,
): Promise<T> {
  if (!tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const saved = await requireSavedPlatformAdmin(actor);
  const context = { id: saved.id, tenantId, roleId: saved.roleId };
  const parent = getTenantContext();
  return runWithTenantContext({ tenantId, userId: saved.id, roleId: saved.roleId, requestId: parent?.requestId ?? null }, () =>
    withTransaction(context, async tx => {
      await lockTenantModules(tx, tenantId);
      // A queued operation must not proceed on authority revoked while it waited.
      // Legacy owner transactions already have permission for this fixed read; reuse their
      // client, otherwise two simultaneous changes could exhaust the owner pool here.
      await requireSavedPlatformAdmin(actor, process.env.ENFORCE_TENANT_RLS === "true" ? undefined : tx);
      const tenant = await tx.query('select id from "Tenant" where id = $1', [tenantId]);
      if (!tenant.rows.length) throw new Error("TENANT_NOT_FOUND");
      return work(tx);
    }),
  );
}

// Platform-admin only -- a tenant admin cannot self-enable/disable a module (matches the
// checklist's "tenant users cannot self-enable paid/restricted modules" requirement).
export async function setTenantModuleStatus(
  platformAdminUser: TenantUser,
  tenantId: string,
  moduleKey: string,
  status: ModuleStatus,
  reason?: string | null,
  options: { trialEndsAt?: string | null } = {},
) {
  return withPlatformModuleTransaction(platformAdminUser, tenantId, async tx => {
    const before = (await tx.query<{ status: string; trialEndsAt: string | null }>(
      'select status, "trialEndsAt" from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = $2', [tenantId, moduleKey],
    )).rows[0] ?? null;
    const result = await applyTenantModuleStatus(tx, platformAdminUser.id, tenantId, moduleKey, status, reason, options);
    // B21: the platform audit row joins the module transaction (TenantModuleAuditLog stays).
    const { writePlatformAuditRow } = await import("@/lib/server/platform-audit");
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: platformAdminUser.id }, action: "TENANT_MODULE_CHANGED",
      target: { type: "TENANT_MODULE", id: moduleKey, tenantId },
      before: before ? { moduleKey, status: before.status, trialEndsAt: before.trialEndsAt } : { moduleKey },
      after: { moduleKey, status: result.status, trialEndsAt: result.trialEndsAt, paused: result.paused, restored: result.restored },
      reason: reason ?? null, channel: "HTTP",
    });
    return result;
  });
}

/** Internal same-client primitive, like writeEntitlement; caller holds the checked module transaction. */
export async function applyTenantModuleStatus(
  tx: TransactionClient, actorId: string, tenantId: string, moduleKey: string, status: ModuleStatus,
  reason?: string | null, options: { trialEndsAt?: string | null } = {},
) {
  if (!["ENABLED", "DISABLED", "SUSPENDED", "TRIAL"].includes(status)) throw new Error("INVALID_MODULE_STATUS");
  // A trial must end: TRIAL requires a future end date; any other status clears it.
  let trialEndsAt: string | null = null;
  if (status === "TRIAL") {
    const end = options.trialEndsAt ? new Date(options.trialEndsAt) : null;
    if (!end || Number.isNaN(end.getTime()) || end.getTime() <= Date.now()) throw new Error("TRIAL_END_DATE_REQUIRED");
    trialEndsAt = end.toISOString();
  }
  const catalogEntry = (await tx.query<{ key: string; isCore: boolean }>(`select "key", "isCore" from "PlatformModule" where "key" = $1 limit 1`, [moduleKey])).rows[0];
  if (!catalogEntry) throw new Error("MODULE_NOT_FOUND");
  if (platformModuleAvailability(moduleKey) === "NOT_BUILT" && ENABLED_STATUSES.has(status)) throw new Error("MODULE_NOT_AVAILABLE");
  if (catalogEntry.isCore && status !== "ENABLED") throw new Error("CORE_MODULE_CANNOT_BE_DISABLED");

  const { states, names, flagOn } = await getEffectiveModuleStates(tenantId, tx);
  const blocked = moduleChangeBlockedReason(states, moduleKey, ENABLED_STATUSES.has(status), (key) => names[key] ?? key);
  if (blocked) throw new ModuleDependencyError(blocked);

  const auditAction = status === "ENABLED" ? "ENABLED" : status === "DISABLED" ? "DISABLED" : status === "SUSPENDED" ? "SUSPENDED" : "TRIAL_STARTED";
  await writeEntitlement(tx, tenantId, moduleKey, status, reason ?? null, actorId, auditAction, trialEndsAt);
  const lifecycle = await applyLifecycle(tx, tenantId, moduleKey, states[moduleKey], ENABLED_STATUSES.has(status) && flagOn(moduleKey));
  return { moduleKey, status, trialEndsAt, ...lifecycle };
}

/** Also used by module-emergency.ts; callers must hold lockTenantModules. */
export async function writeEntitlement(
  tx: TransactionClient,
  tenantId: string,
  moduleKey: string,
  status: ModuleStatus,
  reason: string | null,
  actorId: string | null,
  auditAction: string,
  trialEndsAt: string | null,
) {
  const now = new Date().toISOString();
  // One atomic upsert against the ("tenantId", "moduleKey") unique constraint (a select-then-
  // insert would race); callers also hold the tenant module lock. Changing the trial end date
  // re-arms the 7-day warning.
  await tx.query(
    `insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, reason, "effectiveAt", "updatedBy", "createdAt", "updatedAt", "trialEndsAt", "trialWarningSentAt")
     values ($1, $2, $3, $4, $5, $6, $7, $6, $6, $8, null)
     on conflict ("tenantId", "moduleKey") do update
       set status = excluded.status, reason = excluded.reason, "updatedBy" = excluded."updatedBy", "updatedAt" = excluded."updatedAt",
           "trialEndsAt" = excluded."trialEndsAt",
           "trialWarningSentAt" = case when "TenantModuleEntitlement"."trialEndsAt" is not distinct from excluded."trialEndsAt" then "TenantModuleEntitlement"."trialWarningSentAt" end`,
    [randomUUID(), tenantId, moduleKey, status, reason, now, actorId, trialEndsAt],
  );
  await tx.query(
    `insert into "TenantModuleAuditLog" (id, "tenantId", "moduleKey", action, reason, "performedBy", "performedAt") values ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), tenantId, moduleKey, auditAction, reason, actorId, now],
  );
}

// Effective on -> off pauses the module's live work; off -> on restores what it paused.
export async function applyLifecycle(tx: TransactionClient, tenantId: string, moduleKey: string, wasOn: boolean | undefined, isOn: boolean) {
  if (wasOn !== false && !isOn) return { paused: await pauseModuleWork(tx, tenantId, moduleKey), restored: 0 };
  if (wasOn === false && isOn) return { paused: 0, restored: (await restoreModuleWork(tx, tenantId, moduleKey)).restored };
  return { paused: 0, restored: 0 };
}

/** Dependency problems already present for a tenant (e.g. configured before these rules existed). */
export async function getTenantModuleDependencyWarnings(tenantId: string) {
  const { states, names } = await getEffectiveModuleStates(tenantId);
  return dependencyViolations(states, (key) => names[key] ?? key);
}

export async function listTenantModuleAuditLog(tenantId: string) {
  return query<any>(
    `select id, "moduleKey", action, reason, "performedBy", "performedAt" from "TenantModuleAuditLog"
     where "tenantId" = $1 order by "performedAt" desc limit 200`,
    [tenantId],
  );
}

// ---------------------------------------------------------------------------------------------
// Trials (decision confirmed 2026-09-29): a 7-day warning to platform admins and the tenant's
// admins, then at the end date the module is SUSPENDED with its data kept and live work paused.
// Any enabled module that depends on it is suspended with it and audited as such, because it
// cannot work without its requirement (the manual "never cascade" rule cannot apply to an
// unattended expiry).

const TRIAL_WARNING_DAYS = 7;
const possessive = (name: string) => (name.endsWith("s") ? `${name}'` : `${name}'s`);

async function recipientsForTenant(tx: TransactionClient, tenantId: string) {
  const tenantAdmins = (await tx.query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId"
     where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'
       and ${TENANT_ADMIN_ROLE_SQL}`,
    [tenantId],
  )).rows.map((row) => row.id);
  return { tenantAdmins };
}

async function notifyAll(userIds: { tenantAdmins: string[] }, tenantId: string, title: string, message: string,
  data: { moduleKey: string; dependents: string[]; event: "MODULE_TRIAL_ENDING" | "MODULE_TRIAL_EXPIRED"; trialEndsAt?: string }, tx: TransactionClient) {
  const { createUserNotification } = await import("@/lib/server/notifications");
  const { enqueuePlatformAlert } = await import("@/lib/server/platform-alert-outbox");
  for (const userId of userIds.tenantAdmins) await createUserNotification({ tenantId, userId, title, message, data }, tx);
  await enqueuePlatformAlert(tenantId, { kind: "MODULE_TRIAL", title, message, data,
    source: { moduleKey: data.moduleKey, event: data.event, occurrenceId: randomUUID() } }, tx);
}

/** Worker job: send due trial warnings, then expire trials past their end date. */
export async function processModuleTrials(now = new Date()) {
  const warnBefore = new Date(now.getTime() + TRIAL_WARNING_DAYS * 24 * 60 * 60 * 1000).toISOString();
  // Fixed CRM worker discovery only: saved IDs select the tenant for execution below. No
  // content, arbitrary tenant input or cross-tenant write uses the owner connection. An
  // ordinary scoped query would hide all due rows in a headless restricted worker (B05).
  const due = await queryAsSystem<{ id: string; tenantId: string; moduleKey: string }>(
    `select e.id, e."tenantId", e."moduleKey" from "TenantModuleEntitlement" e
     join "PlatformModule" m on m.key = e."moduleKey" and m."isCore" = false
     where e.status = 'TRIAL' and e."trialEndsAt" is not null
       and (e."trialEndsAt" <= $1 or (e."trialEndsAt" <= $2 and e."trialWarningSentAt" is null))
     order by e."trialEndsAt", e.id limit 200`,
    [now.toISOString(), warnBefore],
  );
  let warned = 0;
  let expired = 0;
  for (const row of due) {
    // The saved discovery row, not request body, selects this job's tenant. Discovery has
    // released its owner connection; all effects use this explicit tenant transaction.
    const outcome = await withTransaction({ id: "", tenantId: row.tenantId }, async (tx) => {
      await lockTenantModules(tx, row.tenantId);
      // Re-read under the lock: an admin may have converted or extended the trial meanwhile.
      const current = (await tx.query<{ status: string; trialEndsAt: string | null; trialWarningSentAt: string | null }>(
        `select e.status, e."trialEndsAt", e."trialWarningSentAt" from "TenantModuleEntitlement" e
         join "PlatformModule" m on m.key = e."moduleKey" and m."isCore" = false
         where e."tenantId" = $1 and e."moduleKey" = $2 and e.id = $3 for update of e`,
        [row.tenantId, row.moduleKey, row.id],
      )).rows[0];
      if (!current || current.status !== "TRIAL" || !current.trialEndsAt) return null;
      // A selected trial may have been extended beyond the warning window while this tick
      // waited for the lock. Do not publish an obsolete warning from the discovery snapshot.
      const endTime = new Date(current.trialEndsAt).getTime();
      if (endTime > now.getTime() && (current.trialWarningSentAt || endTime > new Date(warnBefore).getTime())) return null;
      const { states, names } = await getEffectiveModuleStates(row.tenantId, tx);
      const name = (key: string) => names[key] ?? key;
      const dependents = dependentsToCascade(row.moduleKey, states);
      const recipients = await recipientsForTenant(tx, row.tenantId);

      if (new Date(current.trialEndsAt).getTime() <= now.getTime()) {
        await writeEntitlement(tx, row.tenantId, row.moduleKey, "SUSPENDED", "Trial expired", null, "TRIAL_EXPIRED", null);
        await applyLifecycle(tx, row.tenantId, row.moduleKey, states[row.moduleKey], false);
        for (const dependent of dependents) {
          const reason = `Suspended because ${possessive(name(row.moduleKey))} trial expired`;
          await writeEntitlement(tx, row.tenantId, dependent, "SUSPENDED", reason, null, "DEPENDENCY_SUSPENDED", null);
          await applyLifecycle(tx, row.tenantId, dependent, states[dependent], false);
        }
        const also = dependents.length ? ` ${dependents.map(name).join(" and ")} ${dependents.length > 1 ? "were" : "was"} suspended with it because ${dependents.length > 1 ? "they depend" : "it depends"} on it.` : "";
        await notifyAll(recipients, row.tenantId, `${name(row.moduleKey)} trial ended`, `The ${name(row.moduleKey)} trial has ended and the module is suspended. Data is kept and scheduled work is paused until it is enabled.${also}`, { moduleKey: row.moduleKey, dependents, event: "MODULE_TRIAL_EXPIRED" }, tx);
        return "expired";
      }
      if (!current.trialWarningSentAt) {
        const endsOn = new Date(current.trialEndsAt).toISOString().slice(0, 10);
        const also = dependents.length ? ` ${dependents.map(name).join(" and ")} will be suspended with it because ${dependents.length > 1 ? "they depend" : "it depends"} on it.` : "";
        await notifyAll(recipients, row.tenantId, `${name(row.moduleKey)} trial ends ${endsOn}`, `The ${name(row.moduleKey)} trial ends on ${endsOn}. After that the module is suspended (data kept, scheduled work paused) unless a platform admin enables it.${also}`, { moduleKey: row.moduleKey, dependents, trialEndsAt: new Date(current.trialEndsAt).toISOString(), event: "MODULE_TRIAL_ENDING" }, tx);
        await tx.query(`update "TenantModuleEntitlement" set "trialWarningSentAt" = now() where "tenantId" = $1 and "moduleKey" = $2`, [row.tenantId, row.moduleKey]);
        return "warned";
      }
      return null;
    });
    if (outcome === "expired") expired++;
    if (outcome === "warned") warned++;
  }
  return { warned, expired };
}

// Enabled modules that (directly or transitively) require `moduleKey`.
export function dependentsToCascade(moduleKey: string, states: ModuleStates) {
  const result: string[] = [];
  const queue = [moduleKey];
  while (queue.length) {
    const current = queue.shift()!;
    for (const dependent of dependentModules(current)) {
      if (states[dependent] === true && !result.includes(dependent)) {
        result.push(dependent);
        queue.push(dependent);
      }
    }
  }
  return result;
}
