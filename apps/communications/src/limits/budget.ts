import type { LimiterSettings } from "./settings";

// Pure budget arithmetic (PROPOSED quota behaviour, P1_PLAN amendment block; decision Q8).
//
//   effective rate R  = last known MaxSendRate × factor   (factor 1, or the stale factor; never > 1)
//   effective daily D = last known Max24HourSend × factor
//   auth reserve rate = min(R, ceil(max(minRate, fraction × R)))        14/s  → 3/s
//   shared rate       = R − auth reserve rate                            14/s  → 11/s
//   auth daily reserve= min(D, ceil(dailyFraction × D))                  50,000 → 5,000
//   non-auth daily cap= D − auth daily reserve                           50,000 → 45,000
//
// Auth may draw from the shared bucket too (borrowing), so auth can use the whole rate R and the
// whole daily D. Non-auth can never use the auth reserve bucket and stops at the non-auth daily cap,
// which is measured against TOTAL usage (auth included), so the last 10 % of the day stays for auth.
// Recipients are counted, not API calls.

/** The workload classes the limiter knows. auth = the auth workload; shared = every other sending workload. */
export type LimitClass = "auth" | "shared";

export type QuotaLimits = Readonly<{ maxSendRate: number; max24HourSend: number }>;

export type Budget = Readonly<{
  /** Effective limits after the staleness factor. */
  rate: number;
  daily: number;
  authRate: number;
  sharedRate: number;
  authDailyReserve: number;
  nonAuthDailyCap: number;
  /** Bucket capacities (tokens), at least one recipient each. */
  authCapacity: number;
  sharedCapacity: number;
  factor: number;
}>;

/** Classifies a workload. events/provisioning never send, so they have no class (null). */
export function limitClassFor(workload: string): LimitClass | null {
  if (workload === "auth") return "auth";
  if (workload === "interactive" || workload === "transactional" || workload === "campaign") return "shared";
  return null;
}

/**
 * The budget for known limits and a factor in [0, 1]. Returns null when there is no safe capacity
 * (unknown or non-positive limits): nothing may send.
 */
export function computeBudget(limits: QuotaLimits | null, factor: number, settings: LimiterSettings): Budget | null {
  if (!limits) return null;
  const f = Math.min(1, Math.max(0, factor));
  const rate = limits.maxSendRate * f;
  const daily = Math.floor(limits.max24HourSend * f);
  if (!(rate > 0) || !(daily > 0) || !Number.isFinite(rate) || !Number.isFinite(daily)) return null;
  const authRate = Math.min(rate, Math.ceil(Math.max(settings.authReserveMinRate, settings.authReserveRateFraction * rate)));
  const sharedRate = Math.max(0, rate - authRate);
  const authDailyReserve = Math.min(daily, Math.ceil(settings.authReserveDailyFraction * daily));
  const nonAuthDailyCap = Math.max(0, daily - authDailyReserve);
  const cap = (r: number) => Math.max(1, r * settings.bucketCapacitySeconds);
  return Object.freeze({
    rate,
    daily,
    authRate,
    sharedRate,
    authDailyReserve,
    nonAuthDailyCap,
    authCapacity: cap(authRate),
    sharedCapacity: sharedRate > 0 ? cap(sharedRate) : 0,
    factor: f,
  });
}
