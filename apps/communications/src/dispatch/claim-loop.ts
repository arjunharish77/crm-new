import type { CommClaimableWorkload } from "../../../../packages/communication-contracts/src/index";
import type { Logger } from "../log";
import type { ClaimJob } from "./pipeline";
import { CrmOperationError, type CrmOperations } from "./types";

// The claim loop for one enabled workload (p1-2 Task P1-2.7): claim a bounded batch from the CRM,
// enqueue one job per claim (job id = claim + generation, so a duplicate delivery is a no-op), and
// repeat. It does not claim when
//   - the workload's queue already holds `maxBacklog` jobs (claims must be sent well inside the 5 min
//     lease), or
//   - the limiter says this class cannot send soon (Redis down for non-auth, quota exhausted, no
//     safe capacity): claiming would only hold leases. The messages wait in SQL.
// A claim failure backs off exponentially with jitter (no tight loop).

export type ClaimLoopOptions = Readonly<{
  workload: CommClaimableWorkload;
  crm: Pick<CrmOperations, "claim">;
  enqueue: (jobs: readonly ClaimJob[]) => Promise<number>;
  backlog: () => Promise<number>;
  admissible: () => boolean;
  log: Logger;
  batchSize: number;
  maxBacklog: number;
  /** Pause after an empty claim. Auth polls faster (queue-wait target). */
  idleMs: number;
  errorBackoffMinMs?: number;
  errorBackoffMaxMs?: number;
  now?: () => number;
  random?: () => number;
}>;

export type ClaimLoop = Readonly<{
  /** Runs until stop(); resolves when the loop has exited. */
  run(): Promise<void>;
  /** One iteration; returns the pause before the next one (exported for tests). */
  tick(): Promise<number>;
  stop(): void;
  stopped(): boolean;
}>;

export function createClaimLoop(options: ClaimLoopOptions): ClaimLoop {
  const { workload, crm, log } = options;
  const now = options.now ?? (() => Date.now());
  const random = options.random ?? Math.random;
  const minBackoff = options.errorBackoffMinMs ?? 1_000;
  const maxBackoff = options.errorBackoffMaxMs ?? 30_000;
  let failures = 0;
  let isStopped = false;
  let wake: (() => void) | null = null;

  const pause = (ms: number) =>
    new Promise<void>(resolve => {
      if (isStopped) return resolve();
      const timer = setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(timer);
        wake = null;
        resolve();
      };
    });

  const tick = async (): Promise<number> => {
    if (!options.admissible()) return Math.max(options.idleMs, 1_000);
    let room: number;
    try {
      room = options.maxBacklog - (await options.backlog());
    } catch (error) {
      log.warn("dispatch_backlog_unavailable", { workload, err: error });
      return Math.max(options.idleMs, 1_000);
    }
    if (room <= 0) return Math.min(options.idleMs, 250);
    try {
      const claims = await crm.claim({ workload, batchSize: Math.min(options.batchSize, room) });
      failures = 0;
      if (!claims.length) return options.idleMs;
      const claimedAt = now();
      const added = await options.enqueue(claims.map(claim => ({ claim, claimedAt })));
      log.debug("dispatch_claimed", { workload, claimed: claims.length, enqueued: added });
      return 0;
    } catch (error) {
      failures += 1;
      const base = Math.min(maxBackoff, minBackoff * 2 ** Math.min(failures - 1, 10));
      const delay = Math.round(base / 2 + random() * (base / 2));
      log.warn("dispatch_claim_failed", { workload, code: error instanceof CrmOperationError ? error.code : "ERROR", failures, delayMs: delay });
      return delay;
    }
  };

  return Object.freeze({
    async run() {
      while (!isStopped) {
        const delay = await tick();
        if (isStopped) break;
        if (delay > 0) await pause(delay);
      }
    },
    tick,
    stop() {
      isStopped = true;
      wake?.();
    },
    stopped: () => isStopped,
  });
}
