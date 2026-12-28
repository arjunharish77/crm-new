/**
 * Local-only real-database check of the notices about email problems (src/lib/server/email-alerts.ts): a workspace
 * email that waits too long is found, one of a suspended workspace isn't late, a Super Admin gets one notice for it
 * and one when it is over, and what was told is remembered in Redis.
 * Temporary workspaces and a temporary Super Admin, removed afterwards.
 * Run: tsx scripts/email-alerts-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { urgentEmailReasons, type EmailAlertState } from "../src/lib/communication-reports/problems";
import { getCommunicationsPlatformHealth } from "../src/lib/server/comm-platform-health";
import { EMAIL_ALERTS_KEY, processEmailAlerts, type EmailAlertStore } from "../src/lib/server/email-alerts";
import { getQueueByClass } from "../src/lib/server/job-queue";

const d = createRequire(import.meta.url)("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  const [intent, active, suspended, role, admin, tag] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID().slice(0, 8)];
  let checks = 0;
  const same = (actual: unknown, expected: unknown, what: string) => { assert.deepEqual(actual, expected, what); checks += 1; };
  // Only this check's own two queues count, so nothing left in the database by another check matters.
  const health = async () => {
    const real = await getCommunicationsPlatformHealth();
    return { ...real, signInExpired: null, service: { readable: true, heartbeats: [] }, quota: null, reconciliation: null, stuck: { tenant: null, platform: null },
      quarantine: { ...real.quarantine, projectionQuarantined: 0, projectionFailed: 0 }, queues: real.queues.filter((queue) => queue.key === "tenantIntents") };
  };
  const count = async () => (await health()).queues[0]!.count!;
  const queue = (tenant: string, late: string) => q(
    `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, dispatcher, category, status, "nextAttemptAt", "updatedAt")
     values ($1, $2, 'EMAIL', 'student@example.com', '', 'COMM_SERVICE', 'TRANSACTIONAL', 'QUEUED', now() - $3::interval, now())`, [randomUUID(), tenant, late]);
  const titles = async () => (await q('select title from "Notification" where "userId" = $1 order by "createdAt"', [admin])).rows.map((row) => row.title as string);
  try {
    for (const [id, status] of [[active, "ACTIVE"], [suspended, "SUSPENDED"]]) await q('insert into "Tenant" (id,name,status,"updatedAt") values ($1,$2,$3,now())', [id, `Demo ${status} ${tag}`, status]);
    await q('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,$4,now())', [role, active, "Counsellor", {}]);
    await q('insert into "User" (id,email,name,password,status,"roleId","updatedAt") values ($1,$2,$3,$4,$5,$6,now())', [admin, `super.${tag}@example.com`, "Demo Super Admin", "x", "ACTIVE", role]);
    await q('insert into "PlatformAdmin" (id,"userId",permissions,"isActive","updatedAt") values ($1,$2,\'{}\',true,now())', [randomUUID(), admin]);

    const before = await count();
    await queue(suspended, "2 hours");
    same(await count(), before, "email of a suspended workspace isn't waiting for the service");
    await queue(active, "40 minutes");
    same(await count(), before + 1, "email of a workspace that is on is");
    same(urgentEmailReasons(await health()), ["email:email-waiting"], "the server check says it as well");
    same((await getCommunicationsPlatformHealth()).emergencyStop, false, "the emergency stop is read");

    // A sign-in email that Amazon refuses is put back a few minutes ahead each time; its age counts, not its next attempt.
    const signIn = async () => (await getCommunicationsPlatformHealth({ workspaces: false }));
    const age = (view: Awaited<ReturnType<typeof signIn>>) => view.queues.find((item) => item.key === "platformIntents")!.oldestAgeMs ?? 0;
    const expiredBefore = (await signIn()).signInExpired!;
    await q(`insert into "PlatformMessageIntent" (id, purpose, category, "subjectUserId", recipient, route, status, "createdAt", "nextAttemptAt", "expiresAt", "templateId", "templateVersion", "idempotencyKey", "requestHash")
      values ($1, 'AUTH_PASSWORD_RESET', 'AUTHENTICATION', $2, 'student@example.com', 'SES', 'QUEUED', now() - interval '30 minutes', now() + interval '5 minutes', now() + interval '1 hour', 'auth.reset', 1, $3, $4)`, [intent, admin, `demo-${tag}`, "a".repeat(64)]);
    same(age(await signIn()) >= 30 * 60_000, true, "a sign-in email that keeps being put back is as old as it is");
    await q(`update "PlatformMessageIntent" set status = 'EXPIRED', "updatedAt" = now() + interval '1 second' where id = $1`, [intent]);
    same((await signIn()).signInExpired, expiredBefore + 1, "one that ran out of time before leaving is counted");

    let state: EmailAlertState = {};
    const store: EmailAlertStore = { read: async () => state, write: async (next) => { state = next; } };
    const check = () => processEmailAlerts({ store, health: health as unknown as typeof getCommunicationsPlatformHealth });
    await check();
    same(await titles(), [], "one check tells nobody");
    const seenOnce = state;
    await check();
    state = seenOnce;
    await check();
    await check();
    same(await titles(), ["Workspace emails aren't leaving"], "told once, also when a check is done again");
    await q(`update "CommunicationOutbox" set status = 'SENT', "acceptedAt" = now() where "tenantId" = $1`, [active]);
    await check();
    await check();
    same(await titles(), ["Workspace emails aren't leaving", "No longer the case: Workspace emails aren't leaving"], "and once when it is over");

    if (process.env.REDIS_URL) {
      const redis = await getQueueByClass("operational").client;
      const kept = await redis.get(EMAIL_ALERTS_KEY);
      await redis.del(EMAIL_ALERTS_KEY);
      await queue(active, "40 minutes");
      await processEmailAlerts({ health: health as unknown as typeof getCommunicationsPlatformHealth });
      same(JSON.parse((await redis.get(EMAIL_ALERTS_KEY))!).EMAIL_WAITING.seen, 1, "what was seen is kept in Redis");
      await processEmailAlerts({ health: health as unknown as typeof getCommunicationsPlatformHealth });
      same(JSON.parse((await redis.get(EMAIL_ALERTS_KEY))!).EMAIL_WAITING.seen, 2, "and read again by the next check");
      if (kept) await redis.set(EMAIL_ALERTS_KEY, kept);
      else await redis.del(EMAIL_ALERTS_KEY);
    }
    console.log(JSON.stringify({ status: "passed", checks }));
  } finally {
    await q('delete from "PlatformMessageIntent" where id=$1', [intent]).catch(() => undefined);
    await q('delete from "Notification" where "userId"=$1', [admin]).catch(() => undefined);
    await q('delete from "PlatformAdmin" where "userId"=$1', [admin]).catch(() => undefined);
    await q('delete from "User" where id=$1', [admin]).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema='public' and column_name='tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 4; pass += 1) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"=any($1::text[])`, [[active, suspended]]).catch(() => undefined);
    await q('delete from "Tenant" where id=any($1::text[])', [[active, suspended]]);
    await pool.end();
  }
}
// Imported server modules can keep background handles open; exit explicitly.
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => process.exit(process.exitCode ?? 0));
