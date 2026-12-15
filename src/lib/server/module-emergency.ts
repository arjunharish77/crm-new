import { redactForLog } from "@/lib/log-redaction";
import { randomUUID } from "crypto";
import { query, queryAsSystem, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { moduleChangeBlockedReason, requiredModules } from "@/lib/module-dependencies";
import { applyLifecycle, dependentsToCascade, getEffectiveModuleStates, lockTenantModules, writeEntitlement } from "@/lib/server/module-entitlements";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { getPool } from "@/lib/db/pool";
import type { PoolClient } from "pg";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { writePlatformAuditRow } from "@/lib/server/platform-audit";

// Emergency module suspension (Module 21 VPS runbook). A platform operator suspends one module for
// one tenant or every tenant, from the command line (scripts/module-emergency.ts), when a module
// misbehaves and the admin UI cannot be relied on. It goes through the same per-tenant module
// lock, entitlement write, audit log and pause-live-work lifecycle as a normal platform-admin
// change; additionally each tenant's previous status is recorded so lifting puts back exactly
// what was there -- and only where nobody changed the module in between. Dependents are never
// suspended silently: the operator must pass includeDependents, and they are recorded and lifted
// with the module.

export type EmergencyActor = { id: string; email: string };

export type SuspendOutcome = "SUSPENDED" | "ALREADY_OFF" | "ALREADY_IN_EMERGENCY" | "BLOCKED_BY_DEPENDENTS" | "FAILED";
export type LiftOutcome = "RESTORED" | "CHANGED_SINCE" | "TRIAL_ENDED" | "REQUIREMENT_OFF";

export type TenantSuspendResult = { tenantId: string; tenantName: string; outcome: SuspendOutcome; modules: string[]; pausedItems: number; detail?: string };
export type TenantLiftResult = { tenantId: string; tenantName: string; modules: { moduleKey: string; outcome: LiftOutcome; detail?: string }[]; restoredItems: number; failed?: string };

type EmergencyRow = { id: string; moduleKey: string; reason: string; tenantNotice: string | null; startedBy: string; startedAt: string };

class DryRunRollback<T> extends Error {
  constructor(readonly result: T) {
    super("DRY_RUN_ROLLBACK");
  }
}

// Only this fixed CRM operation owns the global lifetime lock. Global records must be visible
// to the restricted tenant transactions, so an outer uncommitted SQL transaction cannot own it.
// A session lock serializes suspend/add/lift/close for the SAME root module across processes.
// Never return a potentially locked connection to the pool if acquisition/unlock is uncertain.
async function withEmergencyOperation<T>(actor: EmergencyActor, moduleKey: string, work: (owner: PoolClient, saved: EmergencyActor) => Promise<T>): Promise<T> {
  const key = `module-emergency:${moduleKey}`;
  const deadline = Date.now() + 30000;
  let retry = 25;
  for (;;) {
    const owner = await getPool().connect();
    let destroy = true;
    let locked = false;
    try {
      await requireSavedPlatformAdmin(actor, owner);
      locked = (await owner.query<{ locked: boolean }>("select pg_try_advisory_lock(hashtextextended($1, 0)) as locked", [key])).rows[0].locked;
      destroy = false;
      if (locked) {
        try {
          await requireSavedPlatformAdmin(actor, owner);
          const saved = (await owner.query<EmergencyActor>('select id, email from "User" where id = $1', [actor.id])).rows[0];
          return await work(owner, saved);
        } finally {
          destroy = true;
          const unlocked = (await owner.query<{ unlocked: boolean }>("select pg_advisory_unlock(hashtextextended($1, 0)) as unlocked", [key])).rows[0]?.unlocked;
          if (!unlocked) throw new Error("EMERGENCY_LOCK_LOST");
          destroy = false;
        }
      }
    } finally {
      owner.release(destroy);
    }
    // A waiting command must not occupy an owner pool slot needed by the active command.
    if (Date.now() >= deadline) throw new Error("EMERGENCY_BUSY");
    await new Promise(resolve => setTimeout(resolve, retry));
    retry = Math.min(retry * 2, 200);
  }
}

// The legacy branch reuses the held owner client, avoiding a second checkout/deadlock when
// different root modules are operated concurrently with a small owner pool. It still sets all
// target execution values locally; the restricted branch always uses the verified runtime pool.
async function targetTransaction<T>(owner: PoolClient, context: { id: string; tenantId: string; roleId: string | null }, work: (tx: TransactionClient) => Promise<T>) {
  if (process.env.ENFORCE_TENANT_RLS === "true") return withTransaction(context, work);
  await owner.query("begin");
  try {
    await owner.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.role_id', $3, true)", [context.tenantId, context.id, context.roleId ?? ""]);
    const result = await work(owner);
    assertCommitted(await owner.query("commit"));
    return result;
  } catch (error) {
    await owner.query("rollback");
    throw error;
  }
}

// A short transaction on the held operation connection (it owns the session advisory lock, so it
// cannot be swapped for another connection). Settings are cleared: these are global records.
async function ownerStep<T>(owner: PoolClient, work: () => Promise<T>): Promise<T> {
  await owner.query("begin");
  try {
    await owner.query("select set_config('app.tenant_id', '', true), set_config('app.user_id', '', true), set_config('app.role_id', '', true)");
    const result = await work();
    assertCommitted(await owner.query("commit"));
    return result;
  } catch (error) {
    await owner.query("rollback");
    throw error;
  }
}

// B21 design 6.3: per-tenant work runs in separate transactions, so the command's outcome counts
// are recorded afterwards. Not written for a dry run (nothing changed).
async function writeEmergencySummary(owner: PoolClient, actor: EmergencyActor, command: "suspend" | "lift", moduleKey: string, emergencyId: string, outcomes: string[]) {
  const counts: Record<string, number> = {};
  for (const outcome of outcomes) counts[outcome] = (counts[outcome] ?? 0) + 1;
  // Every per-tenant change already carries its own row; a failed summary is logged, not fatal.
  await ownerStep(owner, () => writePlatformAuditRow(owner, {
    actor: { kind: "PLATFORM_ADMIN", userId: actor.id }, action: "MODULE_EMERGENCY_COMMAND_COMPLETED",
    target: { type: "MODULE_EMERGENCY", id: emergencyId }, metadata: { command, moduleKey, tenants: outcomes.length, outcomes: counts },
    channel: "CLI",
  }, { authorityClient: owner })).catch((error: unknown) => {
    console.error(JSON.stringify({ level: "error", msg: "PLATFORM_AUDIT_WRITE_FAILED", action: "MODULE_EMERGENCY_COMMAND_COMPLETED", error: error instanceof Error ? redactForLog(error.message).slice(0, 200) : "unknown" }));
  });
}

/** Exact target scope; reuse the held owner connection for authority, never restricted tenant DML. */
async function inTenantTransaction<T>(owner: PoolClient, actor: EmergencyActor, tenantId: string, dryRun: boolean, fn: (tx: TransactionClient) => Promise<T>): Promise<T> {
  const saved = await requireSavedPlatformAdmin(actor, owner);
  const parent = getTenantContext();
  try {
    return await runWithTenantContext({ tenantId, userId: saved.id, roleId: saved.roleId, requestId: parent?.requestId ?? null }, () =>
      targetTransaction(owner, { id: saved.id, tenantId, roleId: saved.roleId }, async (tx) => {
        await lockTenantModules(tx, tenantId);
        await requireSavedPlatformAdmin(actor, owner);
        if (!(await tx.query('select id from "Tenant" where id = $1', [tenantId])).rows.length) throw new Error("TENANT_NOT_FOUND");
        const result = await fn(tx);
        // Catch revocation while waiting on a row/lifecycle write as well as the module lock.
        await requireSavedPlatformAdmin(actor, owner);
        if (dryRun) throw new DryRunRollback(result);
        return result;
      }));
  } catch (error) {
    if (error instanceof DryRunRollback) return error.result as T;
    throw error;
  }
}

/** The operator must be an active platform admin; every change is attributed to them. */
export async function resolvePlatformAdminActor(email: string): Promise<EmergencyActor> {
  // Pre-auth style lookup by email across all users (no tenant context).
  const row = await queryOneAsSystem<{ id: string; email: string }>(
    `select u.id, u.email from "User" u join "PlatformAdmin" p on p."userId" = u.id
     where lower(u.email) = lower($1) and p."isActive" = true and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' limit 1`,
    [email.trim()],
  );
  if (!row) throw new Error("ACTOR_NOT_PLATFORM_ADMIN");
  return row;
}

async function assertSwitchableModule(moduleKey: string, owner: PoolClient) {
  const row = await queryOneAsSystem<{ key: string; name: string; isCore: boolean }>(`select "key", name, "isCore" from "PlatformModule" where "key" = $1`, [moduleKey], owner);
  if (!row) throw new Error("MODULE_NOT_FOUND");
  if (row.isCore) throw new Error("CORE_MODULE_CANNOT_BE_DISABLED");
  return row;
}

async function selectTenants(tenantIds: string[] | "ALL", owner: PoolClient) {
  // Platform operator action across tenants by design.
  const rows = tenantIds === "ALL"
    ? await queryAsSystem<{ id: string; name: string }>(`select id, name from "Tenant" order by name, id`, [], owner)
    : await queryAsSystem<{ id: string; name: string }>(`select id, name from "Tenant" where id = any($1) order by name, id`, [tenantIds], owner);
  if (tenantIds !== "ALL") {
    const missing = tenantIds.filter((id) => !rows.some((row) => row.id === id));
    if (missing.length) throw new Error(`TENANT_NOT_FOUND:${missing.join(",")}`);
  }
  return rows;
}

const openEmergencySql = `select id, "moduleKey", reason, "tenantNotice", "startedBy", "startedAt" from "ModuleEmergency" where "moduleKey" = $1 and "liftedAt" is null limit 1`;

async function notify(tenantId: string | null, userIds: string[], title: string, message: string, data: Record<string, unknown>, client?: Queryable) {
  const { createUserNotification } = await import("@/lib/server/notifications");
  for (const userId of userIds) await createUserNotification({ tenantId, userId, title, message, data }, client).catch(() => undefined);
}

async function tenantAdminIds(tenantId: string, client: Queryable) {
  const rows = await query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId"
     where u."tenantId" = $1 and r."tenantId" = u."tenantId" and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'
       and ${TENANT_ADMIN_ROLE_SQL}`,
    [tenantId], client,
  );
  return rows.map((row) => row.id);
}

async function platformAdminIds(owner: PoolClient) {
  return (await queryAsSystem<{ userId: string }>(`select "userId" from "PlatformAdmin" where "isActive" = true`, [], owner)).map((row) => row.userId);
}

export async function suspendModuleEmergency(
  actor: EmergencyActor,
  input: { moduleKey: string; tenantIds: string[] | "ALL"; reason: string; tenantNotice?: string | null; includeDependents: boolean; dryRun: boolean },
) {
  const reason = input.reason.trim();
  if (reason.length < 5) throw new Error("REASON_REQUIRED");
  return withEmergencyOperation(actor, input.moduleKey, async (owner, savedActor) => {
    actor = savedActor;
    const moduleRow = await assertSwitchableModule(input.moduleKey, owner);
    const tenants = await selectTenants(input.tenantIds, owner);

    // One open emergency per module; a re-run (e.g. after creating tenants) adds to it.
    let emergency = await queryOneAsSystem<EmergencyRow>(openEmergencySql, [input.moduleKey], owner);
    const reused = !!emergency;
    if (!emergency && !input.dryRun) {
      // B21: the global record and its platform audit row commit together on the held connection.
      emergency = await ownerStep(owner, async () => {
        await queryAsSystem(
          `insert into "ModuleEmergency" (id, "moduleKey", reason, "tenantNotice", "startedBy") values ($1, $2, $3, $4, $5) on conflict do nothing`,
          [randomUUID(), input.moduleKey, reason, input.tenantNotice?.trim() || null, actor.id], owner,
        );
        const opened = await queryOneAsSystem<EmergencyRow>(openEmergencySql, [input.moduleKey], owner);
        if (!opened) throw new Error("EMERGENCY_NOT_OPEN");
        await writePlatformAuditRow(owner, {
          actor: { kind: "PLATFORM_ADMIN", userId: actor.id }, action: "MODULE_EMERGENCY_STARTED",
          target: { type: "MODULE_EMERGENCY", id: opened.id }, after: { moduleKey: input.moduleKey, tenantNotice: opened.tenantNotice },
          reason, metadata: { includeDependents: input.includeDependents, tenantSelection: input.tenantIds === "ALL" ? "ALL" : input.tenantIds.length },
          channel: "CLI",
        }, { authorityClient: owner });
        return opened;
      });
    }
    const emergencyId = emergency?.id ?? "dry-run";

    const results: TenantSuspendResult[] = [];
    for (const tenant of tenants) {
      try {
        results.push(await inTenantTransaction(owner, actor, tenant.id, input.dryRun, async (tx) => {
          const base = { tenantId: tenant.id, tenantName: tenant.name, modules: [] as string[], pausedItems: 0 };
          if (emergency) {
            const already = await tx.query(`select 1 from "ModuleEmergencyTenant" where "emergencyId" = $1 and "tenantId" = $2 and "moduleKey" = $3 and "restoredAt" is null`, [emergencyId, tenant.id, input.moduleKey]);
            if (already.rowCount) return { ...base, outcome: "ALREADY_IN_EMERGENCY" as const };
          }
          const { states, names } = await getEffectiveModuleStates(tenant.id, tx);
          if (!states[input.moduleKey]) return { ...base, outcome: "ALREADY_OFF" as const };
          const dependents = dependentsToCascade(input.moduleKey, states);
          if (dependents.length && !input.includeDependents) {
            return { ...base, outcome: "BLOCKED_BY_DEPENDENTS" as const, detail: `${dependents.map((key) => names[key] ?? key).join(", ")} ${dependents.length > 1 ? "depend" : "depends"} on it (use include-dependents)` };
          }
          let pausedItems = 0;
          for (const moduleKey of [input.moduleKey, ...dependents]) {
            const current = (await tx.query<{ status: string; trialEndsAt: string | null }>(
              `select status, "trialEndsAt" from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = $2 for update`,
              [tenant.id, moduleKey],
            )).rows[0];
            const previousStatus = current?.status === "TRIAL" ? "TRIAL" : "ENABLED";
            if (emergency) {
              await tx.query(
                `insert into "ModuleEmergencyTenant" ("emergencyId", "tenantId", "moduleKey", "previousStatus", "previousTrialEndsAt") values ($1, $2, $3, $4, $5)
                 on conflict ("emergencyId", "tenantId", "moduleKey") do update set "previousStatus" = excluded."previousStatus", "previousTrialEndsAt" = excluded."previousTrialEndsAt", "suspendedAt" = now(), "restoredAt" = null, "liftOutcome" = null`,
                [emergencyId, tenant.id, moduleKey, previousStatus, previousStatus === "TRIAL" ? current?.trialEndsAt ?? null : null],
              );
            }
            const why = moduleKey === input.moduleKey ? `Emergency suspension: ${reason}` : `Emergency suspension of ${names[input.moduleKey] ?? input.moduleKey} (depends on it): ${reason}`;
            await writeEntitlement(tx, tenant.id, moduleKey, "SUSPENDED", why, actor.id, "EMERGENCY_SUSPENDED", null);
            pausedItems += (await applyLifecycle(tx, tenant.id, moduleKey, states[moduleKey], false)).paused;
          }
          await writePlatformAuditRow(tx, {
            actor: { kind: "PLATFORM_ADMIN", userId: actor.id }, action: "MODULE_EMERGENCY_TENANT_SUSPENDED",
            target: { type: "TENANT_MODULE", id: input.moduleKey, tenantId: tenant.id },
            after: { moduleKey: input.moduleKey, modules: [input.moduleKey, ...dependents], pausedItems },
            reason, metadata: { emergencyId }, channel: "CLI",
          }, { authorityClient: owner });
          return { ...base, outcome: "SUSPENDED" as const, modules: [input.moduleKey, ...dependents], pausedItems };
        }));
      } catch (error) {
        results.push({ tenantId: tenant.id, tenantName: tenant.name, outcome: "FAILED", modules: [], pausedItems: 0, detail: error instanceof Error ? error.message : String(error) });
      }
    }

    if (!input.dryRun && emergency) {
      await requireSavedPlatformAdmin(actor, owner);
      // A freshly created emergency that suspended nothing (module already off everywhere) is not kept.
      if (!reused && !results.some((row) => row.outcome === "SUSPENDED")) {
        await queryAsSystem(`delete from "ModuleEmergency" e where e.id = $1 and not exists (select 1 from "ModuleEmergencyTenant" t where t."emergencyId" = e.id)`, [emergencyId], owner);
      }
      const notice = emergency.tenantNotice
        ?? `${moduleRow.name} has been temporarily suspended by your platform administrator. Your data is kept and scheduled work is paused; it will be restored when the suspension is lifted.`;
      for (const row of results.filter((result) => result.outcome === "SUSPENDED")) {
        await inTenantTransaction(owner, actor, row.tenantId, false, async tx => notify(row.tenantId, await tenantAdminIds(row.tenantId, tx), `${moduleRow.name} temporarily suspended`, notice, { event: "MODULE_EMERGENCY_SUSPENDED", moduleKey: input.moduleKey, modules: row.modules }, tx)).catch(() => undefined);
      }
      const suspended = results.filter((row) => row.outcome === "SUSPENDED").length;
      await writeEmergencySummary(owner, actor, "suspend", input.moduleKey, emergencyId, results.map((row) => row.outcome));
      if (suspended) {
        await notify(null, await platformAdminIds(owner), `Emergency: ${moduleRow.name} suspended for ${suspended} tenant${suspended === 1 ? "" : "s"}`, `${actor.email}: ${reason}`, { event: "MODULE_EMERGENCY_SUSPENDED", moduleKey: input.moduleKey, emergencyId }, owner);
      }
    }
    return { emergency: emergency ? { ...emergency, reused } : null, module: moduleRow, dryRun: input.dryRun, results };
  });
}

export async function liftModuleEmergency(actor: EmergencyActor, input: { moduleKey: string; tenantIds: string[] | "ALL"; reason: string; dryRun: boolean }) {
  const reason = input.reason.trim();
  if (reason.length < 5) throw new Error("REASON_REQUIRED");
  return withEmergencyOperation(actor, input.moduleKey, async (owner, savedActor) => {
    actor = savedActor;
    const moduleRow = await assertSwitchableModule(input.moduleKey, owner);
    const emergency = await queryOneAsSystem<EmergencyRow>(openEmergencySql, [input.moduleKey], owner);
    if (!emergency) throw new Error("NO_OPEN_EMERGENCY");
    const pending = await queryAsSystem<{ tenantId: string; tenantName: string }>(
      `select distinct t."tenantId", tn.name as "tenantName" from "ModuleEmergencyTenant" t join "Tenant" tn on tn.id = t."tenantId"
       where t."emergencyId" = $1 and t."restoredAt" is null ${input.tenantIds === "ALL" ? "" : `and t."tenantId" = any($2)`}
       order by tn.name, t."tenantId"`,
      input.tenantIds === "ALL" ? [emergency.id] : [emergency.id, input.tenantIds], owner,
    );

    const results: TenantLiftResult[] = [];
    for (const tenant of pending) {
      try {
        results.push(await inTenantTransaction(owner, actor, tenant.tenantId, input.dryRun, async (tx) => {
          let remaining = (await tx.query<{ moduleKey: string; previousStatus: "ENABLED" | "TRIAL"; previousTrialEndsAt: string | null }>(
            `select "moduleKey", "previousStatus", "previousTrialEndsAt" from "ModuleEmergencyTenant" where "emergencyId" = $1 and "tenantId" = $2 and "restoredAt" is null for update`,
            [emergency.id, tenant.tenantId],
          )).rows;
          const modules: TenantLiftResult["modules"] = [];
          let restoredItems = 0;
          const resolve = async (moduleKey: string, outcome: LiftOutcome, detail?: string) => {
            modules.push({ moduleKey, outcome, ...(detail ? { detail } : {}) });
            await tx.query(`update "ModuleEmergencyTenant" set "restoredAt" = now(), "liftOutcome" = $4 where "emergencyId" = $1 and "tenantId" = $2 and "moduleKey" = $3`, [emergency.id, tenant.tenantId, moduleKey, outcome]);
          };
          // Requirements before dependents: restore whatever has its requirements on, repeat.
          while (remaining.length) {
            const { states, names, flagOn } = await getEffectiveModuleStates(tenant.tenantId, tx);
            const ready = remaining.find((row) => requiredModules(row.moduleKey).every((required) => states[required] || !remaining.some((other) => other.moduleKey === required)));
            const row = ready ?? remaining[0];
            remaining = remaining.filter((candidate) => candidate !== row);
            const current = (await tx.query<{ status: string; lastAction: string | null; latestActions: number }>(
              `select e.status, (select a.action from "TenantModuleAuditLog" a where a."tenantId" = e."tenantId" and a."moduleKey" = e."moduleKey" order by a."performedAt" desc limit 1) as "lastAction",
                   (select count(*)::int from "TenantModuleAuditLog" a where a."tenantId" = e."tenantId" and a."moduleKey" = e."moduleKey"
                     and a."performedAt" = (select max(m."performedAt") from "TenantModuleAuditLog" m where m."tenantId"=e."tenantId" and m."moduleKey"=e."moduleKey")) as "latestActions"
               from "TenantModuleEntitlement" e where e."tenantId" = $1 and e."moduleKey" = $2 for update`,
              [tenant.tenantId, row.moduleKey],
            )).rows[0];
            if (current?.status !== "SUSPENDED" || current.lastAction !== "EMERGENCY_SUSPENDED" || current.latestActions !== 1) {
              await resolve(row.moduleKey, "CHANGED_SINCE", `now ${current?.status ?? "ENABLED"}; left as it is`);
              continue;
            }
            if (row.previousStatus === "TRIAL" && (!row.previousTrialEndsAt || new Date(row.previousTrialEndsAt).getTime() <= Date.now())) {
              await resolve(row.moduleKey, "TRIAL_ENDED", "its trial ended during the suspension; left suspended");
              continue;
            }
            const blocked = moduleChangeBlockedReason(states, row.moduleKey, true, (key) => names[key] ?? key);
            if (blocked) {
              await resolve(row.moduleKey, "REQUIREMENT_OFF", blocked);
              continue;
            }
            await writeEntitlement(tx, tenant.tenantId, row.moduleKey, row.previousStatus, `Emergency lifted: ${reason}`, actor.id, "EMERGENCY_LIFTED", row.previousStatus === "TRIAL" ? row.previousTrialEndsAt : null);
            restoredItems += (await applyLifecycle(tx, tenant.tenantId, row.moduleKey, states[row.moduleKey], flagOn(row.moduleKey))).restored;
            await resolve(row.moduleKey, "RESTORED");
          }
          if (modules.length) {
            await writePlatformAuditRow(tx, {
              actor: { kind: "PLATFORM_ADMIN", userId: actor.id }, action: "MODULE_EMERGENCY_TENANT_RESTORED",
              target: { type: "TENANT_MODULE", id: input.moduleKey, tenantId: tenant.tenantId },
              after: { moduleKey: input.moduleKey, modules: modules.map((item) => `${item.moduleKey}:${item.outcome}`), restoredItems },
              reason, metadata: { emergencyId: emergency.id }, channel: "CLI",
            }, { authorityClient: owner });
          }
          return { tenantId: tenant.tenantId, tenantName: tenant.tenantName, modules, restoredItems };
        }));
      } catch (error) {
        results.push({ tenantId: tenant.tenantId, tenantName: tenant.tenantName, modules: [], restoredItems: 0, failed: error instanceof Error ? error.message : String(error) });
      }
    }

    let closed = false;
    if (!input.dryRun) {
      await requireSavedPlatformAdmin(actor, owner);
      // B21: closing the global record and its platform audit row commit together; the summary
      // (outcome counts) follows standalone on the same held connection.
      closed = await ownerStep(owner, async () => {
        const closedRow = await queryOneAsSystem<{ id: string }>(
          `update "ModuleEmergency" e set "liftedAt" = now(), "liftedBy" = $2, "liftReason" = $3
           where e.id = $1 and e."liftedAt" is null and not exists (select 1 from "ModuleEmergencyTenant" t where t."emergencyId" = e.id and t."restoredAt" is null)
           returning id`,
          [emergency.id, actor.id, reason], owner,
        );
        if (closedRow) {
          await writePlatformAuditRow(owner, {
            actor: { kind: "PLATFORM_ADMIN", userId: actor.id }, action: "MODULE_EMERGENCY_LIFTED",
            target: { type: "MODULE_EMERGENCY", id: emergency.id }, after: { moduleKey: input.moduleKey, closed: true }, reason, channel: "CLI",
          }, { authorityClient: owner });
        }
        return !!closedRow;
      });
      await writeEmergencySummary(owner, actor, "lift", input.moduleKey, emergency.id, results.map((row) => row.failed ? "FAILED" : row.modules.map((item) => item.outcome).join("+") || "NOTHING"));
      for (const row of results.filter((result) => result.modules.some((item) => item.outcome === "RESTORED"))) {
        await inTenantTransaction(owner, actor, row.tenantId, false, async tx => notify(row.tenantId, await tenantAdminIds(row.tenantId, tx), `${moduleRow.name} is available again`, `The temporary suspension of ${moduleRow.name} has been lifted. Scheduled work that was paused has resumed.`, { event: "MODULE_EMERGENCY_LIFTED", moduleKey: input.moduleKey }, tx)).catch(() => undefined);
      }
    }
    return { emergency, module: moduleRow, dryRun: input.dryRun, closed, results };
  });
}

/** Open emergencies (or recent ones), with how many tenant modules each still holds suspended. */
export async function listModuleEmergencies(includeLifted = false) {
  return queryAsSystem<EmergencyRow & { liftedAt: string | null; startedByEmail: string | null; suspendedCount: number; resolvedCount: number }>(
    `select e.id, e."moduleKey", e.reason, e."tenantNotice", e."startedBy", e."startedAt", e."liftedAt", u.email as "startedByEmail",
            count(t.*) filter (where t."restoredAt" is null)::int as "suspendedCount",
            count(t.*) filter (where t."restoredAt" is not null)::int as "resolvedCount"
     from "ModuleEmergency" e left join "User" u on u.id = e."startedBy" left join "ModuleEmergencyTenant" t on t."emergencyId" = e.id
     ${includeLifted ? "" : `where e."liftedAt" is null`}
     group by e.id, u.email order by e."startedAt" desc limit 50`,
    [],
  );
}
