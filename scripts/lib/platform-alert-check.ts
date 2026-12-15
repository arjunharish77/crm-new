// A03 acceptance in the generated P0 database only. No live provider or normal tenant data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { withTransaction } from "../../src/lib/db/transaction";
import { enqueuePlatformAlert, processPlatformAlerts, PLATFORM_ALERT_DISCOVERY_SQL } from "../../src/lib/server/platform-alert-outbox";
import { PLATFORM_ALERT_EVENT, type PlatformAlertPayload } from "../../src/lib/server/platform-alert-contract";
import { reserveMonthlyMessage, evaluateSeatUsageThresholds } from "../../src/lib/server/usage-limits";
import { queueCommunicationForTenant } from "../../src/lib/server/communications";
import { processModuleTrials } from "../../src/lib/server/module-entitlements";

type Subject = { id: string; tenantId: string };
export async function checkPlatformAlerts({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  await target.query(`grant select,insert,update,delete on "DomainEventOutbox","TenantUsageLimit","TenantUsageAlert","TenantUsageCounter","TenantConfig","Notification","CommunicationOutbox","TenantModuleEntitlement","TenantModuleAuditLog","ModulePausedItem" to "${runtimeRole}"`);
  await target.query(`grant select on "User","Role","PlatformModule","CommunicationSuppression" to "${runtimeRole}"`);
  // Final gate 2026-12-15: since P2 (0179 emergency stop) the legacy queue path also reads these.
  await target.query(`grant select on "CommunicationEmergencyStop","CommunicationReputationSettings","CommunicationSendingState","TenantEmailRouting","CommunicationSuppressionEntry","Lead","CommunicationConsentState","CommunicationRecipient" to "${runtimeRole}"`);
  await target.query(`revoke all on "PlatformAdmin" from "${runtimeRole}"`);
  const roleA = (await target.query('select "roleId" from "User" where id=$1', [a.id])).rows[0].roleId;
  const oldPermissions = (await target.query('select permissions from "Role" where id=$1', [roleA])).rows[0].permissions;
  const platformId = randomUUID(), platformRole = randomUUID(), membership = randomUUID(), tenantMembership = randomUUID();
  const flag = process.env.ENFORCE_TENANT_RLS;
  const opaque = randomUUID().replaceAll("-", "");
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const scoped = <T>(subject: Subject, work: () => Promise<T>) => runWithTenantContext({ tenantId: subject.tenantId, userId: subject.id, roleId: null }, work);
  const one = async <T = any>(sql: string, values: unknown[] = []) => (await target.query(sql, values)).rows[0] as T;
  const count = async (table: string, where: string, values: unknown[] = []) => Number((await one(`select count(*) as n from "${table}" where ${where}`, values)).n);
  const payload = (id = randomUUID()): PlatformAlertPayload => ({ kind: "USAGE_LIMIT", title: "Generated A03 warning", message: "Generated fixture only.", source: { metric: "MONTHLY_MESSAGES", period: "2026-12", level: 80, occurrenceId: id }, data: { event: "USAGE_LIMIT_WARNING", metric: "MONTHLY_MESSAGES", level: 80, limit: 1 } });
  const seed = async (subject = a, patch: Record<string, unknown> = {}, rowPatch: { status?: string; version?: number; attempts?: number; stale?: boolean; eventType?: string } = {}) => {
    const id = randomUUID();
    await target.query(`insert into "DomainEventOutbox" (id,"tenantId","eventType","eventVersion",payload,status,"retryCount","updatedAt") values ($1,$2,$3,$4,$5,$6,$7,now()-($8::int*interval '1 minute'))`,
      [id, subject.tenantId, rowPatch.eventType ?? PLATFORM_ALERT_EVENT, rowPatch.version ?? 1, { ...payload(id), ...patch }, rowPatch.status ?? "PENDING", rowPatch.attempts ?? 0, rowPatch.stale ? 10 : 0]);
    return id;
  };
  const clear = async () => {
    await target.query('delete from "DomainEventOutbox" where "tenantId"=any($1::text[]) and "eventType"=$2', [[a.tenantId, b.tenantId], PLATFORM_ALERT_EVENT]);
    await target.query('delete from "Notification" where "userId"=$1 or ("tenantId"=any($2::text[]) and data->>\'metric\' in (\'MONTHLY_MESSAGES\',\'ACTIVE_USERS\'))', [platformId, [a.tenantId, b.tenantId]]);
    await target.query('delete from "TenantUsageAlert" where "tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]]);
    await target.query('delete from "TenantUsageCounter" where "tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]]);
  };
  const dropFaults = async () => {
    await target.query('drop trigger if exists comm_p0_fail_notice on "Notification"; drop trigger if exists comm_p0_fail_ack on "DomainEventOutbox"; drop trigger if exists comm_p0_fail_intent on "CommunicationOutbox"; drop function if exists comm_p0_fail_notice(); drop function if exists comm_p0_fail_ack(); drop function if exists comm_p0_fail_intent()');
  };
  try {
    process.env.ENFORCE_TENANT_RLS = "true";
    await clear();
    await target.query('update "Role" set permissions=$2 where id=$1', [roleA, { modules: { admin: "full" } }]);
    await target.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,null,\'A03 platform fixture\',\'{}\',now())', [platformRole]);
    await target.query('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,null,$2,\'A03 platform fixture\',\'not-a-password\',$3,now())', [platformId, `${platformId}@test.invalid`, platformRole]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{}\',now()),($3,$4,\'{}\',now())', [membership, platformId, tenantMembership, a.id]);
    for (const subject of [a, b]) await target.query('insert into "TenantUsageLimit" ("tenantId","maxMonthlyMessages","maxActiveUsers") values ($1,1,1)', [subject.tenantId]);

    let ready = 0; let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const rolled = await empty(() => Promise.allSettled([a, b].map(subject => withTransaction(subject, async tx => {
      if (++ready === 2) release(); await held;
      assert.equal(await reserveMonthlyMessage(subject.tenantId, "INDIVIDUAL", tx), true);
      throw new Error("injected A03 rollback");
    }))));
    assert.ok(rolled.every(result => result.status === "rejected" && (result.reason as Error).message === "injected A03 rollback"));
    for (const table of ["TenantUsageCounter", "TenantUsageAlert", "Notification", "DomainEventOutbox"]) assert.equal(await count(table, '"tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]]), 0, `${table} must roll back on both held runtime connections`);
    await assert.rejects(empty(() => withTransaction(a, tx => enqueuePlatformAlert(b.tenantId, payload(), tx))), /FORBIDDEN/);

    // No supplied client: the ordinary queue API now owns intent + quota + alert atomicity.
    await target.query(`create function comm_p0_fail_intent() returns trigger language plpgsql as $$ begin raise exception 'private fixture insert failure'; end $$;
      create trigger comm_p0_fail_intent before insert on "CommunicationOutbox" for each row execute function comm_p0_fail_intent()`);
    await assert.rejects(empty(() => queueCommunicationForTenant(a, { channel: "EMAIL", recipient: "fixture@test.invalid", body: "Fixture only", sourceType: "INDIVIDUAL" })), /private fixture insert failure/);
    assert.equal(await count("DomainEventOutbox", '"tenantId"=$1', [a.tenantId]), 0);
    assert.equal(await count("TenantUsageCounter", '"tenantId"=$1', [a.tenantId]), 0);
    await dropFaults();
    await empty(() => queueCommunicationForTenant(a, { channel: "EMAIL", recipient: "fixture@test.invalid", body: "Fixture only", sourceType: "INDIVIDUAL" }));
    assert.equal(await count("DomainEventOutbox", '"tenantId"=$1 and status=\'PENDING\'', [a.tenantId]), 2);
    assert.equal(await count("Notification", '"tenantId"=$1 and data->>\'metric\'=\'MONTHLY_MESSAGES\'', [a.tenantId]), 2);
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 0, "No platform notice before post-commit worker delivery");
    await Promise.all([processPlatformAlerts(), processPlatformAlerts()]);
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 2, "Competing workers deliver each event once");
    assert.equal(await count("Notification", '"userId"=$1 and "tenantId" is null', [a.id]), 0, "Tenant-owned platform accounts cannot receive null-tenant rows");
    await processPlatformAlerts();
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 2);
    await target.query('delete from "Notification" where "userId"=$1', [platformId]);
    await processPlatformAlerts();
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 0, "Routine retries never resurrect a deleted processed notification");

    // Warning rearm creates fresh occurrences; it does not permanently dedupe a threshold.
    await clear();
    await empty(() => evaluateSeatUsageThresholds(a.tenantId, a));
    const firstEvents = await count("DomainEventOutbox", '"tenantId"=$1', [a.tenantId]);
    await empty(() => evaluateSeatUsageThresholds(a.tenantId, a));
    assert.equal(await count("DomainEventOutbox", '"tenantId"=$1', [a.tenantId]), firstEvents);
    await target.query('update "TenantUsageLimit" set "maxActiveUsers"=100 where "tenantId"=$1', [a.tenantId]);
    await empty(() => evaluateSeatUsageThresholds(a.tenantId, a));
    await target.query('update "TenantUsageLimit" set "maxActiveUsers"=1 where "tenantId"=$1', [a.tenantId]);
    await empty(() => evaluateSeatUsageThresholds(a.tenantId, a));
    assert.equal(await count("DomainEventOutbox", '"tenantId"=$1', [a.tenantId]), firstEvents * 2);

    // Insert+ack atomicity: a real SQL error at ack must roll back notices, then retry once.
    await clear();
    const failedAck = await seed();
    await target.query(`create function comm_p0_fail_ack() returns trigger language plpgsql as $$ begin
      if new.id='${failedAck}' and new.status='PROCESSED' then raise exception 'private acknowledgement failure'; end if; return new; end $$;
      create trigger comm_p0_fail_ack before update on "DomainEventOutbox" for each row execute function comm_p0_fail_ack()`);
    assert.equal((await processPlatformAlerts()).retried, 1);
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 0);
    assert.equal((await one('select error from "DomainEventOutbox" where id=$1', [failedAck])).error, "PLATFORM_ALERT_DELIVERY_FAILED");
    await dropFaults();
    await target.query('update "DomainEventOutbox" set "nextRetryAt"=now()-interval \'1 second\' where id=$1', [failedAck]);
    assert.equal((await processPlatformAlerts()).processed, 1);
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 1);

    await clear();
    const zeroAck = await seed();
    await target.query(`create function comm_p0_fail_ack() returns trigger language plpgsql as $$ begin
      if new.id='${zeroAck}' and new.status='PROCESSED' then return null; end if; return new; end $$;
      create trigger comm_p0_fail_ack before update on "DomainEventOutbox" for each row execute function comm_p0_fail_ack()`);
    assert.equal((await processPlatformAlerts()).retried, 1);
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 0, "A zero-row acknowledgement rolls back the notice too");
    await dropFaults();
    await clear();
    const finalFailure = await seed(a, {}, { attempts: 4 });
    await target.query(`create function comm_p0_fail_notice() returns trigger language plpgsql as $$ begin
      if new."userId"='${platformId}' then raise exception 'private notification failure'; end if; return new; end $$;
      create trigger comm_p0_fail_notice before insert on "Notification" for each row execute function comm_p0_fail_notice()`);
    assert.equal((await processPlatformAlerts()).failed, 1);
    assert.equal((await one('select "retryCount" from "DomainEventOutbox" where id=$1', [finalFailure])).retryCount, 5);
    assert.equal((await one('select error from "DomainEventOutbox" where id=$1', [finalFailure])).error, "PLATFORM_ALERT_DELIVERY_FAILED");
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 0);
    await dropFaults();

    await clear();
    const stale = await seed(a, {}, { status: "PROCESSING", attempts: 1, stale: true });
    assert.equal((await processPlatformAlerts()).processed, 1);
    assert.equal((await one('select "retryCount" from "DomainEventOutbox" where id=$1', [stale])).retryCount, 2);
    await clear();
    const exhausted = await seed(a, {}, { status: "PROCESSING", attempts: 5, stale: true });
    assert.equal((await processPlatformAlerts()).failed, 1);
    assert.equal((await one('select status from "DomainEventOutbox" where id=$1', [exhausted])).status, "FAILED");
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 0);

    await clear();
    const malformed = await seed(a, { tenantId: b.tenantId });
    const oversize = await seed(a, { message: "x".repeat(40_000) });
    const mismatch = await seed(a, { source: payload().source });
    const version = await seed(a, {}, { version: 2 });
    const unrelated = await seed(a, {}, { eventType: "comm_p0_unrelated" });
    const invalid = await processPlatformAlerts();
    assert.equal(invalid.failed, 3);
    for (const id of [malformed, oversize, mismatch]) assert.equal((await one('select error from "DomainEventOutbox" where id=$1', [id])).error, "INVALID_PLATFORM_ALERT");
    for (const id of [version, unrelated]) assert.equal((await one('select status from "DomainEventOutbox" where id=$1', [id])).status, "PENDING");

    await clear();
    await target.query('update "User" set preferences=\'{"notifications":{"mutedCategories":["TASKS","SECURITY"]}}\' where id=$1', [platformId]);
    await seed(a, { category: "TASKS" }); await processPlatformAlerts();
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 0);
    await seed(a, { category: "SECURITY" }); await processPlatformAlerts();
    assert.equal(await count("Notification", '"userId"=$1', [platformId]), 1);
    for (const change of ['update "PlatformAdmin" set "isActive"=false where "userId"=$1', 'update "User" set status=\'INACTIVE\' where id=$1', 'update "User" set "deletedAt"=now() where id=$1']) {
      await clear(); await target.query(change, [platformId]);
      const id = await seed(); await processPlatformAlerts();
      assert.equal(await count("Notification", '"userId"=$1', [platformId]), 0);
      assert.equal((await one('select error from "DomainEventOutbox" where id=$1', [id])).error, "NO_ELIGIBLE_PLATFORM_RECIPIENTS");
      await target.query('update "PlatformAdmin" set "isActive"=true where "userId"=$1', [platformId]);
      await target.query('update "User" set status=\'ACTIVE\',"deletedAt"=null where id=$1', [platformId]);
    }

    // Freshly due tenant B is served ahead of another old backlog from recently attempted A.
    await clear();
    for (let i = 0; i < 4; i++) await seed(a);
    const bEvent = await seed(b);
    const history = await seed(a, {}, { status: "PROCESSED", attempts: 1 });
    assert.equal((await processPlatformAlerts(1)).processed, 1);
    assert.equal((await one('select status from "DomainEventOutbox" where id=$1', [bEvent])).status, "PROCESSED");
    assert.equal((await one('select status from "DomainEventOutbox" where id=$1', [history])).status, "PROCESSED");

    // Measure index usefulness with 20k unrelated rows in this disposable DB only.
    await clear();
    await target.query(`insert into "DomainEventOutbox" (id,"tenantId","eventType",payload,status)
      select md5($1||i::text),$2,'comm_p0_plan','{}','PROCESSED' from generate_series(1,20000) i`, [opaque, b.tenantId]);
    for (let i = 0; i < 8; i++) await seed(i % 2 ? a : b);
    await target.query('analyze "DomainEventOutbox"');
    await target.query('drop index "DomainEventOutbox_platform_alert_due_idx"; drop index "DomainEventOutbox_platform_alert_fairness_idx"');
    const before = await one(`explain (analyze,buffers,format json) ${PLATFORM_ALERT_DISCOVERY_SQL}`, [25]);
    await target.query(readFileSync(new URL("../../migrations/0166_platform_alert_outbox_indexes.sql", import.meta.url), "utf8"));
    await target.query('analyze "DomainEventOutbox"');
    const after = await one(`explain (analyze,buffers,format json) ${PLATFORM_ALERT_DISCOVERY_SQL}`, [25]);
    assert.ok(JSON.stringify(after).includes("DomainEventOutbox_platform_alert_due_idx"));
    console.log(JSON.stringify({ check: "platform-alert-query-plan", unrelatedRows: 20000, partialDueIndexUsed: true,
      beforeMs: before["QUERY PLAN"][0]["Execution Time"], afterMs: after["QUERY PLAN"][0]["Execution Time"] }));
    await target.query('delete from "DomainEventOutbox" where "eventType"=\'comm_p0_plan\'');

    // Trial effects are tested in a caller scope. B05 headless discovery remains separate.
    await clear();
    const trial = await one('select key from "PlatformModule" where "isCore"=false and key=\'PARTNERS\'');
    assert.ok(trial);
    await target.query('insert into "TenantModuleEntitlement" (id,"tenantId","moduleKey",status,"trialEndsAt") values ($1,$2,$3,\'TRIAL\',now()+interval \'2 days\')', [randomUUID(), a.tenantId, trial.key]);
    await Promise.all([scoped(a, () => processModuleTrials()), scoped(a, () => processModuleTrials())]);
    assert.equal(await count("DomainEventOutbox", '"tenantId"=$1 and "eventType"=$2', [a.tenantId, PLATFORM_ALERT_EVENT]), 1, "Concurrent scoped ticks record one warning intent");
    await target.query('update "TenantModuleEntitlement" set "trialEndsAt"=now()-interval \'1 day\' where "tenantId"=$1 and "moduleKey"=$2', [a.tenantId, trial.key]);
    await Promise.all([scoped(a, () => processModuleTrials()), scoped(a, () => processModuleTrials())]);
    assert.equal((await one('select status from "TenantModuleEntitlement" where "tenantId"=$1 and "moduleKey"=$2', [a.tenantId, trial.key])).status, "SUSPENDED");
    assert.equal(await count("DomainEventOutbox", '"tenantId"=$1 and "eventType"=$2', [a.tenantId, PLATFORM_ALERT_EVENT]), 2, "One expiry intent joins lifecycle/audit transaction");

    process.env.ENFORCE_TENANT_RLS = "false";
    for (const script of ["scripts/usage-limits-smoke.ts", "scripts/module-lifecycle-smoke.ts"]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", script], { env: { ...process.env, NODE_ENV: "test", ENFORCE_TENANT_RLS: "false", TENANT_DATABASE_URL: "", REDIS_URL: "", JWT_SECRET: "local-p0-platform-alert-fixture-0123456789" }, encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024 });
      if (result.status !== 0) throw new Error(`Disposable legacy smoke failed (${script}): ${result.error?.message ?? result.stderr.slice(-1500)}`);
      console.log(result.stdout.trim());
    }
    console.log("PASS: A03 atomic usage/queue rollback+commit, held pools, scoped trial effects, platform delivery/ack crash retry, competing workers, lease recovery/exhaustion, payload/version isolation, recipient preferences/membership, rearm/fairness and partial-index plan. B05 discovery, B06 permissions and deployment are checked separately.");
  } finally {
    process.env.ENFORCE_TENANT_RLS = flag;
    await dropFaults(); await clear();
    await target.query('delete from "CommunicationOutbox" where "tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]]);
    await target.query('delete from "DomainEventOutbox" where "tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]]);
    await target.query('delete from "TenantModuleAuditLog" where "tenantId"=$1', [a.tenantId]);
    await target.query('delete from "ModulePausedItem" where "tenantId"=$1', [a.tenantId]);
    await target.query('delete from "TenantModuleEntitlement" where "tenantId"=$1', [a.tenantId]);
    await target.query('delete from "TenantUsageLimit" where "tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]]);
    await target.query('update "Role" set permissions=$2 where id=$1', [roleA, oldPermissions]);
    await target.query('delete from "Notification" where "userId"=$1', [platformId]);
    await target.query('delete from "PlatformAdmin" where id=any($1::text[])', [[membership, tenantMembership]]);
    await target.query('delete from "User" where id=$1', [platformId]);
    await target.query('delete from "Role" where id=$1', [platformRole]);
  }
}
