import type { Queue } from "bullmq";
import type { PoolClient } from "pg";
import { z } from "zod";
import { queryAsSystem } from "@/lib/db/query";
import { getQueueByClass } from "@/lib/server/job-queue";
import { JOB_REGISTRY, QUEUE_NAME_BY_CLASS, type JobQueueClass } from "@/lib/server/job-registry";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";

// Pause and resume one of the worker's four queues (old checklist item 160), from Super Admin › Failed jobs.
//
// What a pause is: BullMQ's own queue pause. It is kept in Redis with the queue, so every worker obeys
// it, also after a restart or a deploy. Jobs that are running finish; nothing new starts. Scheduled jobs
// don't pile up: each has one tick waiting, and it runs once when the queue is resumed.
//
// A pause is never silent:
//   - it needs a reason and the typed word PAUSE, and is written to the platform audit log
//     (JOB_QUEUE_PAUSED, JOB_QUEUE_RESUMED) in the same transaction that makes it happen;
//   - who paused it, when and why is kept beside the queue (one Redis hash) and shown on the page;
//   - /api/health lists paused queues and the 5-minute ops check reports `queue:<name>:paused` until
//     the queue is resumed (src/lib/server/system-health.ts, ops-thresholds.ts).
//
// What a pause can never stop: sign-in, password-reset, invitation and security email. That mail is sent
// by the web app itself or by the Communications service, never by a job on these queues.
//
// The note lives in Redis on purpose: it disappears together with the pause if Redis is emptied, so the
// page can't show a pause that isn't there. The lasting record is the audit log.

export const JOB_QUEUE_CLASSES: readonly JobQueueClass[] = ["realtime", "operational", "heavy", "ml"];
export const QUEUE_PAUSE_NOTES_KEY = "crm:queue:pause-notes";
/** What the Super Admin must type. */
export const QUEUE_PAUSE_CONFIRMATION = { pause: "PAUSE", resume: "RESUME" } as const;
const REDIS_TIMEOUT_MS = 3000;

const ERROR_STATUS = {
  FORBIDDEN: 403,
  INVALID_INPUT: 400,
  CONFIRMATION_MISMATCH: 400,
  QUEUE_UNCHANGED: 409,
  QUEUE_STORE_UNAVAILABLE: 503,
} as const;
export type QueuePauseErrorCode = keyof typeof ERROR_STATUS;

export class QueuePauseError extends Error {
  readonly status: number;
  constructor(readonly code: QueuePauseErrorCode) {
    super(code);
    this.name = "QueuePauseError";
    this.status = ERROR_STATUS[code];
  }
}

export const queuePauseSchema = z.object({
  queue: z.enum(["realtime", "operational", "heavy", "ml"]),
  paused: z.boolean(),
  reason: z.string().trim().max(500).optional().default(""),
  confirmation: z.string().max(20),
}).strict();

export type QueuePauseNote = { by: string; at: string; reason: string };

export type QueuePauseState = {
  queue: JobQueueClass;
  queueName: string;
  /** null: Redis couldn't be asked. */
  paused: boolean | null;
  pausedAt: string | null;
  pausedBy: { id: string; name: string | null } | null;
  reason: string | null;
  /** Jobs waiting for the queue to be resumed. */
  held: number | null;
  /** The jobs that run on this queue (for "what stops"). */
  jobs: string[];
};

/** Replaceable for the database check, which uses queues of its own in the same Redis. */
export type QueuePauseDeps = { queueFor?: (queueClass: JobQueueClass) => Queue; notesKey?: string };

function withTimeout<T>(work: Promise<T>, ms = REDIS_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error("TIMEOUT")), ms); })]).finally(() => clearTimeout(timer));
}

function queueOf(queueClass: JobQueueClass, deps: QueuePauseDeps): Queue {
  if (!deps.queueFor && !process.env.REDIS_URL) throw new QueuePauseError("QUEUE_STORE_UNAVAILABLE");
  try {
    return (deps.queueFor ?? getQueueByClass)(queueClass);
  } catch {
    throw new QueuePauseError("QUEUE_STORE_UNAVAILABLE");
  }
}

export function jobsOnQueue(queueClass: JobQueueClass): string[] {
  return Object.values(JOB_REGISTRY).filter(entry => entry.queueClass === queueClass).map(entry => entry.name).sort();
}

export function parsePauseNote(raw: string | null | undefined): QueuePauseNote | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<QueuePauseNote>;
    if (typeof value?.by !== "string" || typeof value?.at !== "string" || Number.isNaN(Date.parse(value.at))) return null;
    return { by: value.by, at: value.at, reason: typeof value.reason === "string" ? value.reason : "" };
  } catch {
    return null;
  }
}

async function readOne(queueClass: JobQueueClass, deps: QueuePauseDeps): Promise<{ paused: boolean; held: number; note: QueuePauseNote | null }> {
  const queue = queueOf(queueClass, deps);
  const client = await withTimeout(queue.client);
  const [paused, counts, note] = await withTimeout(Promise.all([
    queue.isPaused(),
    queue.getJobCounts("paused"),
    client.hget(deps.notesKey ?? QUEUE_PAUSE_NOTES_KEY, queueClass),
  ]));
  return { paused, held: counts.paused ?? 0, note: paused ? parsePauseNote(note) : null };
}

/** Every queue: paused or not, and for a paused one who paused it, when and why. Never throws. */
export async function getQueuePauseStates(deps: QueuePauseDeps = {}): Promise<QueuePauseState[]> {
  const read = await Promise.all(JOB_QUEUE_CLASSES.map(async queueClass => {
    try { return await readOne(queueClass, deps); } catch { return null; }
  }));
  const ids = [...new Set(read.flatMap(entry => (entry?.note ? [entry.note.by] : [])))];
  // Platform admins usually have no workspace: the owner path, ids only in, a name out.
  const people = ids.length
    ? await queryAsSystem<{ id: string; name: string | null; email: string | null }>(`select id, name, email from "User" where id = any($1::text[])`, [ids]).catch(() => [])
    : [];
  const nameOf = (id: string) => { const person = people.find(row => row.id === id); return person?.name?.trim() || person?.email || null; };
  return JOB_QUEUE_CLASSES.map((queueClass, index) => {
    const entry = read[index];
    return {
      queue: queueClass,
      queueName: QUEUE_NAME_BY_CLASS[queueClass],
      paused: entry ? entry.paused : null,
      pausedAt: entry?.note?.at ?? null,
      pausedBy: entry?.note ? { id: entry.note.by, name: nameOf(entry.note.by) } : null,
      reason: entry?.note?.reason || null,
      held: entry ? entry.held : null,
      jobs: jobsOnQueue(queueClass),
    };
  });
}

export type QueuePauseRequestContext = { requestId?: string | null; sourceIp?: string | null };

/**
 * Pauses or resumes one queue. Saved platform membership is rechecked on the transaction's own
 * connection; the audit row and the pause succeed or fail together: the queue is changed last, inside the
 * transaction, and put back if the commit fails.
 */
export async function setQueuePaused(
  admin: { id: string; isPlatformAdmin?: boolean | null },
  raw: unknown,
  context: QueuePauseRequestContext = {},
  deps: QueuePauseDeps = {},
): Promise<QueuePauseState> {
  if (!admin?.isPlatformAdmin) throw new QueuePauseError("FORBIDDEN");
  const parsed = queuePauseSchema.safeParse(raw);
  if (!parsed.success) throw new QueuePauseError("INVALID_INPUT");
  const input = parsed.data;
  if (input.confirmation !== (input.paused ? QUEUE_PAUSE_CONFIRMATION.pause : QUEUE_PAUSE_CONFIRMATION.resume)) throw new QueuePauseError("CONFIRMATION_MISMATCH");
  if (input.paused && input.reason.length < 5) throw new QueuePauseError("INVALID_INPUT");

  const notesKey = deps.notesKey ?? QUEUE_PAUSE_NOTES_KEY;
  const queue = queueOf(input.queue, deps);
  let before: Awaited<ReturnType<typeof readOne>>;
  try {
    before = await readOne(input.queue, deps);
  } catch (error) {
    if (error instanceof QueuePauseError) throw error;
    throw new QueuePauseError("QUEUE_STORE_UNAVAILABLE");
  }
  if (before.paused === input.paused) throw new QueuePauseError("QUEUE_UNCHANGED");

  const client = await withTimeout(queue.client).catch(() => { throw new QueuePauseError("QUEUE_STORE_UNAVAILABLE"); });
  const note: QueuePauseNote = { by: admin.id, at: new Date().toISOString(), reason: input.reason };
  // Set just before the first write to Redis: only then is there something to put back.
  let touched = false;
  try {
    await withPlatformAdminTransaction(admin, { tenantId: null }, async (tx: PoolClient) => {
      await writePlatformAuditRow(tx, {
        actor: { kind: "PLATFORM_ADMIN", userId: admin.id },
        action: input.paused ? "JOB_QUEUE_PAUSED" : "JOB_QUEUE_RESUMED",
        target: { type: "JOB_QUEUE", id: QUEUE_NAME_BY_CLASS[input.queue] },
        before: { paused: before.paused, heldJobs: before.held },
        after: { paused: input.paused },
        reason: input.reason || null,
        channel: "HTTP",
        requestId: context.requestId ?? null,
        sourceIp: context.sourceIp ?? null,
        // On a resume: who had paused it and since when (ids and times only).
        metadata: input.paused ? { queueClass: input.queue } : { queueClass: input.queue, pausedBy: before.note?.by ?? null, pausedAt: before.note?.at ?? null },
      }, { authorityClient: tx });
      // Redis last, so a refused audit row changes nothing. A note without a pause is ignored by every reader.
      touched = true;
      try {
        if (input.paused) {
          await withTimeout(client.hset(notesKey, { [input.queue]: JSON.stringify(note) }));
          await withTimeout(queue.pause());
        } else {
          await withTimeout(queue.resume());
          await withTimeout(client.hdel(notesKey, input.queue)).catch(() => undefined);
        }
      } catch {
        throw new QueuePauseError("QUEUE_STORE_UNAVAILABLE");
      }
    });
  } catch (error) {
    // The audit row was not kept (the commit failed, or the queue call failed half-way): leave the queue
    // as it was found. Nothing to put back when the audit row was refused before Redis was touched.
    if (touched) {
      const undo = input.paused
        ? Promise.all([queue.resume(), client.hdel(notesKey, input.queue)])
        : Promise.all([queue.pause(), before.note ? client.hset(notesKey, { [input.queue]: JSON.stringify(before.note) }) : Promise.resolve(0)]);
      await withTimeout(undo).catch(() => undefined);
    }
    throw error;
  }
  const state = (await getQueuePauseStates(deps)).find(entry => entry.queue === input.queue);
  if (!state) throw new QueuePauseError("QUEUE_STORE_UNAVAILABLE");
  return state;
}
