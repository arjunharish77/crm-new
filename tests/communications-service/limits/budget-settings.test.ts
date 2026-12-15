import { describe, expect, it } from "vitest";
import { computeBudget, limitClassFor } from "../../../apps/communications/src/limits/budget";
import {
  DEFAULT_LATENCY_TARGETS,
  DEFAULT_LIMITER_SETTINGS,
  LIMITER_SETTING_NAMES,
  loadLatencyTargets,
  loadLimiterSettings,
} from "../../../apps/communications/src/limits/settings";

const S = DEFAULT_LIMITER_SETTINGS;

describe("limiter budget (PROPOSED quota behaviour)", () => {
  it("reserves 3/s and 5,000/day for auth at today's 14/s and 50,000/day (LEDGER Q8 numbers)", () => {
    const b = computeBudget({ maxSendRate: 14, max24HourSend: 50_000 }, 1, S)!;
    expect(b.authRate).toBe(3);
    expect(b.sharedRate).toBe(11);
    expect(b.authDailyReserve).toBe(5_000);
    expect(b.nonAuthDailyCap).toBe(45_000);
    expect(b.authCapacity).toBe(3);
    expect(b.sharedCapacity).toBe(11);
  });

  it("uses ceil(max(1, 20 % × rate)) and recomputes from a lower or stale quota", () => {
    expect(computeBudget({ maxSendRate: 1, max24HourSend: 200 }, 1, S)).toMatchObject({ authRate: 1, sharedRate: 0, authDailyReserve: 20, nonAuthDailyCap: 180 });
    expect(computeBudget({ maxSendRate: 4, max24HourSend: 1000 }, 1, S)).toMatchObject({ authRate: 1, sharedRate: 3 });
    // Stale: 50 % of the last known values, never more.
    const stale = computeBudget({ maxSendRate: 14, max24HourSend: 50_000 }, 0.5, S)!;
    expect(stale).toMatchObject({ rate: 7, daily: 25_000, authRate: 2, sharedRate: 5, authDailyReserve: 2_500, nonAuthDailyCap: 22_500 });
    expect(computeBudget({ maxSendRate: 14, max24HourSend: 50_000 }, 7, S)!.rate).toBe(14); // factor capped at 1
  });

  it("has no safe capacity for unknown or zero limits", () => {
    expect(computeBudget(null, 1, S)).toBeNull();
    expect(computeBudget({ maxSendRate: 0, max24HourSend: 100 }, 1, S)).toBeNull();
    expect(computeBudget({ maxSendRate: 14, max24HourSend: 50_000 }, 0, S)).toBeNull();
  });

  it("classifies workloads: auth, shared, or none for events/provisioning", () => {
    expect(limitClassFor("auth")).toBe("auth");
    for (const w of ["interactive", "transactional", "campaign"]) expect(limitClassFor(w)).toBe("shared");
    expect(limitClassFor("events")).toBeNull();
    expect(limitClassFor("provisioning")).toBeNull();
  });
});

describe("limiter settings", () => {
  it("defaults are the proposed values", () => {
    const s = loadLimiterSettings({});
    expect(s).toEqual(DEFAULT_LIMITER_SETTINGS);
    expect(s.alertThresholdsPct).toEqual([70, 85, 95]);
    expect(s.quotaRefreshMs).toBe(300_000);
    expect(s.quotaStaleAfterMs).toBe(900_000);
    expect(s.quotaStaleAlertAfterMs).toBe(3_600_000);
    expect(loadLatencyTargets({})).toEqual(DEFAULT_LATENCY_TARGETS);
  });

  it("every threshold is configurable", () => {
    const s = loadLimiterSettings({
      [LIMITER_SETTING_NAMES.authReserveRateFraction]: "0.5",
      [LIMITER_SETTING_NAMES.authReserveDailyFraction]: "0.25",
      [LIMITER_SETTING_NAMES.alertThresholdsPct]: "90,50",
      [LIMITER_SETTING_NAMES.redisDownAuthRate]: "2",
    });
    expect(s.authReserveRateFraction).toBe(0.5);
    expect(s.authReserveDailyFraction).toBe(0.25);
    expect(s.alertThresholdsPct).toEqual([50, 90]);
    expect(s.redisDownAuthRate).toBe(2);
    expect(loadLatencyTargets({ COMM_TARGET_AUTH_QUEUE_WAIT_P95_MS: "1500" }).authQueueWaitP95Ms).toBe(1_500);
  });

  it("refuses invalid values by setting name only", () => {
    expect(() => loadLimiterSettings({ COMM_AUTH_RESERVED_RATE_FRACTION: "1.5" })).toThrow("SETTING_OUT_OF_RANGE: COMM_AUTH_RESERVED_RATE_FRACTION");
    expect(() => loadLimiterSettings({ COMM_QUOTA_ALERT_THRESHOLDS: "70,abc" })).toThrow("SETTING_INVALID: COMM_QUOTA_ALERT_THRESHOLDS");
    expect(() => loadLimiterSettings({ COMM_QUOTA_STALE_ALERT_AFTER_MS: "600000", COMM_QUOTA_STALE_AFTER_MS: "900000" })).toThrow("COMM_QUOTA_STALE_ALERT_AFTER_MS");
    expect(() => loadLimiterSettings({ COMM_LIMITS_KEY_PREFIX: "Bad Prefix" })).toThrow("COMM_LIMITS_KEY_PREFIX");
  });
});
