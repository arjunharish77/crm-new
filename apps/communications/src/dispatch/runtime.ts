import { Worker } from "bullmq";
import type Redis from "ioredis";
import type { CommClaimableWorkload, CommWorkload } from "../../../../packages/communication-contracts/src/index";
import type { Logger } from "../log";
import type { Shutdown } from "../shutdown";
import { limitClassFor } from "../limits/budget";
import type { RateLimiter } from "../limits/limiter";
import { createClaimLoop, type ClaimLoop } from "./claim-loop";
import { processClaim, type ClaimJob, type PipelineDeps, type PipelineResult } from "./pipeline";
import { createWorkloadQueues, queueName, type WorkloadQueues } from "./queues";
import type { OutcomeReporter } from "./reporter";
import type { AttemptStore } from "./types";

// Wires the dispatcher on the comm Redis: the six queues, one BullMQ worker and one claim loop per
// ENABLED claimable workload (COMM_DISPATCH_WORKLOADS), the outcome reporter, and graceful drain.
//
// Drain (SIGTERM): claim loops stop at once; workers stop fetching and finish their active jobs
// (tracked by the service's Shutdown, so the drain timeout applies); a job that has not yet written
// its attempt row sees `isDraining` and stops without sending; a job past its attempt row completes
// its send, result row and report. Jobs still waiting stay in the comm Redis (AOF) and run after the
// restart if their lease is still valid, otherwise the pipeline drops them and the CRM reclaims.

export type DispatchRuntimeOptions = Readonly<{
  /** BullMQ connection on the comm Redis (createBullConnection). */
  connection: Redis;
  queuePrefix?: string;
  workloads: readonly CommClaimableWorkload[];
  concurrency?: Partial<Record<CommClaimableWorkload, number>>;
  batchSize?: Partial<Record<CommClaimableWorkload, number>>;
  maxBacklog?: Partial<Record<CommClaimableWorkload, number>>;
  idleMs?: Partial<Record<CommClaimableWorkload, number>>;
  pipeline: Omit<PipelineDeps, "isDraining">;
  limiter: Pick<RateLimiter, "admissible">;
  reporter: OutcomeReporter;
  attempts: AttemptStore;
  log: Logger;
  shutdown?: Pick<Shutdown, "isDraining" | "onStopIntake" | "onClose" | "track">;
  /** Re-report results recorded within this window at start (default 15 min). */
  sweepWindowMs?: number;
}>;

export const DEFAULT_CONCURRENCY: Readonly<Record<CommClaimableWorkload, number>> = Object.freeze({ auth: 4, interactive: 2, transactional: 4, campaign: 2 });
export const DEFAULT_BATCH: Readonly<Record<CommClaimableWorkload, number>> = Object.freeze({ auth: 10, interactive: 10, transactional: 25, campaign: 25 });
export const DEFAULT_MAX_BACKLOG: Readonly<Record<CommClaimableWorkload, number>> = Object.freeze({ auth: 25, interactive: 25, transactional: 50, campaign: 50 });
/** Auth polls every 250 ms when idle (queue-wait target p95 ≤ 2 s, PROPOSED); others every 2 s. */
export const DEFAULT_IDLE_MS: Readonly<Record<CommClaimableWorkload, number>> = Object.freeze({ auth: 250, interactive: 1_000, transactional: 2_000, campaign: 2_000 });

export type DispatchRuntime = Readonly<{
  queues: WorkloadQueues;
  start(): Promise<void>;
  /** Stops claiming and closes workers (active jobs finish). Resolves when workers are closed. */
  stopIntake(): Promise<void>;
  close(): Promise<void>;
  queueAgesMs(): Promise<Partial<Record<CommWorkload, number>>>;
}>;

export function createDispatchRuntime(options: DispatchRuntimeOptions): DispatchRuntime {
  const { log } = options;
  const queues = createWorkloadQueues({ connection: options.connection, prefix: options.queuePrefix });
  const loops: ClaimLoop[] = [];
  const loopRuns: Array<Promise<void>> = [];
  const workers: Worker<ClaimJob, PipelineResult>[] = [];
  let draining = false;
  const isDraining = () => draining || (options.shutdown?.isDraining() ?? false);

  const stopIntake = async () => {
    if (draining && !workers.length) return;
    draining = true;
    for (const loop of loops) loop.stop();
    options.reporter.stop();
    const closing = Promise.all(workers.map(worker => worker.close())).then(() => undefined);
    await Promise.all([closing, ...loopRuns]);
    workers.length = 0;
  };

  return Object.freeze({
    queues,
    async start() {
      const swept = await options.reporter.sweep(options.attempts, new Date(Date.now() - (options.sweepWindowMs ?? 15 * 60_000)));
      if (swept) log.info("outcome_sweep", { rereported: swept });
      options.reporter.start();
      for (const workload of options.workloads) {
        const cls = limitClassFor(workload);
        if (!cls) continue;
        const worker = new Worker<ClaimJob, PipelineResult>(
          queueName(queues.prefix, workload),
          job => processClaim(job.data, { ...options.pipeline, isDraining }),
          {
            connection: options.connection,
            concurrency: options.concurrency?.[workload] ?? DEFAULT_CONCURRENCY[workload],
            maxStalledCount: 0,
            stalledInterval: 30_000,
            lockDuration: 60_000,
          },
        );
        worker.on("failed", (_job, error) => log.error("dispatch_job_failed", { workload, err: error }));
        worker.on("error", error => log.warn("dispatch_worker_error", { workload, err: error }));
        workers.push(worker);
        const loop = createClaimLoop({
          workload,
          crm: options.pipeline.crm,
          enqueue: jobs => queues.enqueue(workload, jobs),
          backlog: () => queues.backlog(workload),
          admissible: () => !isDraining() && options.limiter.admissible(cls),
          log,
          batchSize: options.batchSize?.[workload] ?? DEFAULT_BATCH[workload],
          maxBacklog: options.maxBacklog?.[workload] ?? DEFAULT_MAX_BACKLOG[workload],
          idleMs: options.idleMs?.[workload] ?? DEFAULT_IDLE_MS[workload],
        });
        loops.push(loop);
        loopRuns.push(loop.run());
      }
      if (options.shutdown) {
        const shutdown = options.shutdown;
        shutdown.onStopIntake("dispatch", () => {
          // Do not await here: Shutdown applies its drain timeout to tracked work.
          void shutdown.track(stopIntake());
        });
        shutdown.onClose("dispatch-queues", () => queues.close());
      }
      log.info("dispatch_started", { workloads: [...options.workloads], prefix: queues.prefix });
    },
    stopIntake,
    async close() {
      await stopIntake();
      await queues.close();
    },
    async queueAgesMs() {
      const snapshot = await queues.snapshot();
      const out: Partial<Record<CommWorkload, number>> = {};
      for (const [workload, item] of Object.entries(snapshot) as Array<[CommWorkload, { oldestWaitingMs: number | null }]>) {
        out[workload] = item.oldestWaitingMs ?? 0;
      }
      return out;
    },
  });
}
