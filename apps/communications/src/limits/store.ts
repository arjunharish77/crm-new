import type { Budget, LimitClass } from "./budget";

// The limiter's shared state (P1_PLAN amendment, "Simultaneous restarts": state lives in the comm
// Redis as an atomic Lua token bucket plus rolling 24 h counters). Two implementations keep the same
// algorithm: RedisLimiterStore (redis-store.ts, Lua, production) and MemoryLimiterStore
// (memory-store.ts, tests and the performance harness). tests/communications-service/limits/
// store-conformance.test.ts runs one scenario list against both.
//
// Rolling 24 h usage is kept in minute buckets (field "m<epochMinute>" → recipients) with a running
// total. A minute bucket leaves the window only when the whole minute is older than 24 h, so the
// counter can be up to one minute longer than SES's window: it over-counts, never under-counts.
//
// The "rebuilt" marker: every send needs the marker. It is written only by `seed`, after usage was
// rebuilt from comm.attempt. If the comm Redis was emptied (restart without AOF, FLUSHALL, new
// volume), the marker is gone, every acquire answers REBUILD_REQUIRED, and nothing sends until the
// rebuild has run.

export const USAGE_WINDOW_MINUTES = 24 * 60;

export type MinuteCount = Readonly<{ minute: number; count: number }>;

export type AcquireArgs = Readonly<{
  nowMs: number;
  cls: LimitClass;
  recipients: number;
  budget: Budget;
  /** Auth priority hold: a waiting auth request makes shared requests yield for this long. */
  authPriorityHoldMs: number;
}>;

export type AcquireReply =
  | Readonly<{ status: "GRANTED"; source: LimitClass; total: number }>
  | Readonly<{ status: "WAIT"; waitMs: number; total: number }>
  | Readonly<{ status: "QUOTA_EXHAUSTED"; total: number }>
  | Readonly<{ status: "NO_CAPACITY" }>
  | Readonly<{ status: "REBUILD_REQUIRED" }>;

export type PersistedQuota = Readonly<{ maxSendRate: number; max24HourSend: number; readAt: number }>;

export type AlertStateEntry = { active: boolean; lastEmittedAt: number | null };
export type AlertState = Record<string, AlertStateEntry>;

export interface LimiterStore {
  /** Atomic: refill buckets, prune the window, check the daily caps, take tokens, count recipients. */
  acquire(args: AcquireArgs): Promise<AcquireReply>;
  /** Writes rebuilt usage and the marker once. "ALREADY" when another process seeded first. */
  seed(nowMs: number, buckets: readonly MinuteCount[]): Promise<Readonly<{ status: "SEEDED" | "ALREADY"; total: number }>>;
  /** Adds recipients counted elsewhere (local fallback sends). null: marker missing (rebuild first). */
  addUsage(nowMs: number, buckets: readonly MinuteCount[]): Promise<number | null>;
  /** Raises the counter to the provider's SentLast24Hours when that is higher. null: marker missing. */
  topUp(nowMs: number, providerSent: number): Promise<number | null>;
  /** Current rolling total, or null when the marker is missing. */
  usage(nowMs: number): Promise<number | null>;
  readQuota(): Promise<PersistedQuota | null>;
  writeQuota(quota: PersistedQuota): Promise<void>;
  readAlertState(): Promise<AlertState | null>;
  writeAlertState(state: AlertState): Promise<void>;
}

export function minuteOf(ms: number): number {
  return Math.floor(ms / 60_000);
}
