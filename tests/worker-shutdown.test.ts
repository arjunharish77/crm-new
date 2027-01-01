import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunningJobs, stopWorkers, type RunningJobs } from "@/lib/server/worker-shutdown";

// OPS-07 (January 2027 audit): a deploy gave running jobs 10 seconds and said nothing about the ones it cut.
type FakeJob = { id?: string; name: string; data?: unknown };
const pending = () => { let finish!: () => void; const done = new Promise<void>((resolve) => { finish = resolve; }); return { done, finish }; };

let lines: Record<string, unknown>[];
const log = (line: string) => { lines.push(JSON.parse(line)); };

beforeEach(() => { lines = []; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** One worker as BullMQ has it: close() takes no new job and settles when the running ones are done. */
function worker(process: ReturnType<RunningJobs["watch"]>) {
  const active = new Set<Promise<unknown>>();
  let closing = false;
  return {
    take(job: FakeJob) {
      if (closing) return false;
      const run = process(job as never).catch(() => undefined);
      active.add(run);
      return true;
    },
    close: async () => { closing = true; await Promise.all(active); },
  };
}

describe("stopping the worker", () => {
  it("takes no new job, waits for the running one and says how many were running", async () => {
    const running = createRunningJobs();
    const job = pending();
    const heavy = worker(running.watch("crm-heavy", () => job.done));
    heavy.take({ id: "7", name: "exports.process" });

    const stopped = stopWorkers({ workers: [heavy], running, waitMs: 100_000, log });
    expect(heavy.take({ id: "8", name: "exports.process" })).toBe(false);
    expect(lines[0]).toMatchObject({ msg: "worker.stopping", running: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lines).toHaveLength(1);
    job.finish();
    await stopped;
    expect(lines.at(-1)).toMatchObject({ msg: "worker.stopped", running: 1, unfinished: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("after the limit names the queue and id of each job still running, never its data", async () => {
    const running = createRunningJobs();
    const heavy = worker(running.watch("crm-heavy", () => pending().done));
    const ml = worker(running.watch("crm-ml", async () => "done"));
    heavy.take({ id: "7", name: "imports.process", data: { importJobId: "private-1", email: "someone@example.com" } });
    heavy.take({ id: "9", name: "exports.process", data: { exportRequestId: "private-2" } });
    ml.take({ id: "3", name: "scoring.recomputeRules" });
    await vi.advanceTimersByTimeAsync(0);

    const stopped = stopWorkers({ workers: [heavy, ml], running, waitMs: 100_000, log });
    await vi.advanceTimersByTimeAsync(99_999);
    expect(lines).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await stopped;
    expect(lines.slice(1)).toEqual([
      expect.objectContaining({ level: "warn", msg: "worker.job_cut", queue: "crm-heavy", job: "imports.process", jobId: "7" }),
      expect.objectContaining({ level: "warn", msg: "worker.job_cut", queue: "crm-heavy", job: "exports.process", jobId: "9" }),
      expect.objectContaining({ msg: "worker.stopped", running: 2, unfinished: 2 }),
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/private|example\.com/);
  });

  it("forgets a job that failed, and passes its error and result on", async () => {
    const running = createRunningJobs();
    await expect(running.watch("q", async () => { throw new Error("no"); })({ id: "1", name: "a" } as never)).rejects.toThrow("no");
    await expect(running.watch("q", async () => 5)({ id: "2", name: "a" } as never)).resolves.toBe(5);
    expect(running.list()).toEqual([]);
  });

  it("goes on when a worker can't be closed", async () => {
    await stopWorkers({ workers: [{ close: async () => { throw new Error("no Redis"); } }], running: createRunningJobs(), waitMs: 100, log });
    expect(lines.at(-1)).toMatchObject({ msg: "worker.stopped", running: 0, unfinished: 0 });
  });
});
