import type { Logger } from "../log";
import type { AlertEmitter } from "./alerts";
import type { QuotaLimits } from "./budget";
import type { LimiterSettings } from "./settings";
import type { LimiterStore, PersistedQuota } from "./store";

// SES quota refresher (PROPOSED behaviour, P1_PLAN amendment block):
//   - limits come from SES GetAccount (SendQuota.MaxSendRate, Max24HourSend), refreshed every 5 min;
//   - a failed read keeps the last known values for 15 min, then uses 50 % of them; alert after
//     60 min without a good read; the effective limit is never above the last known limit;
//   - no known limits at all (never read, nothing persisted) → no safe capacity: nothing sends;
//   - SendingEnabled = false → no safe capacity;
//   - a lower quota than before → alert (info) and the next acquire uses it (reserves recomputed,
//     non-auth paused until usage is back under the new non-auth cap).
// The last good reading is persisted in the comm Redis so a restarted sender with a failing
// GetAccount still has it (its age keeps counting from the original read).
//
// The source is an interface: the coordinator wraps WP-7's `SesAdapter.accountStatus()`.

export type QuotaReading = Readonly<{
  maxSendRate: number;
  max24HourSend: number;
  /** SES SentLast24Hours: used to raise (never lower) the rolling counter. */
  sentLast24Hours: number | null;
  sendingEnabled?: boolean;
}>;

/** Reads the provider quota. Throws (or rejects) when the read failed. */
export interface QuotaSource {
  read(): Promise<QuotaReading>;
}

export type EffectiveQuota = Readonly<{
  limits: QuotaLimits;
  factor: number;
  readAt: number;
  ageMs: number;
  stale: boolean;
}>;

export type QuotaMonitor = Readonly<{
  refresh(): Promise<boolean>;
  loadPersisted(): Promise<void>;
  /** The limits to enforce now, or null when there is no safe capacity. */
  effective(): EffectiveQuota | null;
  /** Why effective() is null (for logs and alerts). */
  unavailableReason(): "QUOTA_UNKNOWN" | "SENDING_DISABLED" | null;
  onReading(listener: (reading: QuotaReading) => void | Promise<void>): void;
  lastKnown(): PersistedQuota | null;
  start(): void;
  stop(): void;
}>;

function valid(reading: QuotaReading | null | undefined): reading is QuotaReading {
  return (
    !!reading &&
    Number.isFinite(reading.maxSendRate) &&
    reading.maxSendRate > 0 &&
    Number.isFinite(reading.max24HourSend) &&
    reading.max24HourSend > 0
  );
}

export function createQuotaMonitor(options: {
  source: QuotaSource;
  store: LimiterStore | null;
  settings: LimiterSettings;
  alerts: AlertEmitter;
  log: Logger;
  now?: () => number;
}): QuotaMonitor {
  const { source, store, settings, alerts, log } = options;
  const now = options.now ?? (() => Date.now());
  let known: PersistedQuota | null = null;
  let sendingEnabled = true;
  let timer: NodeJS.Timeout | null = null;
  let refreshing: Promise<boolean> | null = null;
  const listeners: Array<(reading: QuotaReading) => void | Promise<void>> = [];

  const adopt = (quota: PersistedQuota) => {
    if (known && quota.readAt <= known.readAt) return;
    known = Object.freeze({ ...quota });
  };

  const doRefresh = async (): Promise<boolean> => {
    let reading: QuotaReading;
    try {
      reading = await source.read();
    } catch (error) {
      log.warn("quota_refresh_failed", { err: error, lastReadAgeMs: known ? now() - known.readAt : null });
      return false;
    }
    if (!valid(reading)) {
      log.warn("quota_refresh_invalid", { note: "GetAccount returned no usable SendQuota" });
      return false;
    }
    const t = now();
    const previous = known;
    sendingEnabled = reading.sendingEnabled !== false;
    known = Object.freeze({ maxSendRate: reading.maxSendRate, max24HourSend: reading.max24HourSend, readAt: t });
    if (previous && (reading.maxSendRate < previous.maxSendRate || reading.max24HourSend < previous.max24HourSend)) {
      log.warn("quota_lowered", { maxSendRate: reading.maxSendRate, max24HourSend: reading.max24HourSend, previousRate: previous.maxSendRate, previousDaily: previous.max24HourSend });
      alerts.operational("COMM_QUOTA_LOWERED", "warning", {
        maxSendRate: reading.maxSendRate,
        max24HourSend: reading.max24HourSend,
        previousMaxSendRate: previous.maxSendRate,
        previousMax24HourSend: previous.max24HourSend,
      }, t);
    }
    if (store) {
      try {
        await store.writeQuota(known);
      } catch {
        // Redis unavailable: the in-memory copy still applies.
      }
    }
    for (const listener of listeners) {
      try {
        await listener(reading);
      } catch (error) {
        log.warn("quota_listener_failed", { err: error });
      }
    }
    return true;
  };

  const refresh = (): Promise<boolean> => {
    refreshing ??= doRefresh().finally(() => {
      refreshing = null;
    });
    return refreshing;
  };

  return Object.freeze({
    refresh,
    async loadPersisted() {
      if (!store) return;
      try {
        const persisted = await store.readQuota();
        if (persisted) adopt(persisted);
      } catch {
        // Redis unavailable at start: GetAccount alone decides.
      }
    },
    effective() {
      const t = now();
      if (!known) {
        alerts.operational("COMM_QUOTA_UNKNOWN", "critical", { note: "no SES quota has been read; nothing sends" }, t);
        return null;
      }
      if (!sendingEnabled) return null;
      const ageMs = Math.max(0, t - known.readAt);
      const stale = ageMs > settings.quotaStaleAfterMs;
      if (ageMs > settings.quotaStaleAlertAfterMs) {
        alerts.operational("COMM_QUOTA_STALE", "warning", { ageMinutes: Math.floor(ageMs / 60_000), factor: settings.quotaStaleFactor }, t);
      }
      return Object.freeze({
        limits: { maxSendRate: known.maxSendRate, max24HourSend: known.max24HourSend },
        factor: stale ? settings.quotaStaleFactor : 1,
        readAt: known.readAt,
        ageMs,
        stale,
      });
    },
    unavailableReason() {
      if (!known) return "QUOTA_UNKNOWN";
      if (!sendingEnabled) return "SENDING_DISABLED";
      return null;
    },
    onReading(listener) {
      listeners.push(listener);
    },
    lastKnown: () => known,
    start() {
      if (timer) return;
      timer = setInterval(() => void refresh(), settings.quotaRefreshMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  });
}
