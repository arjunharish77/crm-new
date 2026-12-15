import { describe, expect, it } from "vitest";
import { createAlertEmitter, evaluateThresholds, type CommPlatformAlert } from "../../../apps/communications/src/limits/alerts";
import { MemoryLimiterStore } from "../../../apps/communications/src/limits/memory-store";
import { createQuotaMonitor, type QuotaReading } from "../../../apps/communications/src/limits/quota";
import { DEFAULT_LIMITER_SETTINGS as S } from "../../../apps/communications/src/limits/settings";
import { silentLog } from "../helpers";

const HOUR = 3_600_000;
const flush = () => new Promise(resolve => setImmediate(resolve));

function sink() {
  const alerts: CommPlatformAlert[] = [];
  return { alerts, sink: { emit: async (a: CommPlatformAlert) => void alerts.push(a) } };
}

describe("usage threshold alerts (70/85/95 %, one per threshold per rolling hour, clear below t − 5 %)", () => {
  it("emits once per threshold, holds between t − 5 and t, clears below", () => {
    let d = evaluateThresholds({}, 71, 0, S);
    expect(d.emit).toEqual([70]);
    d = evaluateThresholds(d.state, 72, 1_000, S);
    expect(d.emit).toEqual([]);
    d = evaluateThresholds(d.state, 66, 2_000, S); // 66 ≥ 65: still active
    expect(d.cleared).toEqual([]);
    d = evaluateThresholds(d.state, 64.9, 3_000, S);
    expect(d.cleared).toEqual([70]);
    // Re-crossing within the hour: active again but no second alert.
    d = evaluateThresholds(d.state, 75, 10_000, S);
    expect(d.emit).toEqual([]);
    expect(d.state.t70.active).toBe(true);
    // After the hour, a clear and re-cross alerts again.
    d = evaluateThresholds(d.state, 60, HOUR, S);
    d = evaluateThresholds(d.state, 71, HOUR + 1, S);
    expect(d.emit).toEqual([70]);
  });

  it("jumps straight to 96 % → three alerts with rising severity, persisted in the store", async () => {
    const { alerts, sink: s } = sink();
    const store = new MemoryLimiterStore();
    const emitter = createAlertEmitter({ sink: s, store, settings: S, log: silentLog().log });
    await emitter.usage(48_000, 50_000, 0);
    await flush();
    expect(alerts.map(a => [a.details.thresholdPct, a.severity])).toEqual([
      [70, "info"],
      [85, "warning"],
      [95, "critical"],
    ]);
    expect(alerts.every(a => a.sourceKind === "COMM_SERVICE" && !JSON.stringify(a).includes("@"))).toBe(true);
    // A new emitter (restart) reads the state from the store: no duplicate alerts.
    const again = createAlertEmitter({ sink: s, store, settings: S, log: silentLog().log });
    await again.usage(48_100, 50_000, 60_000);
    await flush();
    expect(alerts).toHaveLength(3);
  });

  it("operational alerts are deduplicated per code (and key) per hour", async () => {
    const { alerts, sink: s } = sink();
    const emitter = createAlertEmitter({ sink: s, store: null, settings: S, log: silentLog().log });
    expect(emitter.operational("COMM_LIMITER_REDIS_UNAVAILABLE", "critical", {}, 0)).toBe(true);
    expect(emitter.operational("COMM_LIMITER_REDIS_UNAVAILABLE", "critical", {}, HOUR - 1)).toBe(false);
    expect(emitter.operational("COMM_NO_SAFE_CAPACITY", "critical", {}, 10, "auth")).toBe(true);
    expect(emitter.operational("COMM_NO_SAFE_CAPACITY", "critical", {}, 10, "shared")).toBe(true);
    expect(emitter.operational("COMM_LIMITER_REDIS_UNAVAILABLE", "critical", {}, HOUR)).toBe(true);
    await flush();
    expect(alerts.map(a => a.dedupeKey)).toEqual(["COMM_LIMITER_REDIS_UNAVAILABLE", "COMM_NO_SAFE_CAPACITY:auth", "COMM_NO_SAFE_CAPACITY:shared", "COMM_LIMITER_REDIS_UNAVAILABLE"]);
  });
});

describe("quota monitor (GetAccount every 5 min; stale rules)", () => {
  function setup(readings: Array<QuotaReading | Error>) {
    let t = 1_000_000;
    const { alerts, sink: s } = sink();
    const store = new MemoryLimiterStore();
    const emitter = createAlertEmitter({ sink: s, store: null, settings: S, log: silentLog().log });
    const source = {
      read: async () => {
        const next = readings.shift();
        if (!next || next instanceof Error) throw next ?? new Error("no reading");
        return next;
      },
    };
    const monitor = createQuotaMonitor({ source, store, settings: S, alerts: emitter, log: silentLog().log, now: () => t });
    return { monitor, alerts, store, advance: (ms: number) => (t += ms), now: () => t };
  }
  const q = (maxSendRate: number, max24HourSend: number): QuotaReading => ({ maxSendRate, max24HourSend, sentLast24Hours: 0 });

  it("no reading → no safe capacity and a critical alert", async () => {
    const { monitor, alerts } = setup([new Error("AccessDenied")]);
    expect(await monitor.refresh()).toBe(false);
    expect(monitor.effective()).toBeNull();
    expect(monitor.unavailableReason()).toBe("QUOTA_UNKNOWN");
    await flush();
    expect(alerts.map(a => a.code)).toEqual(["COMM_QUOTA_UNKNOWN"]);
  });

  it("keeps last known for 15 min, then 50 %, alerts after 60 min, never above last known", async () => {
    const { monitor, alerts, advance } = setup([q(14, 50_000), new Error("x"), new Error("x"), new Error("x")]);
    await monitor.refresh();
    advance(14 * 60_000);
    await monitor.refresh();
    expect(monitor.effective()).toMatchObject({ factor: 1, stale: false, limits: { maxSendRate: 14, max24HourSend: 50_000 } });
    advance(2 * 60_000);
    await monitor.refresh();
    expect(monitor.effective()).toMatchObject({ factor: 0.5, stale: true });
    await flush();
    expect(alerts).toHaveLength(0);
    advance(45 * 60_000);
    await monitor.refresh();
    expect(monitor.effective()!.factor).toBe(0.5);
    await flush();
    expect(alerts.map(a => a.code)).toEqual(["COMM_QUOTA_STALE"]);
  });

  it("a lower quota is adopted at once with an alert; sending disabled → no capacity", async () => {
    const { monitor, alerts } = setup([q(14, 50_000), q(5, 10_000), { ...q(5, 10_000), sendingEnabled: false }]);
    await monitor.refresh();
    await monitor.refresh();
    expect(monitor.effective()!.limits).toEqual({ maxSendRate: 5, max24HourSend: 10_000 });
    await flush();
    expect(alerts.map(a => a.code)).toEqual(["COMM_QUOTA_LOWERED"]);
    await monitor.refresh();
    expect(monitor.effective()).toBeNull();
    expect(monitor.unavailableReason()).toBe("SENDING_DISABLED");
  });

  it("a restarted sender reuses the persisted reading with its original age", async () => {
    const first = setup([q(14, 50_000)]);
    await first.monitor.refresh();
    const persisted = await first.store.readQuota();
    expect(persisted).toMatchObject({ maxSendRate: 14, max24HourSend: 50_000 });
    let t = first.now() + 20 * 60_000;
    const emitter = createAlertEmitter({ sink: { emit: async () => {} }, store: null, settings: S, log: silentLog().log });
    const second = createQuotaMonitor({ source: { read: async () => Promise.reject(new Error("down")) }, store: first.store, settings: S, alerts: emitter, log: silentLog().log, now: () => t });
    await second.loadPersisted();
    await second.refresh();
    expect(second.effective()).toMatchObject({ factor: 0.5, stale: true });
    t += 1;
  });

  it("refuses an invalid reading (keeps the previous one)", async () => {
    const { monitor } = setup([q(14, 50_000), q(0, 0)]);
    await monitor.refresh();
    expect(await monitor.refresh()).toBe(false);
    expect(monitor.effective()!.limits.maxSendRate).toBe(14);
  });
});
