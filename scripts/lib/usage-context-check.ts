// Generated P0 harness only. No active provider, production data or normal-dev mutation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { withTransaction } from "../../src/lib/db/transaction";
import { getTenantTimeZone } from "../../src/lib/server/date-format";
import { evaluateSeatUsageThresholds, reserveMonthlyMessage } from "../../src/lib/server/usage-limits";
type Subject = { id: string; tenantId: string };
export async function checkUsageContext({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  await target.query(`grant select,insert,update,delete on "TenantUsageLimit","TenantUsageAlert","TenantUsageCounter","TenantConfig" to "${runtimeRole}"`);
  await target.query(`grant select on "Role","User" to "${runtimeRole}"`);
  await target.query(`grant select,insert on "Notification" to "${runtimeRole}"`);
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const role = (await target.query('select "roleId" from "User" where id=$1', [a.id])).rows[0].roleId;
  const permissions = (await target.query('select permissions from "Role" where id=$1', [role])).rows[0].permissions;
  const flag = process.env.ENFORCE_TENANT_RLS;
  try {
    process.env.ENFORCE_TENANT_RLS = "true";
    await target.query('update "Role" set permissions=$2 where id=$1', [role, { modules: { admin: "full" } }]);
    await target.query('insert into "TenantUsageLimit" ("tenantId","maxActiveUsers") values ($1,1)', [a.tenantId]);
    await assert.rejects(empty(() => evaluateSeatUsageThresholds(a.tenantId)), /TENANT_CONTEXT_REQUIRED/);
    await assert.rejects(empty(() => evaluateSeatUsageThresholds(b.tenantId, a)), /FORBIDDEN/);
    await empty(async () => {
      await evaluateSeatUsageThresholds(a.tenantId, a);
      assert.equal(getTenantContext()?.tenantId, null, "Temporary usage scope must restore its parent");
    });
    assert.equal(Number((await target.query('select count(*) as n from "TenantUsageAlert" where "tenantId"=$1', [a.tenantId])).rows[0].n), 2);
    assert.equal(Number((await target.query('select count(*) as n from "Notification" where "tenantId"=$1 and data->>\'metric\'=\'ACTIVE_USERS\'', [a.tenantId])).rows[0].n), 2);
    await target.query('delete from "TenantUsageLimit" where "tenantId"=$1', [a.tenantId]);

    // Hold BOTH runtime connections. Each transaction inserts its own uncommitted timezone,
    // then reserves an unlimited message. No threshold delivery is certified in this fixture.
    let ready = 0;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const results = await empty(() => Promise.allSettled([a, b].map((subject, index) => withTransaction(subject, async tx => {
      if (++ready === 2) release();
      await held;
      const timezone = index ? "America/Los_Angeles" : "Pacific/Kiritimati";
      await tx.query('insert into "TenantConfig" (id,"tenantId","featureFlags") values ($1,$2,$3)', [randomUUID(), subject.tenantId, { generalSettings: { timezone } }]);
      assert.equal(await getTenantTimeZone(subject.tenantId, tx), timezone, "Timezone must see this transaction's own configuration");
      assert.equal(await reserveMonthlyMessage(subject.tenantId, "INDIVIDUAL", tx), true);
      throw new Error("injected usage rollback");
    }))));
    assert.ok(results.every(result => result.status === "rejected" && (result.reason as Error).message === "injected usage rollback"), "Both reservations must finish on the held two-connection pool before injected rollback");
    assert.equal(Number((await target.query('select count(*) as n from "TenantUsageCounter" where "tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]])).rows[0].n), 0);
    assert.equal(Number((await target.query('select count(*) as n from "TenantConfig" where "tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]])).rows[0].n), 0);
    await assert.rejects(empty(() => withTransaction(a, tx => reserveMonthlyMessage(b.tenantId, "INDIVIDUAL", tx))),
      (error: unknown) => (error as { code?: string }).code === "42501");
    process.env.ENFORCE_TENANT_RLS = "false";
    await empty(() => evaluateSeatUsageThresholds(a.tenantId));
    console.log("PASS: B04-B headless usage actor scope/fail-closed input, foreign denial, parent restoration, uncommitted timezone visibility, same-client unlimited reservation and two-connection rollback. Finite-threshold alert atomicity is checked separately by A03.");
  } finally {
    process.env.ENFORCE_TENANT_RLS = flag;
    await target.query('delete from "TenantUsageAlert" where "tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]]);
    await target.query('delete from "TenantUsageLimit" where "tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]]);
    await target.query('delete from "Notification" where "tenantId"=$1 and data->>\'metric\'=\'ACTIVE_USERS\'', [a.tenantId]);
    await target.query('update "Role" set permissions=$2 where id=$1', [role, permissions]);
  }
}
