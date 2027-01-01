import type { Job } from "bullmq";

// OPS-07 (January 2027 audit): how the worker stops. It takes no new job from the moment it is asked to stop,
// waits for the running ones, and names those it has to leave: BullMQ starts them again from the beginning in the
// next worker. Both waits together fit inside the worker's `stop_grace_period` in deploy/vps/docker-compose.yml
// (tests/stop-times.test.ts).
export const WORKER_JOB_WAIT_MS = 100_000;
/** What comes after the jobs: closing the queues, the last counts, the error reports. */
export const WORKER_CLEANUP_WAIT_MS = 10_000;

type RunningJob = { queue: string; job: string; jobId: string };
export type RunningJobs = ReturnType<typeof createRunningJobs>;

/** Knows which jobs are running now: by queue, name and id, never their data. */
export function createRunningJobs() {
  const running = new Set<RunningJob>();
  return {
    watch: (queue: string, run: (job: Job) => Promise<unknown>) => async (job: Job) => {
      const entry = { queue, job: job.name, jobId: job.id ?? "unknown" };
      running.add(entry);
      try {
        return await run(job);
      } finally {
        running.delete(entry);
      }
    },
    list: () => [...running],
  };
}

/** Settles when every worker has closed or `waitMs` is over. deploy.sh reads the worker.stopped line. */
export async function stopWorkers(options: {
  workers: { close: () => Promise<unknown> }[];
  running: RunningJobs;
  waitMs?: number;
  log?: (line: string) => void;
}) {
  const { workers, running, waitMs = WORKER_JOB_WAIT_MS, log = (line) => console.log(line) } = options;
  const write = (level: "info" | "warn", msg: string, fields: object) => log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));
  // close() stops taking jobs at once; what it returns waits for the running ones.
  const closed = Promise.allSettled(workers.map((worker) => worker.close()));
  const atStop = running.list().length;
  write("info", "worker.stopping", { running: atStop });
  await settledWithin(closed, waitMs);
  const unfinished = running.list();
  for (const job of unfinished) write("warn", "worker.job_cut", job);
  write("info", "worker.stopped", { running: atStop, unfinished: unfinished.length });
}

export async function settledWithin(work: Promise<unknown>, waitMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work.catch(() => undefined), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
}
