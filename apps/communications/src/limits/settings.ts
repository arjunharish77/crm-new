import { CommConfigError } from "../errors";

// WP-6 (p1-2 Task P1-2.8) limiter and latency settings.
//
// These defaults implement the quota behaviour and auth-email latency targets of the P1_PLAN amendment
// block, ACCEPTED by the owner on 2026-12-13 (with the auth priority hold). Each threshold is a
// setting; changing a value needs no code change.
//
// Settings are read through `text(env, NAME)` (the same pattern as ses/settings.ts). The names are
// listed in LIMITER_SETTING_NAMES so the coordinator can document them in
// deploy/vps/communications.env.example when wiring WP-6 into service.ts.

type Env = Record<string, string | undefined>;

export type LimiterSettings = Readonly<{
  /** Accepted 2026-12-13: auth reserve per second = ceil(max(authReserveMinRate, authReserveRateFraction × rate)). */
  authReserveMinRate: number;
  authReserveRateFraction: number;
  /** Accepted 2026-12-13: share of the rolling 24 h quota that only auth may use (10 %). */
  authReserveDailyFraction: number;
  /** Token bucket capacity in seconds of refill (burst). 1 s = at most one second of rate in a burst. */
  bucketCapacitySeconds: number;
  /**
   * Accepted 2026-12-13: while an auth request is waiting for a token, shared requests yield the shared bucket
   * for this long, so auth can actually borrow shared capacity under saturation (0 disables).
   */
  authPriorityHoldMs: number;
  /** Accepted 2026-12-13: GetAccount refresh period (5 min). */
  quotaRefreshMs: number;
  /** Accepted 2026-12-13: last known quota used unchanged for this long after the last good read (15 min). */
  quotaStaleAfterMs: number;
  /** Accepted 2026-12-13: factor applied to the last known quota once stale (50 %). Never above last known. */
  quotaStaleFactor: number;
  /** Accepted 2026-12-13: alert when the quota has not been read for this long (60 min). */
  quotaStaleAlertAfterMs: number;
  /** Accepted 2026-12-13: local auth budget while the comm Redis is unavailable (1 recipient/s, one sender). */
  redisDownAuthRate: number;
  /** Accepted 2026-12-13: daily-usage alert thresholds in percent (70/85/95). */
  alertThresholdsPct: readonly number[];
  /** Accepted 2026-12-13: an active threshold clears below threshold − this many percentage points (5). */
  alertClearMarginPct: number;
  /** Accepted 2026-12-13: at most one alert per threshold (and per operational code) per rolling window (1 h). */
  alertRepeatWindowMs: number;
  /** Key prefix in the comm Redis. */
  redisKeyPrefix: string;
}>;

export type LatencyTargets = Readonly<{
  /** Accepted 2026-12-13: intent → claim, normal load. */
  authQueueWaitP95Ms: number;
  authQueueWaitP99Ms: number;
  /** Accepted 2026-12-13: intent → claim while shared capacity is saturated. */
  authQueueWaitSaturatedP95Ms: number;
  /** Accepted 2026-12-13: claim → SES call. */
  authProcessingP95Ms: number;
  /** Accepted 2026-12-13: SES call → response. */
  sesAcceptanceP95Ms: number;
  /** Accepted 2026-12-13: alert when one SES call takes longer than this. */
  sesAcceptanceAlertMs: number;
  /** Accepted 2026-12-13: intent → SES accepted. */
  authEndToEndP95Ms: number;
  authEndToEndSaturatedP95Ms: number;
}>;

export const DEFAULT_LIMITER_SETTINGS: LimiterSettings = Object.freeze({
  authReserveMinRate: 1,
  authReserveRateFraction: 0.2,
  authReserveDailyFraction: 0.1,
  bucketCapacitySeconds: 1,
  authPriorityHoldMs: 250,
  quotaRefreshMs: 5 * 60_000,
  quotaStaleAfterMs: 15 * 60_000,
  quotaStaleFactor: 0.5,
  quotaStaleAlertAfterMs: 60 * 60_000,
  redisDownAuthRate: 1,
  alertThresholdsPct: Object.freeze([70, 85, 95]),
  alertClearMarginPct: 5,
  alertRepeatWindowMs: 60 * 60_000,
  redisKeyPrefix: "comm:limits",
});

export const DEFAULT_LATENCY_TARGETS: LatencyTargets = Object.freeze({
  authQueueWaitP95Ms: 2_000,
  authQueueWaitP99Ms: 5_000,
  authQueueWaitSaturatedP95Ms: 5_000,
  authProcessingP95Ms: 500,
  sesAcceptanceP95Ms: 1_500,
  sesAcceptanceAlertMs: 3_000,
  authEndToEndP95Ms: 5_000,
  authEndToEndSaturatedP95Ms: 10_000,
});

export const LIMITER_SETTING_NAMES = {
  authReserveMinRate: "COMM_AUTH_RESERVED_RATE",
  authReserveRateFraction: "COMM_AUTH_RESERVED_RATE_FRACTION",
  authReserveDailyFraction: "COMM_AUTH_RESERVED_DAILY_FRACTION",
  bucketCapacitySeconds: "COMM_RATE_BUCKET_SECONDS",
  authPriorityHoldMs: "COMM_AUTH_PRIORITY_HOLD_MS",
  quotaRefreshMs: "COMM_QUOTA_REFRESH_MS",
  quotaStaleAfterMs: "COMM_QUOTA_STALE_AFTER_MS",
  quotaStaleFactor: "COMM_QUOTA_STALE_FACTOR",
  quotaStaleAlertAfterMs: "COMM_QUOTA_STALE_ALERT_AFTER_MS",
  redisDownAuthRate: "COMM_REDIS_DOWN_AUTH_RATE",
  alertThresholdsPct: "COMM_QUOTA_ALERT_THRESHOLDS",
  alertClearMarginPct: "COMM_QUOTA_ALERT_CLEAR_MARGIN",
  alertRepeatWindowMs: "COMM_ALERT_REPEAT_WINDOW_MS",
  redisKeyPrefix: "COMM_LIMITS_KEY_PREFIX",
} as const satisfies Record<keyof LimiterSettings, string>;

export const LATENCY_TARGET_NAMES = {
  authQueueWaitP95Ms: "COMM_TARGET_AUTH_QUEUE_WAIT_P95_MS",
  authQueueWaitP99Ms: "COMM_TARGET_AUTH_QUEUE_WAIT_P99_MS",
  authQueueWaitSaturatedP95Ms: "COMM_TARGET_AUTH_QUEUE_WAIT_SATURATED_P95_MS",
  authProcessingP95Ms: "COMM_TARGET_AUTH_PROCESSING_P95_MS",
  sesAcceptanceP95Ms: "COMM_TARGET_SES_ACCEPTANCE_P95_MS",
  sesAcceptanceAlertMs: "COMM_SES_ACCEPTANCE_ALERT_MS",
  authEndToEndP95Ms: "COMM_TARGET_AUTH_END_TO_END_P95_MS",
  authEndToEndSaturatedP95Ms: "COMM_TARGET_AUTH_END_TO_END_SATURATED_P95_MS",
} as const satisfies Record<keyof LatencyTargets, string>;

function text(env: Env, name: string): string {
  return env[name]?.trim() ?? "";
}

function num(env: Env, name: string, fallback: number, min: number, max: number, integer = false): number {
  const value = text(env, name);
  if (!value) return fallback;
  if (!/^[0-9]+(\.[0-9]+)?$/.test(value)) throw new CommConfigError("SETTING_INVALID", name);
  const parsed = Number(value);
  if (integer && !Number.isInteger(parsed)) throw new CommConfigError("SETTING_INVALID", name);
  if (parsed < min || parsed > max) throw new CommConfigError("SETTING_OUT_OF_RANGE", name);
  return parsed;
}

function thresholds(env: Env, name: string, fallback: readonly number[]): readonly number[] {
  const value = text(env, name);
  if (!value) return fallback;
  const items = value.split(",").map(item => item.trim());
  if (!items.length || items.length > 10 || items.some(item => !/^[0-9]{1,2}$/.test(item))) throw new CommConfigError("SETTING_INVALID", name);
  const parsed = [...new Set(items.map(Number))].sort((a, b) => a - b);
  if (parsed.some(item => item < 1 || item > 99)) throw new CommConfigError("SETTING_OUT_OF_RANGE", name);
  return Object.freeze(parsed);
}

export function loadLimiterSettings(env: Env = process.env): LimiterSettings {
  const d = DEFAULT_LIMITER_SETTINGS;
  const n = LIMITER_SETTING_NAMES;
  const prefix = text(env, n.redisKeyPrefix) || d.redisKeyPrefix;
  if (!/^[a-z][a-z0-9:_-]{1,40}$/.test(prefix)) throw new CommConfigError("SETTING_INVALID", n.redisKeyPrefix);
  const settings: LimiterSettings = Object.freeze({
    authReserveMinRate: num(env, n.authReserveMinRate, d.authReserveMinRate, 0, 1_000),
    authReserveRateFraction: num(env, n.authReserveRateFraction, d.authReserveRateFraction, 0, 1),
    authReserveDailyFraction: num(env, n.authReserveDailyFraction, d.authReserveDailyFraction, 0, 1),
    bucketCapacitySeconds: num(env, n.bucketCapacitySeconds, d.bucketCapacitySeconds, 0.1, 10),
    authPriorityHoldMs: num(env, n.authPriorityHoldMs, d.authPriorityHoldMs, 0, 5_000, true),
    quotaRefreshMs: num(env, n.quotaRefreshMs, d.quotaRefreshMs, 10_000, 3_600_000, true),
    quotaStaleAfterMs: num(env, n.quotaStaleAfterMs, d.quotaStaleAfterMs, 60_000, 86_400_000, true),
    quotaStaleFactor: num(env, n.quotaStaleFactor, d.quotaStaleFactor, 0, 1),
    quotaStaleAlertAfterMs: num(env, n.quotaStaleAlertAfterMs, d.quotaStaleAlertAfterMs, 60_000, 86_400_000, true),
    redisDownAuthRate: num(env, n.redisDownAuthRate, d.redisDownAuthRate, 0, 100),
    alertThresholdsPct: thresholds(env, n.alertThresholdsPct, d.alertThresholdsPct),
    alertClearMarginPct: num(env, n.alertClearMarginPct, d.alertClearMarginPct, 0, 50),
    alertRepeatWindowMs: num(env, n.alertRepeatWindowMs, d.alertRepeatWindowMs, 60_000, 86_400_000, true),
    redisKeyPrefix: prefix,
  });
  if (settings.quotaStaleAlertAfterMs < settings.quotaStaleAfterMs) throw new CommConfigError("SETTING_INVALID", n.quotaStaleAlertAfterMs);
  return settings;
}

export function loadLatencyTargets(env: Env = process.env): LatencyTargets {
  const d = DEFAULT_LATENCY_TARGETS;
  const out = {} as Record<keyof LatencyTargets, number>;
  for (const key of Object.keys(d) as Array<keyof LatencyTargets>) {
    out[key] = num(env, LATENCY_TARGET_NAMES[key], d[key], 1, 600_000, true);
  }
  return Object.freeze(out);
}
