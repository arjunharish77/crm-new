import type { Logger } from "./log";

// Graceful drain (p1-1 Task P1-1.2). On SIGTERM/SIGINT:
//   1. stop intake immediately (sender: no new claims; events: no new SQS receives);
//   2. wait for in-flight work up to COMM_DRAIN_TIMEOUT_MS (below the Compose 60 s grace period);
//   3. close pools and the health server.
// Work still running at the timeout is abandoned, not completed or reported: its CRM lease (or the
// SQS visibility timeout) expires and the normal recovery path takes over. Shutdown never invents
// an outcome. Each role runs its own drain in its own container.

export type Shutdown = {
  /** true once shutdown has started; loops must not start new work. */
  isDraining(): boolean;
  /** Registers something that stops new work (called first, in registration order). */
  onStopIntake(name: string, stop: () => void | Promise<void>): void;
  /** Tracks a unit of in-flight work; shutdown waits for it up to the drain timeout. */
  track<T>(work: Promise<T>): Promise<T>;
  inFlight(): number;
  /** Registers a resource to close after the drain (closed in reverse order). */
  onClose(name: string, close: () => void | Promise<void>): void;
  shutdown(reason: string): Promise<ShutdownResult>;
  installSignalHandlers(proc?: Pick<NodeJS.Process, "once">, exit?: (code: number) => void): void;
};

export type ShutdownResult = Readonly<{ drained: boolean; abandoned: number }>;

const CLOSE_TIMEOUT_MS = 5_000;

function timeout(ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<"timeout">(resolve => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  return { promise, cancel: () => timer && clearTimeout(timer) };
}

export function createShutdown(options: { drainTimeoutMs: number; log: Logger }): Shutdown {
  const stoppers: Array<{ name: string; stop: () => void | Promise<void> }> = [];
  const closers: Array<{ name: string; close: () => void | Promise<void> }> = [];
  const work = new Set<Promise<unknown>>();
  let running: Promise<ShutdownResult> | null = null;

  const run = async (reason: string): Promise<ShutdownResult> => {
    options.log.info("shutdown_started", { reason, inFlight: work.size, drainTimeoutMs: options.drainTimeoutMs });
    for (const { name, stop } of stoppers) {
      try {
        await stop();
      } catch (error) {
        options.log.warn("intake_stop_failed", { component: name, err: error });
      }
    }
    let drained = true;
    if (work.size) {
      const limit = timeout(options.drainTimeoutMs);
      const settled = Promise.allSettled([...work]).then(() => "settled" as const);
      drained = (await Promise.race([settled, limit.promise])) === "settled";
      limit.cancel();
    }
    const abandoned = drained ? 0 : work.size;
    if (!drained) options.log.warn("drain_timeout", { abandoned, note: "left for lease/visibility expiry; no outcome recorded" });
    for (const { name, close } of [...closers].reverse()) {
      const limit = timeout(CLOSE_TIMEOUT_MS);
      try {
        const result = await Promise.race([Promise.resolve().then(close).then(() => "closed" as const), limit.promise]);
        if (result === "timeout") options.log.warn("close_timeout", { component: name });
      } catch (error) {
        options.log.warn("close_failed", { component: name, err: error });
      } finally {
        limit.cancel();
      }
    }
    options.log.info(drained ? "drained" : "stopped_with_abandoned_work", { abandoned });
    return Object.freeze({ drained, abandoned });
  };

  const api: Shutdown = {
    isDraining: () => running !== null,
    onStopIntake: (name, stop) => void stoppers.push({ name, stop }),
    onClose: (name, close) => void closers.push({ name, close }),
    inFlight: () => work.size,
    track<T>(promise: Promise<T>): Promise<T> {
      work.add(promise);
      const done = () => void work.delete(promise);
      promise.then(done, done);
      return promise;
    },
    shutdown(reason) {
      running ??= run(reason);
      return running;
    },
    installSignalHandlers(proc = process, exit = (code: number) => process.exit(code)) {
      for (const signal of ["SIGTERM", "SIGINT"] as const) {
        proc.once(signal, () => {
          // A second signal while draining exits at once.
          if (running) {
            exit(1);
            return;
          }
          proc.once(signal, () => exit(1));
          void api.shutdown(signal).then(result => exit(result.drained ? 0 : 1));
        });
      }
    },
  };
  return api;
}
