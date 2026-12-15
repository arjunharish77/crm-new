import { createHash } from "node:crypto";
import { Queue, type JobsOptions } from "bullmq";
import Redis from "ioredis";
import { COMM_WORKLOADS, type CommWorkload } from "../../../../packages/communication-contracts/src/index";
import type { ClaimJob } from "./pipeline";

// The six BullMQ workloads on the comm Redis (P1_PLAN §1 goal 4; p1-2 Task P1-2.7): auth,
// interactive, transactional, campaign, events, provisioning. Queue names are
// `${COMM_QUEUE_PREFIX}-<workload>`. All six are registered and visible in health; only the
// claimable four ever receive dispatch jobs (events is driven by the SQS loop, WP-8; provisioning
// has no jobs in P1).
//
// Separate queues and separate workers keep auth from waiting behind other work; the limiter's
// reserved bucket keeps provider capacity for it. Each job also carries a BullMQ priority by workload
// (auth highest) so the intent is explicit if queues are ever shared.
//
// Job options: attempts 1 (BullMQ never retries: retry is the CRM's decision after a TRANSIENT
// outcome), removed on completion and on failure (the durable record is SQL), and the worker runs
// with maxStalledCount 0 (a job whose worker died is failed, never re-run: the lease expires and the
// CRM's open-attempt rule decides). Job ids are derived from claimId + generation, so the same claim
// delivered twice is one job.
//
// Data in the job: the claim (opaque refs, recipient address, sender, configuration set). Platform
// claims carry no content; P2 tenant claims would carry rendered content into the comm Redis (to be
// reviewed with P2).

export const DEFAULT_QUEUE_PREFIX = "comm";

export const WORKLOAD_PRIORITY: Readonly<Record<CommWorkload, number>> = Object.freeze({
  auth: 1,
  interactive: 2,
  transactional: 3,
  events: 4,
  campaign: 10,
  provisioning: 20,
});

export const DISPATCH_JOB_OPTIONS: JobsOptions = Object.freeze({
  attempts: 1,
  removeOnComplete: true,
  removeOnFail: true,
});

export function queueName(prefix: string, workload: CommWorkload): string {
  return `${prefix}-${workload}`;
}

/** Deterministic BullMQ job id for a claim generation (BullMQ ids may not contain ':'). */
export function claimJobId(claimId: string, generation: number): string {
  return `cg_${createHash("sha256").update(`${claimId}\n${generation}`).digest("hex").slice(0, 40)}`;
}

/** A BullMQ connection on the comm Redis (BullMQ requires maxRetriesPerRequest: null). */
export function createBullConnection(url: string, connectionName: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: false, connectionName });
}

export type WorkloadQueues = Readonly<{
  prefix: string;
  queues: ReadonlyMap<CommWorkload, Queue<ClaimJob>>;
  enqueue(workload: CommWorkload, jobs: readonly ClaimJob[]): Promise<number>;
  backlog(workload: CommWorkload): Promise<number>;
  /** Per workload: waiting/active/delayed counts and the age of the oldest waiting job. */
  snapshot(now?: number): Promise<Record<CommWorkload, { waiting: number; active: number; delayed: number; oldestWaitingMs: number | null }>>;
  close(): Promise<void>;
}>;

export function createWorkloadQueues(options: { connection: Redis; prefix?: string }): WorkloadQueues {
  const prefix = options.prefix ?? DEFAULT_QUEUE_PREFIX;
  if (!/^[a-z][a-z0-9_-]{0,30}$/.test(prefix)) throw new Error("COMM_QUEUE_PREFIX_INVALID");
  const queues = new Map<CommWorkload, Queue<ClaimJob>>();
  for (const workload of COMM_WORKLOADS) {
    queues.set(workload, new Queue<ClaimJob>(queueName(prefix, workload), { connection: options.connection }));
  }
  const get = (workload: CommWorkload) => queues.get(workload)!;

  return Object.freeze({
    prefix,
    queues,
    async enqueue(workload, jobs) {
      if (!jobs.length) return 0;
      await get(workload).addBulk(
        jobs.map(job => ({
          name: "send",
          data: job,
          opts: { ...DISPATCH_JOB_OPTIONS, jobId: claimJobId(job.claim.claimId, job.claim.generation), priority: WORKLOAD_PRIORITY[workload] },
        })),
      );
      return jobs.length;
    },
    async backlog(workload) {
      const counts = await get(workload).getJobCounts("wait", "prioritized", "active", "delayed");
      return Object.values(counts).reduce((sum, value) => sum + value, 0);
    },
    async snapshot(now = Date.now()) {
      const out = {} as Record<CommWorkload, { waiting: number; active: number; delayed: number; oldestWaitingMs: number | null }>;
      for (const workload of COMM_WORKLOADS) {
        const queue = get(workload);
        const counts = await queue.getJobCounts("wait", "prioritized", "active", "delayed");
        const oldest = await queue.getJobs(["wait", "prioritized"], 0, 0, true);
        out[workload] = {
          waiting: (counts.wait ?? 0) + (counts.prioritized ?? 0),
          active: counts.active ?? 0,
          delayed: counts.delayed ?? 0,
          oldestWaitingMs: oldest[0] ? Math.max(0, now - oldest[0].timestamp) : null,
        };
      }
      return out;
    },
    async close() {
      await Promise.all([...queues.values()].map(queue => queue.close()));
    },
  });
}
