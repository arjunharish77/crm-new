import type { Logger } from "../log";
import type { CycleResult } from "./workload";

// The provisioner role's work loop: one cycle at a time (never overlapping), then a pause. With
// COMM_TENANT_PROVISIONING_ENABLED=false the coordinator does not start it at all (health only).
// stop() stops new cycles and waits for the current one; a job cut off by shutdown keeps its CRM
// lease until it expires and is then reclaimed with a new generation (the old report is refused).

export type ProvisionerLoop = { start(): void; stop(): Promise<void>; readonly running: boolean };

export function createProvisionerLoop(options: {
  intervalMs: number;
  runCycle: (shouldStop: () => boolean) => Promise<CycleResult>;
  log: Logger;
  /** Optional in-flight tracking for the shutdown drain (shutdown.ts). */
  track?: <T>(work: Promise<T>) => Promise<T>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}): ProvisionerLoop {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let stopped = true;
  let timer: unknown = null;
  let current: Promise<unknown> | null = null;

  const tick = () => {
    timer = null;
    if (stopped) return;
    const work = options
      .runCycle(() => stopped)
      .then(result => {
        if (result.claimed) options.log.info("provisioning_cycle", result);
      })
      .catch(error => {
        options.log.error("provisioning_cycle_failed", { error: error instanceof Error ? error.name : "unknown" });
      });
    current = options.track ? options.track(work) : work;
    void current.finally(() => {
      current = null;
      if (!stopped) timer = setTimer(tick, options.intervalMs);
    });
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      timer = setTimer(tick, 0);
    },
    async stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
      if (current) await current.catch(() => undefined);
    },
    get running() {
      return !stopped;
    },
  };
}
