import Redis from "ioredis";
import { queryOneAsSystem } from "@/lib/db/query";
import { QUEUE_NAME_BY_CLASS } from "@/lib/server/job-registry";

// Round-2 plan O5: one place that checks the database, Redis, the worker's heartbeats and the
// job queues. /api/health shows the summary (for Docker and the deploy script);
// /api/platform-admin/health shows the details.
export const WORKER_HEARTBEAT_KEY = "crm:worker:heartbeat";
export const WORKER_HEARTBEAT_STALE_MS = 3 * 60_000;
const QUEUE_CLASSES = ["realtime", "operational", "heavy", "ml"] as const;

let redis: Redis | null = null;
function redisClient() {
  if (!process.env.REDIS_URL) return null;
  redis ??= new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 2000, enableOfflineQueue: true });
  redis.on("error", () => undefined);
  return redis;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("TIMEOUT")), ms))]);
}

export async function checkDatabase() {
  try {
    const row = await withTimeout(queryOneAsSystem<{ ok: number }>("select 1 as ok"), 3000);
    return row?.ok === 1 ? "ok" : "error";
  } catch {
    return "error";
  }
}

export async function checkRedis() {
  const client = redisClient();
  if (!client) return "not configured";
  try {
    return (await withTimeout(client.ping(), 2000)) === "PONG" ? "ok" : "error";
  } catch {
    return "error";
  }
}

// When each worker queue class last reported in (ISO), and whether that's recent.
export async function workerHeartbeats() {
  const client = redisClient();
  if (!client) return { status: "unknown" as const, classes: {} as Record<string, string | null> };
  try {
    const values = await withTimeout(client.hgetall(WORKER_HEARTBEAT_KEY), 2000);
    const classes = Object.fromEntries(QUEUE_CLASSES.map((name) => [name, values?.[name] ?? null]));
    const now = Date.now();
    const fresh = QUEUE_CLASSES.every((name) => classes[name] && now - new Date(classes[name]!).getTime() < WORKER_HEARTBEAT_STALE_MS);
    const anySeen = QUEUE_CLASSES.some((name) => classes[name]);
    return { status: fresh ? ("ok" as const) : anySeen ? ("stale" as const) : ("unknown" as const), classes };
  } catch {
    return { status: "unknown" as const, classes: {} as Record<string, string | null> };
  }
}

export async function queueCounts() {
  const { getQueueByClass } = await import("@/lib/server/job-queue");
  const result: Record<string, Record<string, number> | null> = {};
  for (const name of QUEUE_CLASSES) {
    try {
      result[name] = await withTimeout(getQueueByClass(name).getJobCounts("waiting", "active", "delayed", "failed"), 2000);
    } catch {
      result[name] = null;
    }
  }
  return result;
}

// Queues a Super Admin has paused (Super Admin › Failed jobs; job-queue-pause.ts). Read with this
// module's own Redis connection, as BullMQ's Queue#isPaused reads it: the field `paused` of the
// queue's meta hash. `null` for a queue: it couldn't be read. scripts/queue-pause-smoke.ts checks
// that this agrees with BullMQ.
export async function pausedQueues(options: { prefix?: string; queueNames?: Record<string, string> } = {}): Promise<Record<string, boolean | null>> {
  const client = redisClient();
  const unknown = Object.fromEntries(QUEUE_CLASSES.map((name) => [name, null])) as Record<string, boolean | null>;
  if (!client) return unknown;
  try {
    const pipeline = client.pipeline();
    for (const name of QUEUE_CLASSES) pipeline.hexists(`${options.prefix ?? "bull"}:${options.queueNames?.[name] ?? QUEUE_NAME_BY_CLASS[name]}:meta`, "paused");
    const answers = await withTimeout(pipeline.exec(), 2000);
    return Object.fromEntries(QUEUE_CLASSES.map((name, index) => {
      const answer = answers?.[index];
      return [name, !answer || answer[0] ? null : answer[1] === 1];
    }));
  } catch {
    return unknown;
  }
}

export async function failedJobsLastDay() {
  try {
    const row = await queryOneAsSystem<{ count: number }>(`select count(*)::int as count from "JobDeadLetter" where "failedAt" > now() - interval '24 hours'`);
    return row?.count ?? 0;
  } catch {
    return null;
  }
}

export async function healthSummary() {
  const [database, redisStatus, worker, paused] = await Promise.all([checkDatabase(), checkRedis(), workerHeartbeats(), pausedQueues()]);
  const ok = database === "ok" && (redisStatus === "ok" || redisStatus === "not configured");
  return {
    ok,
    status: database !== "ok" ? "down" : ok && worker.status !== "stale" ? "ok" : "degraded",
    database,
    redis: redisStatus,
    worker: worker.status,
    version: process.env.CRM_VERSION || null,
    timestamp: new Date().toISOString(),
    // After the fields monitors and the deploy script already read. A paused queue doesn't change
    // `status`: the app is up (the uptime monitor looks for "status":"ok"); the ops check reports it.
    pausedQueues: QUEUE_CLASSES.filter((name) => paused[name] === true),
  };
}

const KEEP_HEALTHY_MS = 2_000;
let healthy: { summary: Awaited<ReturnType<typeof healthSummary>>; until: number } | null = null;
let checking: ReturnType<typeof healthSummary> | null = null;
/**
 * For /api/health, which anybody can call: simultaneous callers share one check, and a good answer is kept for two
 * seconds. Anything else is not kept: Docker's health check and deploy.sh then see that it works again with their next
 * question, as before.
 */
export function sharedHealthSummary() {
  if (healthy && healthy.until > Date.now()) return Promise.resolve(healthy.summary);
  healthy = null;
  return (checking ??= healthSummary()
    .then((summary) => { if (summary.ok) healthy = { summary, until: Date.now() + KEEP_HEALTHY_MS }; return summary; })
    .finally(() => { checking = null; }));
}
