import type { Logger } from "../log";
import type { AlertEmitter } from "./alerts";
import { computeBudget, type Budget, type LimitClass } from "./budget";
import type { QuotaMonitor, QuotaReading } from "./quota";
import type { LimiterSettings } from "./settings";
import { minuteOf, type LimiterStore, type MinuteCount } from "./store";
import { sumUsage, type UsageRebuildSource } from "./usage-rebuild";

// The distributed rate limiter (p1-2 Task P1-2.8; PROPOSED quota behaviour in the P1_PLAN
// amendment block; every threshold is a setting, see settings.ts).
//
// Normal mode: the Lua token bucket and rolling 24 h counter in the comm Redis (store.ts / lua.ts)
// decide. Failure behaviour:
//   - no known quota / sending disabled / zero capacity → nothing sends (blocked NO_SAFE_CAPACITY), alert;
//   - comm Redis emptied → REBUILD_REQUIRED → usage rebuilt from comm.attempt, seeded, then acquire
//     retried; if the rebuild fails nothing sends, alert;
//   - comm Redis unavailable → non-auth blocked (fail closed); auth continues on a local bucket of
//     COMM_REDIS_DOWN_AUTH_RATE (1/s, capped by the effective quota rate) with a local daily guard
//     (baseline = last rolling total seen in Redis, or the comm.attempt count, plus local sends;
//     never above the effective daily limit); logged and alerted. Local sends are added to the Redis
//     counter when it comes back (or covered by the rebuild if it came back empty);
//   - stale quota → QuotaMonitor applies the factor; AWS lowering the quota → the next budget uses it.

export type AcquireDecision =
  | Readonly<{ kind: "granted"; mode: "redis" | "local"; source: LimitClass; budget: Budget }>
  | Readonly<{ kind: "wait"; waitMs: number }>
  | Readonly<{
      kind: "blocked";
      reason: "QUOTA_EXHAUSTED" | "NO_SAFE_CAPACITY" | "REDIS_UNAVAILABLE" | "REBUILD_PENDING";
      retryAfterMs: number;
    }>;

export type LimiterStatus = Readonly<{
  mode: "redis" | "local";
  budget: Budget | null;
  lastTotal: number | null;
  quotaStale: boolean;
  quotaAgeMs: number | null;
  sharedBlockedReason: string | null;
  lastTotalAgeMs: number | null;
}>;

export type RateLimiter = Readonly<{
  acquire(cls: LimitClass, recipients?: number): Promise<AcquireDecision>;
  /** Cheap pre-check for the claim loop: false when a claim for this class could not be sent soon. */
  admissible(cls: LimitClass): boolean;
  /** Rebuilds usage from comm.attempt if the marker is missing. true when usage is seeded. */
  ensureRebuilt(): Promise<boolean>;
  /** Loads persisted quota, reads GetAccount once, rebuilds usage if needed. */
  start(): Promise<void>;
  stop(): void;
  status(): LimiterStatus;
}>;

const USAGE_ALERT_EVERY_MS = 5_000;
const EXHAUSTED_HOLD_MS = 30_000;

export function createRateLimiter(options: {
  store: LimiterStore;
  quota: QuotaMonitor;
  rebuild: UsageRebuildSource;
  alerts: AlertEmitter;
  settings: LimiterSettings;
  log: Logger;
  now?: () => number;
}): RateLimiter {
  const { store, quota, rebuild, alerts, settings, log } = options;
  const now = options.now ?? (() => Date.now());

  let redisDown = false;
  let lastTotal: number | null = null;
  let lastTotalAt = 0;
  let lastUsageAlertAt = 0;
  const exhaustedUntil: Record<LimitClass, number> = { auth: 0, shared: 0 };
  let rebuilding: Promise<boolean> | null = null;
  let lastBudget: Budget | null = null;

  // Local fallback (Redis unavailable): auth only.
  const local = { tokens: 1, ts: 0, baseline: null as number | null, sentSinceBaseline: 0 };
  const pending = new Map<number, number>();

  const usageAlert = async (total: number, budget: Budget, force = false) => {
    const t = now();
    if (!force && t - lastUsageAlertAt < USAGE_ALERT_EVERY_MS) return;
    lastUsageAlertAt = t;
    await alerts.usage(total, budget.daily, t);
  };

  const markUp = (total: number | null) => {
    if (redisDown) {
      redisDown = false;
      log.info("limiter_redis_recovered", {});
      alerts.operational("COMM_LIMITER_REDIS_RECOVERED", "info", {}, now());
      local.baseline = null;
      local.sentSinceBaseline = 0;
    }
    if (total !== null) {
      lastTotal = total;
      lastTotalAt = now();
    }
  };

  const markDown = (error: unknown) => {
    if (!redisDown) {
      redisDown = true;
      log.error("limiter_redis_unavailable", { err: error, note: "non-auth stopped; auth on local budget" });
    }
    alerts.operational("COMM_LIMITER_REDIS_UNAVAILABLE", "critical", { localAuthRate: settings.redisDownAuthRate }, now());
  };

  const doRebuild = async (): Promise<boolean> => {
    const t = now();
    let buckets: MinuteCount[];
    try {
      buckets = await rebuild.recentUsage(t);
    } catch (error) {
      log.error("usage_rebuild_failed", { stage: "sql", err: error });
      alerts.operational("COMM_USAGE_REBUILD_FAILED", "critical", { stage: "sql" }, t);
      return false;
    }
    try {
      const result = await store.seed(t, buckets);
      if (result.status === "SEEDED") {
        // Local fallback sends already have comm.attempt rows, so the rebuild counted them.
        pending.clear();
        log.warn("usage_rebuilt", { total: result.total, minutes: buckets.length });
        alerts.operational("COMM_USAGE_REBUILT", "warning", { total: result.total }, t);
      }
      markUp(result.total);
      return true;
    } catch (error) {
      markDown(error);
      return false;
    }
  };

  const ensureRebuilt = (): Promise<boolean> => {
    rebuilding ??= doRebuild().finally(() => {
      rebuilding = null;
    });
    return rebuilding;
  };

  const flushPending = async (): Promise<void> => {
    if (!pending.size) return;
    const buckets = [...pending.entries()].map(([minute, count]) => ({ minute, count }));
    const total = await store.addUsage(now(), buckets);
    if (total === null) return; // marker missing: the rebuild will count them from comm.attempt
    pending.clear();
    markUp(total);
  };

  const localAcquire = async (budget: Budget, recipients: number): Promise<AcquireDecision> => {
    const t = now();
    const rate = Math.min(settings.redisDownAuthRate, budget.rate);
    if (!(rate > 0)) return { kind: "blocked", reason: "REDIS_UNAVAILABLE", retryAfterMs: 1_000 };
    if (local.baseline === null) {
      if (lastTotal !== null) {
        local.baseline = lastTotal;
      } else {
        try {
          local.baseline = sumUsage(await rebuild.recentUsage(t));
        } catch (error) {
          log.error("local_baseline_failed", { err: error });
          alerts.operational("COMM_NO_SAFE_CAPACITY", "critical", { reason: "REDIS_AND_SQL_UNAVAILABLE" }, t);
          return { kind: "blocked", reason: "NO_SAFE_CAPACITY", retryAfterMs: 5_000 };
        }
      }
      local.sentSinceBaseline = 0;
      local.tokens = 1;
      local.ts = t;
    }
    if (local.baseline + local.sentSinceBaseline + recipients > budget.daily) {
      alerts.operational("COMM_NO_SAFE_CAPACITY", "critical", { reason: "LOCAL_DAILY_LIMIT" }, t);
      return { kind: "blocked", reason: "QUOTA_EXHAUSTED", retryAfterMs: 60_000 };
    }
    const cap = 1;
    if (t > local.ts) {
      local.tokens = Math.min(cap, local.tokens + ((t - local.ts) / 1000) * rate);
      local.ts = t;
    }
    const need = Math.min(recipients, cap);
    if (local.tokens < need) return { kind: "wait", waitMs: Math.max(1, Math.ceil(((need - local.tokens) / rate) * 1000)) };
    local.tokens -= recipients;
    local.sentSinceBaseline += recipients;
    const minute = minuteOf(t);
    pending.set(minute, (pending.get(minute) ?? 0) + recipients);
    return { kind: "granted", mode: "local", source: "auth", budget };
  };

  const acquire = async (cls: LimitClass, recipients = 1): Promise<AcquireDecision> => {
    const effective = quota.effective();
    const budget = effective ? computeBudget(effective.limits, effective.factor, settings) : null;
    lastBudget = budget;
    if (!budget) {
      alerts.operational("COMM_NO_SAFE_CAPACITY", "critical", { reason: quota.unavailableReason() ?? "ZERO_CAPACITY" }, now());
      return { kind: "blocked", reason: "NO_SAFE_CAPACITY", retryAfterMs: 5_000 };
    }
    for (let round = 0; round < 2; round += 1) {
      let reply;
      try {
        await flushPending();
        reply = await store.acquire({ nowMs: now(), cls, recipients, budget, authPriorityHoldMs: settings.authPriorityHoldMs });
      } catch (error) {
        markDown(error);
        if (cls !== "auth") return { kind: "blocked", reason: "REDIS_UNAVAILABLE", retryAfterMs: 1_000 };
        return localAcquire(budget, recipients);
      }
      switch (reply.status) {
        case "GRANTED":
          markUp(reply.total);
          exhaustedUntil[cls] = 0;
          await usageAlert(reply.total, budget);
          return { kind: "granted", mode: "redis", source: reply.source, budget };
        case "WAIT":
          markUp(reply.total);
          return { kind: "wait", waitMs: reply.waitMs };
        case "QUOTA_EXHAUSTED":
          markUp(reply.total);
          exhaustedUntil[cls] = now() + EXHAUSTED_HOLD_MS;
          await usageAlert(reply.total, budget, true);
          if (cls === "auth") alerts.operational("COMM_NO_SAFE_CAPACITY", "critical", { reason: "DAILY_QUOTA_EXHAUSTED", used: reply.total, dailyLimit: budget.daily }, now());
          return { kind: "blocked", reason: "QUOTA_EXHAUSTED", retryAfterMs: EXHAUSTED_HOLD_MS };
        case "NO_CAPACITY":
          markUp(null);
          alerts.operational("COMM_NO_SAFE_CAPACITY", "critical", { reason: "ZERO_RATE", cls }, now(), cls);
          return { kind: "blocked", reason: "NO_SAFE_CAPACITY", retryAfterMs: 5_000 };
        case "REBUILD_REQUIRED":
          if (!(await ensureRebuilt())) return { kind: "blocked", reason: "REBUILD_PENDING", retryAfterMs: 5_000 };
          continue;
      }
    }
    return { kind: "blocked", reason: "REBUILD_PENDING", retryAfterMs: 5_000 };
  };

  const onReading = async (reading: QuotaReading) => {
    if (reading.sentLast24Hours === null || !(reading.sentLast24Hours >= 0)) return;
    try {
      const total = await store.topUp(now(), reading.sentLast24Hours);
      if (total !== null) markUp(total);
    } catch (error) {
      markDown(error);
    }
  };
  quota.onReading(onReading);

  return Object.freeze({
    acquire,
    admissible(cls: LimitClass) {
      if (cls !== "auth" && redisDown) return false;
      if (exhaustedUntil[cls] > now()) return false;
      if (!quota.effective()) return false;
      return true;
    },
    ensureRebuilt,
    async start() {
      await quota.loadPersisted();
      await quota.refresh();
      quota.start();
      try {
        if ((await store.usage(now())) === null) await ensureRebuilt();
        else markUp(await store.usage(now()));
      } catch (error) {
        markDown(error);
      }
    },
    stop() {
      quota.stop();
    },
    status() {
      const effective = quota.lastKnown();
      return Object.freeze({
        mode: redisDown ? ("local" as const) : ("redis" as const),
        budget: lastBudget,
        lastTotal,
        quotaStale: effective ? now() - effective.readAt > settings.quotaStaleAfterMs : true,
        quotaAgeMs: effective ? now() - effective.readAt : null,
        sharedBlockedReason: redisDown ? "REDIS_UNAVAILABLE" : exhaustedUntil.shared > now() ? "QUOTA_EXHAUSTED" : null,
        lastTotalAgeMs: lastTotal === null ? null : now() - lastTotalAt,
      });
    },
  });
}
