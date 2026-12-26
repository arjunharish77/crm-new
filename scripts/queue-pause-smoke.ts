/**
 * Local-only check of pausing and resuming a job queue (old checklist item 160; src/lib/server/job-queue-pause.ts).
 *
 * With a real database, always:
 *   - a pause and a resume each write one platform audit row (who, why, the queue), in the transaction
 *     that makes them happen; a pause with no reason, the wrong typed word, a forged platform flag or a
 *     queue already in that state changes nothing and writes nothing;
 *   - without Redis nothing can be paused, every state is "not known", and the health answer says no
 *     queue is paused.
 * With a real Redis (REDIS_URL set), on queues of its own (another BullMQ prefix, so the app's queues and a
 * worker that may be running are never touched):
 *   - a paused queue's worker takes nothing, a job added meanwhile waits, a scheduled job doesn't pile up;
 *   - a worker started while the queue is paused takes nothing either (the pause survives a restart);
 *   - after a resume the waiting jobs run;
 *   - the health read (system-health.ts) agrees with BullMQ, and the ops check reports the pause.
 * A temporary platform admin and a second account, removed afterwards (their audit rows stay: that
 * table only grows).
 * Run: tsx scripts/queue-pause-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { Queue, Worker } from "bullmq";
import { getPool } from "../src/lib/db/pool";
import { QUEUE_NAME_BY_CLASS, type JobQueueClass } from "../src/lib/server/job-registry";
import { getQueuePauseStates, setQueuePaused, QUEUE_PAUSE_NOTES_KEY, type QueuePauseDeps } from "../src/lib/server/job-queue-pause";
import { evaluateOpsThresholds } from "../src/lib/server/ops-thresholds";
import { healthSummary, pausedQueues } from "../src/lib/server/system-health";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean | Promise<boolean>, ms: number, label: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await condition()) return; await sleep(50); }
  assert.fail(`timed out waiting for: ${label}`);
}

/** A queue that keeps its pause in memory, with BullMQ's method names: the database part needs no Redis. */
function memoryQueue() {
  const notes = new Map<string, string>();
  const state = { paused: false };
  const queue = {
    client: Promise.resolve({
      hget: async (_key: string, field: string) => notes.get(field) ?? null,
      hset: async (_key: string, values: Record<string, string>) => { for (const [field, value] of Object.entries(values)) notes.set(field, value); return 1; },
      hdel: async (_key: string, field: string) => { notes.delete(field); return 1; },
    }),
    isPaused: async () => state.paused,
    getJobCounts: async () => ({ paused: 0 }),
    pause: async () => { state.paused = true; },
    resume: async () => { state.paused = false; },
  };
  return { state, notes, deps: { queueFor: () => queue as unknown as Queue, notesKey: "queue-pause-smoke:memory" } satisfies QueuePauseDeps };
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refused = async (work: Promise<unknown>, code: string, label: string) => {
    await assert.rejects(work, (error: unknown) => (error as { code?: string })?.code === code || (error instanceof Error && error.message === code), `${label} (expected ${code})`);
    checks++;
  };

  const tag = randomUUID().slice(0, 8);
  const ids = { role: randomUUID(), admin: randomUUID(), other: randomUUID() };
  const auditRows = async (requestId: string) => (await q(
    `select action, outcome, reason, "targetType", "targetId", "targetTenantId", "actorUserId", before, after, metadata, channel
       from "PlatformAuditLog" where "requestId" = $1 order by "occurredAt", action`, [requestId])).rows;
  const closers: Array<() => Promise<unknown>> = [];
  try {
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, $2, '{}', now())`, [ids.role, `Queue pause smoke ${tag}`]);
    for (const [id, name] of [[ids.admin, "Queue Pause Admin"], [ids.other, "Not A Platform Admin"]]) {
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, null, $2, $3, 'x', $4, now())`, [id, `queue.${id.slice(0, 8)}@smoke.invalid`, name, ids.role]);
    }
    await q(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), ids.admin]);
    const admin = { id: ids.admin, tenantId: null, isPlatformAdmin: true };
    const forged = { id: ids.other, tenantId: null, isPlatformAdmin: true };

    // ---- the database part: audit rows and refusals (no Redis needed)
    {
      const memory = memoryQueue();
      const request = `queue-smoke-db-${tag}`;
      const context = { requestId: request, sourceIp: "203.0.113.7" };
      await refused(setQueuePaused({ id: ids.admin }, { queue: "heavy", paused: true, reason: "no platform flag", confirmation: "PAUSE" }, context, memory.deps), "FORBIDDEN", "a caller who is not a platform admin");
      await refused(setQueuePaused(forged, { queue: "heavy", paused: true, reason: "forged platform flag", confirmation: "PAUSE" }, context, memory.deps), "FORBIDDEN", "a forged platform flag: the saved membership decides");
      equal([memory.state.paused, memory.notes.size], [false, 0], "and the queue was not touched");
      await refused(setQueuePaused(admin, { queue: "heavy", paused: true, reason: "", confirmation: "PAUSE" }, context, memory.deps), "INVALID_INPUT", "a pause with no reason");
      await refused(setQueuePaused(admin, { queue: "heavy", paused: true, reason: "the right reason", confirmation: "yes" }, context, memory.deps), "CONFIRMATION_MISMATCH", "the wrong typed word");
      await refused(setQueuePaused(admin, { queue: "everything", paused: true, reason: "the right reason", confirmation: "PAUSE" }, context, memory.deps), "INVALID_INPUT", "a queue that doesn't exist");
      await refused(setQueuePaused(admin, { queue: "heavy", paused: false, confirmation: "RESUME" }, context, memory.deps), "QUEUE_UNCHANGED", "resuming a queue that runs");
      equal(await auditRows(request), [], "none of these wrote an audit row");

      const paused = await setQueuePaused(admin, { queue: "heavy", paused: true, reason: "  Imports of one workspace fill the disk  ", confirmation: "PAUSE" }, context, memory.deps);
      equal([paused.paused, paused.queueName, paused.reason, paused.pausedBy], [true, "crm-jobs-heavy", "Imports of one workspace fill the disk", { id: ids.admin, name: "Queue Pause Admin" }], "paused, with who and why (the name is read from the database)");
      check(paused.pausedAt && Math.abs(Date.now() - Date.parse(paused.pausedAt)) < 10_000, "and when");
      check(paused.jobs.includes("exports.process") && paused.jobs.includes("imports.process"), "and the jobs that run on the queue");
      await refused(setQueuePaused(admin, { queue: "heavy", paused: true, reason: "a second time", confirmation: "PAUSE" }, context, memory.deps), "QUEUE_UNCHANGED", "pausing a paused queue");
      const resumed = await setQueuePaused(admin, { queue: "heavy", paused: false, confirmation: "RESUME" }, context, memory.deps);
      equal([resumed.paused, resumed.pausedAt, resumed.pausedBy, resumed.reason, memory.notes.size], [false, null, null, null, 0], "resumed, and the note is gone");
      const rows = await auditRows(request);
      equal(rows.map((row: any) => [row.action, row.outcome, row.reason, row.targetType, row.targetId, row.targetTenantId, row.actorUserId, row.channel]), [
        ["JOB_QUEUE_PAUSED", "SUCCEEDED", "Imports of one workspace fill the disk", "JOB_QUEUE", "crm-jobs-heavy", null, ids.admin, "HTTP"],
        ["JOB_QUEUE_RESUMED", "SUCCEEDED", null, "JOB_QUEUE", "crm-jobs-heavy", null, ids.admin, "HTTP"],
      ], "one audit row for the pause and one for the resume");
      equal([rows[0].before, rows[0].after, rows[1].before, rows[1].after], [{ paused: false, heldJobs: 0 }, { paused: true }, { paused: true, heldJobs: 0 }, { paused: false }], "with the state before and after");
      equal([rows[1].metadata.queueClass, rows[1].metadata.pausedBy, rows[1].metadata.pausedAt], ["heavy", ids.admin, paused.pausedAt], "the resume names who had paused it and since when");

      // A membership switched off between sign-in and the click: refused by the transaction's own recheck.
      await q(`update "PlatformAdmin" set "isActive" = false, "updatedAt" = now() where "userId" = $1`, [ids.admin]);
      await refused(setQueuePaused(admin, { queue: "ml", paused: true, reason: "membership switched off", confirmation: "PAUSE" }, { requestId: `${request}-off` }, memory.deps), "FORBIDDEN", "a platform admin switched off meanwhile");
      equal([memory.state.paused, (await auditRows(`${request}-off`)).length], [false, 0], "changes nothing and writes nothing");
      await q(`update "PlatformAdmin" set "isActive" = true, "updatedAt" = now() where "userId" = $1`, [ids.admin]);
    }

    if (!process.env.REDIS_URL) {
      // ---- no Redis: nothing can be paused, nothing is claimed
      equal((await getQueuePauseStates()).map((state) => state.paused), [null, null, null, null], "without Redis every queue's state is 'not known'");
      await refused(setQueuePaused(admin, { queue: "heavy", paused: true, reason: "no redis here", confirmation: "PAUSE" }, { requestId: `queue-smoke-none-${tag}` }), "QUEUE_STORE_UNAVAILABLE", "without Redis a pause is refused");
      equal(await auditRows(`queue-smoke-none-${tag}`), [], "and writes no audit row");
      equal(await pausedQueues(), { realtime: null, operational: null, heavy: null, ml: null }, "the health read says 'not known' for each");
      equal((await healthSummary()).pausedQueues, [], "and the health answer lists no paused queue");
      console.log(`queue-pause-smoke: ${checks} checks passed (REDIS_URL is not set: the part with a real Redis was skipped)`);
      return;
    }

    // ---- with a real Redis, on queues of its own
    const redisUrl = new URL(process.env.REDIS_URL);
    assert.ok(["localhost", "127.0.0.1"].includes(redisUrl.hostname), "Local Redis required");
    const connection = {
      host: redisUrl.hostname,
      port: Number(redisUrl.port || 6379),
      username: redisUrl.username ? decodeURIComponent(redisUrl.username) : undefined,
      password: redisUrl.password ? decodeURIComponent(redisUrl.password) : undefined,
      db: redisUrl.pathname && redisUrl.pathname !== "/" ? Number(redisUrl.pathname.slice(1)) : undefined,
      maxRetriesPerRequest: null,
    };
    const prefix = `queue-pause-smoke-${tag}`;
    const notesKey = `${prefix}:pause-notes`;
    const queues = new Map<JobQueueClass, Queue>();
    const queueFor = (queueClass: JobQueueClass) => {
      let queue = queues.get(queueClass);
      if (!queue) {
        queue = new Queue(QUEUE_NAME_BY_CLASS[queueClass], { connection, prefix });
        queues.set(queueClass, queue);
        const made = queue;
        closers.push(async () => { await made.obliterate({ force: true }).catch(() => undefined); await made.close().catch(() => undefined); });
      }
      return queue;
    };
    const deps: QueuePauseDeps = { queueFor, notesKey };
    const heavy = queueFor("heavy");
    const appQueuesBefore = await pausedQueues();
    const appNotesBefore = await (await heavy.client).hgetall(QUEUE_PAUSE_NOTES_KEY);

    const done: string[] = [];
    const startWorker = () => {
      const worker = new Worker(QUEUE_NAME_BY_CLASS.heavy, async (job) => { done.push(job.name); }, { connection, prefix, concurrency: 2 });
      worker.on("error", () => undefined);
      return worker;
    };
    let worker = startWorker();
    closers.push(() => worker.close());
    const ran = (name: string) => done.filter((entry) => entry === name).length;

    await heavy.add("before-pause", {});
    await until(() => ran("before-pause") === 1, 10_000, "a job runs on a queue that isn't paused");
    await heavy.add("tick", {}, { jobId: "tick", repeat: { every: 300 }, attempts: 1 });
    await until(() => ran("tick") >= 2, 10_000, "a scheduled job ticks");
    equal((await getQueuePauseStates(deps)).map((state) => state.paused), [false, false, false, false], "all four queues run");

    const request = `queue-smoke-redis-${tag}`;
    const paused = await setQueuePaused(admin, { queue: "heavy", paused: true, reason: "Exports are filling the disk", confirmation: "PAUSE" }, { requestId: request }, deps);
    equal([paused.paused, paused.reason, paused.pausedBy?.name], [true, "Exports are filling the disk", "Queue Pause Admin"], "the heavy queue is paused, by name, with the reason");
    equal(await heavy.isPaused(), true, "BullMQ agrees");
    equal(JSON.parse((await (await heavy.client).hget(notesKey, "heavy")) ?? "{}").by, ids.admin, "the note beside the queue holds an id, not a name or an address");
    await sleep(700); // let what was running finish
    const ticksAtPause = ran("tick");
    await heavy.add("during-pause", {});
    await sleep(1500);
    equal([ran("during-pause"), ran("tick")], [0, ticksAtPause], "while paused the worker takes nothing: not the new job, not the scheduled one");
    const during = (await getQueuePauseStates(deps)).find((state) => state.queue === "heavy")!;
    check(during.held !== null && during.held >= 1 && during.held <= 2, `the waiting jobs are counted, and the scheduled job waits once instead of piling up (held: ${during.held})`);
    equal((await getQueuePauseStates(deps)).filter((state) => state.paused).map((state) => state.queue), ["heavy"], "only that queue is paused");
    equal(await pausedQueues({ prefix }), { realtime: false, operational: false, heavy: true, ml: false }, "the health read agrees with BullMQ");
    equal(evaluateOpsThresholds({ worker: "ok", queues: {}, deadLetters24h: 0, outboxOverdue: 0, webhookOutboxOverdue: 0, platformAlertBacklog: 0, pausedQueues: await pausedQueues({ prefix }) }).breaches, ["queue:heavy:paused"], "and the ops check reports it");
    await refused(setQueuePaused(admin, { queue: "heavy", paused: true, reason: "a second time", confirmation: "PAUSE" }, { requestId: request }, deps), "QUEUE_UNCHANGED", "pausing it again");
    await refused(setQueuePaused(forged, { queue: "ml", paused: true, reason: "forged platform flag", confirmation: "PAUSE" }, { requestId: request }, deps), "FORBIDDEN", "a forged platform flag");
    equal(await queueFor("ml").isPaused(), false, "leaves the queue running");

    // The pause is the queue's, not the worker's: a worker started later obeys it too (a restart, a deploy).
    await worker.close();
    worker = startWorker();
    await worker.waitUntilReady();
    await sleep(1200);
    equal([ran("during-pause"), ran("tick")], [0, ticksAtPause], "a worker started while the queue is paused takes nothing");

    await refused(setQueuePaused(admin, { queue: "heavy", paused: false, confirmation: "PAUSE" }, { requestId: request }, deps), "CONFIRMATION_MISMATCH", "resuming with the wrong word");
    const resumedAt = Date.now();
    const resumed = await setQueuePaused(admin, { queue: "heavy", paused: false, reason: "Disk cleared", confirmation: "RESUME" }, { requestId: request }, deps);
    equal([resumed.paused, resumed.pausedBy, await heavy.isPaused(), await (await heavy.client).hget(notesKey, "heavy")], [false, null, false, null], "resumed; the note is removed");
    await until(() => ran("during-pause") === 1 && ran("tick") > ticksAtPause, 10_000, "the waiting job and the scheduled job run after the resume");
    await sleep(400);
    // Paused for over three seconds, about eleven ticks of 300 ms: a job that caught up would run them all at once.
    const sinceResume = ran("tick") - ticksAtPause;
    check(sinceResume <= Math.floor((Date.now() - resumedAt) / 300) + 2, `the scheduled job didn't catch up on the ticks it missed (${sinceResume} runs in the ${Date.now() - resumedAt} ms since the resume)`);
    equal((await auditRows(request)).map((row: any) => [row.action, row.reason, row.targetId, row.actorUserId]), [
      ["JOB_QUEUE_PAUSED", "Exports are filling the disk", "crm-jobs-heavy", ids.admin],
      ["JOB_QUEUE_RESUMED", "Disk cleared", "crm-jobs-heavy", ids.admin],
    ], "two audit rows, nothing for the refused calls");
    equal([await pausedQueues(), await (await heavy.client).hgetall(QUEUE_PAUSE_NOTES_KEY)], [appQueuesBefore, appNotesBefore], "the app's own queues and notes were never touched");
    equal((await healthSummary()).pausedQueues, Object.entries(appQueuesBefore).filter(([, value]) => value === true).map(([name]) => name), "the health answer lists the app's paused queues (none on a clean Redis)");

    console.log(`queue-pause-smoke: ${checks} checks passed`);
  } finally {
    for (const close of closers.reverse()) await close().catch(() => undefined);
    await q(`delete from "PlatformAdmin" where "userId" = any($1::text[])`, [[ids.admin, ids.other]]).catch(() => undefined);
    await q(`delete from "User" where id = any($1::text[])`, [[ids.admin, ids.other]]).catch(() => undefined);
    await q(`delete from "Role" where id = $1`, [ids.role]).catch(() => undefined);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
