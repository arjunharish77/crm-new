import type { Logger } from "../log";
import { isSesAccountPauseCode } from "./errors";

// WP-3P F7 (docs/communications-p3/reports/WP-3P-FIXES-REPORT.md): after an SES ACCOUNT-level pause
// (SendingPausedException / AccountSuspendedException), each SES adapter latches itself paused and refuses
// every send locally. Before this, only resume() or a restart cleared the latch, and nothing called resume().
//
// The watch:
//   - while an adapter is latched on an account-pause code, or the quota monitor reports SENDING_DISABLED,
//     it asks the quota monitor for a fresh SES GetAccount every `probeMs` (default 10 s) instead of waiting
//     for the 5-minute quota refresh;
//   - on a GetAccount reading with SendingEnabled = true it resumes the adapters latched on an account-pause
//     code (CONFIGURATION latches are never cleared here: an operator fixes those and restarts);
//   - if an adapter latches again soon after an automatic resume (SES still refusing while GetAccount says
//     enabled), the next automatic resume waits twice as long (10 s, 20 s, ... at most 5 min).
// Safety: resume() only clears the local latch. A held message was never accepted (SendingPausedException is
// SES refusing the request; a latched adapter makes no call), so offering it again cannot duplicate a send; it
// goes through the normal claim, attempt fence and attempt row. UNKNOWN_ACCEPTANCE messages are not touched.

export type PausableAdapter = Readonly<{ name: string; pausedReason(): string | null; resume(): void }>;
export type PauseWatchQuota = Readonly<{
  refresh(): Promise<boolean>;
  unavailableReason(): string | null;
  onReading(listener: (reading: { sendingEnabled?: boolean }) => void | Promise<void>): void;
}>;

export const ACCOUNT_PAUSE_PROBE_MS = 10_000;
const RESUME_BACKOFF_MAX_MS = 5 * 60_000;
/** A latch within this long after an automatic resume counts as "SES still refusing". */
const RELATCH_WINDOW_MS = 5 * 60_000;

export type AccountPauseWatch = Readonly<{
  /** One probe: refresh GetAccount when an account pause is latched or sending is disabled. */
  tick(): Promise<void>;
  start(): void;
  stop(): void;
  /** For readiness / tests: adapters latched on an account-pause code. */
  latched(): string[];
}>;

export function createAccountPauseWatch(options: {
  quota: PauseWatchQuota;
  adapters: ReadonlyArray<PausableAdapter | null | undefined>;
  log: Logger;
  probeMs?: number;
  now?: () => number;
}): AccountPauseWatch {
  const { quota, log } = options;
  const adapters = options.adapters.filter((adapter): adapter is PausableAdapter => !!adapter);
  const probeMs = options.probeMs ?? ACCOUNT_PAUSE_PROBE_MS;
  const now = options.now ?? (() => Date.now());
  let timer: NodeJS.Timeout | null = null;
  let lastResumeAt = Number.NEGATIVE_INFINITY;
  let relatches = 0;
  let nextResumeAt = Number.NEGATIVE_INFINITY;

  const latched = () => adapters.filter(adapter => isSesAccountPauseCode(adapter.pausedReason())).map(adapter => adapter.name);

  quota.onReading(reading => {
    if (reading.sendingEnabled !== true) return;
    const waiting = adapters.filter(adapter => isSesAccountPauseCode(adapter.pausedReason()));
    if (!waiting.length) return;
    const t = now();
    if (t < nextResumeAt) return;
    relatches = t - lastResumeAt < RELATCH_WINDOW_MS ? relatches + 1 : 0;
    lastResumeAt = t;
    nextResumeAt = t + Math.min(RESUME_BACKOFF_MAX_MS, probeMs * 2 ** relatches);
    for (const adapter of waiting) {
      const previous = adapter.pausedReason();
      adapter.resume();
      log.warn("ses_sender_auto_resumed", { adapter: adapter.name, previous, relatches });
    }
  });

  const tick = async () => {
    if (!latched().length && quota.unavailableReason() !== "SENDING_DISABLED") return;
    await quota.refresh().catch(() => false);
  };

  return Object.freeze({
    tick,
    latched,
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), probeMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  });
}
