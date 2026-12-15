import type { Logger } from "../log";
import type { LimiterSettings } from "./settings";
import type { AlertState, LimiterStore } from "./store";

// Alert emitter (PROPOSED behaviour, P1_PLAN amendment): daily-usage alerts at 70/85/95 %, one per
// threshold per rolling hour, cleared below threshold − 5 %; operational alerts (Redis unavailable,
// stale quota, no safe capacity, quota lowered, rebuild failed, slow SES acceptance) one per code
// per rolling hour. Alerts go to a PlatformAlertSink. The CRM side is meant to turn them into in-app
// platform alerts through the A03 platform alert outbox (works while SES is down); that needs a new
// A03 source kind (A03 v1 accepts only USAGE_LIMIT/MODULE_TRIAL) and a delivery path from the
// service, both outside WP-6 (see WP-6-REPORT open questions). Until then the default sink logs.
//
// Alert payloads carry codes and numbers only: no recipient, no tenant, no content.

export type CommAlertCode =
  | "COMM_QUOTA_USAGE_THRESHOLD"
  | "COMM_QUOTA_USAGE_CLEARED"
  | "COMM_LIMITER_REDIS_UNAVAILABLE"
  | "COMM_LIMITER_REDIS_RECOVERED"
  | "COMM_QUOTA_STALE"
  | "COMM_QUOTA_UNKNOWN"
  | "COMM_QUOTA_LOWERED"
  | "COMM_NO_SAFE_CAPACITY"
  | "COMM_USAGE_REBUILT"
  | "COMM_USAGE_REBUILD_FAILED"
  | "COMM_SES_ACCEPTANCE_SLOW";

export type CommAlertSeverity = "info" | "warning" | "critical";

export type CommPlatformAlert = Readonly<{
  /** A03-style source kind proposed for the CRM contract. */
  sourceKind: "COMM_SERVICE";
  code: CommAlertCode;
  severity: CommAlertSeverity;
  /** Stable dedupe key (code plus threshold) the CRM can use as its idempotency key with the hour. */
  dedupeKey: string;
  observedAt: string;
  details: Readonly<Record<string, number | string | boolean | null>>;
}>;

/** Delivery path to the CRM's platform alerts. Implementations must not throw for transport errors. */
export interface PlatformAlertSink {
  emit(alert: CommPlatformAlert): Promise<void>;
}

export function logAlertSink(log: Logger): PlatformAlertSink {
  return {
    async emit(alert) {
      const line = { code: alert.code, dedupeKey: alert.dedupeKey, details: alert.details };
      if (alert.severity === "critical") log.error("platform_alert", line);
      else if (alert.severity === "warning") log.warn("platform_alert", line);
      else log.info("platform_alert", line);
    },
  };
}

export type ThresholdDecision = Readonly<{ state: AlertState; emit: number[]; cleared: number[] }>;

/**
 * Pure threshold state machine. For each threshold t (percent):
 *   - usage ≥ t, not active → active; emit unless one was emitted for t within the repeat window;
 *   - usage < t − margin, active → inactive (cleared). Between t − margin and t nothing changes.
 */
export function evaluateThresholds(previous: AlertState, usagePct: number, now: number, settings: LimiterSettings): ThresholdDecision {
  const state: AlertState = structuredClone(previous);
  const emit: number[] = [];
  const cleared: number[] = [];
  for (const t of settings.alertThresholdsPct) {
    const key = `t${t}`;
    const entry = state[key] ?? { active: false, lastEmittedAt: null };
    if (usagePct >= t && !entry.active) {
      entry.active = true;
      if (entry.lastEmittedAt === null || now - entry.lastEmittedAt >= settings.alertRepeatWindowMs) {
        entry.lastEmittedAt = now;
        emit.push(t);
      }
    } else if (usagePct < t - settings.alertClearMarginPct && entry.active) {
      entry.active = false;
      cleared.push(t);
    }
    state[key] = entry;
  }
  return { state, emit, cleared };
}

export type AlertEmitter = Readonly<{
  /** Daily usage against the effective daily limit. Persists state in the store when it can. */
  usage(total: number, daily: number, now: number): Promise<void>;
  /** An operational alert, one per code (+ key) per rolling window. Returns true when emitted. */
  operational(code: CommAlertCode, severity: CommAlertSeverity, details: Record<string, number | string | boolean | null>, now: number, key?: string): boolean;
}>;

export function createAlertEmitter(options: { sink: PlatformAlertSink; store: LimiterStore | null; settings: LimiterSettings; log: Logger }): AlertEmitter {
  const { sink, store, settings, log } = options;
  let local: AlertState = {};
  const lastOperational = new Map<string, number>();

  const send = (alert: CommPlatformAlert) => {
    void sink.emit(alert).catch(error => log.warn("platform_alert_sink_failed", { code: alert.code, err: error }));
  };

  return Object.freeze({
    async usage(total: number, daily: number, now: number) {
      if (!(daily > 0)) return;
      const pct = (100 * total) / daily;
      let previous = local;
      if (store) {
        try {
          previous = (await store.readAlertState()) ?? local;
        } catch {
          previous = local;
        }
      }
      const decision = evaluateThresholds(previous, pct, now, settings);
      local = decision.state;
      if (store && JSON.stringify(previous) !== JSON.stringify(decision.state)) {
        try {
          await store.writeAlertState(decision.state);
        } catch {
          // Redis unavailable: the in-memory state keeps the dedupe for this process.
        }
      }
      const observedAt = new Date(now).toISOString();
      for (const t of decision.emit) {
        send({
          sourceKind: "COMM_SERVICE",
          code: "COMM_QUOTA_USAGE_THRESHOLD",
          severity: t >= 95 ? "critical" : t >= 85 ? "warning" : "info",
          dedupeKey: `COMM_QUOTA_USAGE_THRESHOLD:${t}`,
          observedAt,
          details: { thresholdPct: t, usagePct: Math.round(pct * 10) / 10, used: total, dailyLimit: daily },
        });
      }
      for (const t of decision.cleared) {
        log.info("quota_threshold_cleared", { thresholdPct: t, usagePct: Math.round(pct * 10) / 10 });
      }
    },
    operational(code, severity, details, now, key) {
      const dedupeKey = key ? `${code}:${key}` : code;
      const last = lastOperational.get(dedupeKey);
      if (last !== undefined && now - last < settings.alertRepeatWindowMs) return false;
      lastOperational.set(dedupeKey, now);
      send({ sourceKind: "COMM_SERVICE", code, severity, dedupeKey, observedAt: new Date(now).toISOString(), details: { ...details } });
      return true;
    },
  });
}
