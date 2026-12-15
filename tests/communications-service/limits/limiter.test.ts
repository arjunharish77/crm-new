import { describe, expect, it } from "vitest";
import { createAlertEmitter, type CommPlatformAlert } from "../../../apps/communications/src/limits/alerts";
import { createRateLimiter, type AcquireDecision } from "../../../apps/communications/src/limits/limiter";
import { MemoryLimiterStore } from "../../../apps/communications/src/limits/memory-store";
import { createQuotaMonitor, type QuotaReading } from "../../../apps/communications/src/limits/quota";
import { DEFAULT_LIMITER_SETTINGS as S } from "../../../apps/communications/src/limits/settings";
import type { MinuteCount } from "../../../apps/communications/src/limits/store";
import { silentLog } from "../helpers";

const T0 = Date.UTC(2026, 11, 13, 10, 0, 0);
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(options: { reading?: QuotaReading | null; rebuild?: MinuteCount[] | Error; store?: MemoryLimiterStore } = {}) {
  let t = T0;
  const now = () => t;
  const store = options.store ?? new MemoryLimiterStore();
  const alerts: CommPlatformAlert[] = [];
  const { log, lines } = silentLog();
  const emitter = createAlertEmitter({ sink: { emit: async a => void alerts.push(a) }, store, settings: S, log });
  let reading: QuotaReading | Error | null = options.reading === undefined ? { maxSendRate: 14, max24HourSend: 50_000, sentLast24Hours: 0 } : options.reading;
  const quota = createQuotaMonitor({
    source: {
      read: async () => {
        if (!reading || reading instanceof Error) throw reading ?? new Error("none");
        return reading;
      },
    },
    store,
    settings: S,
    alerts: emitter,
    log,
    now,
  });
  let rebuildCalls = 0;
  let rebuildResult = options.rebuild ?? [];
  const limiter = createRateLimiter({
    store,
    quota,
    rebuild: {
      recentUsage: async () => {
        rebuildCalls += 1;
        if (rebuildResult instanceof Error) throw rebuildResult;
        return rebuildResult;
      },
    },
    alerts: emitter,
    settings: S,
    log,
    now,
  });
  return {
    limiter,
    store,
    quota,
    alerts,
    lines,
    now,
    advance: (ms: number) => (t += ms),
    setReading: (r: QuotaReading | Error | null) => (reading = r),
    setRebuild: (r: MinuteCount[] | Error) => (rebuildResult = r),
    rebuildCalls: () => rebuildCalls,
  };
}

/** Simulates `seconds` of demand in 10 ms steps; returns grants per class. */
async function simulate(
  env: ReturnType<typeof setup>,
  seconds: number,
  demand: { auth: number; shared: number },
): Promise<{ auth: number; shared: number; authLocal: number }> {
  const out = { auth: 0, shared: 0, authLocal: 0 };
  const steps = seconds * 100;
  let authOwed = 0;
  for (let i = 0; i < steps; i += 1) {
    authOwed += demand.auth / 100;
    while (authOwed >= 1) {
      const d = await env.limiter.acquire("auth");
      if (d.kind === "granted") {
        out.auth += 1;
        if (d.mode === "local") out.authLocal += 1;
        authOwed -= 1;
      } else break;
    }
    for (let k = 0; k < demand.shared; k += 1) {
      const d = await env.limiter.acquire("shared");
      if (d.kind === "granted") out.shared += 1;
      else break;
    }
    env.advance(10);
  }
  return out;
}

describe("rate limiter", () => {
  it("reserves auth capacity while shared traffic saturates its bucket", async () => {
    const env = setup();
    await env.limiter.start();
    const r = await simulate(env, 10, { auth: 3, shared: 50 });
    // Auth demand of 3/s fully served; shared capped near 11/s (+ initial burst); total ≤ 14/s + bursts.
    expect(r.auth).toBeGreaterThanOrEqual(29);
    expect(r.shared).toBeLessThanOrEqual(11 * 10 + 11 + 1);
    expect(r.shared).toBeGreaterThanOrEqual(11 * 10 - 2);
    expect(r.auth + r.shared).toBeLessThanOrEqual(14 * 10 + 14 + 1);
  });

  it("auth borrows idle shared capacity beyond its reserve", async () => {
    const env = setup();
    await env.limiter.start();
    const r = await simulate(env, 5, { auth: 14, shared: 0 });
    expect(r.auth).toBeGreaterThanOrEqual(14 * 5 - 2);
  });

  it("non-auth stops at 90 % of the daily quota (total usage), auth continues", async () => {
    const env = setup({ rebuild: [{ minute: Math.floor(T0 / 60_000) - 100, count: 44_990 }] });
    await env.limiter.start();
    const r = await simulate(env, 3, { auth: 2, shared: 20 });
    expect(r.shared).toBe(10);
    expect(r.auth).toBeGreaterThanOrEqual(5);
    const blocked = (await env.limiter.acquire("shared")) as Extract<AcquireDecision, { kind: "blocked" }>;
    expect(blocked).toMatchObject({ kind: "blocked", reason: "QUOTA_EXHAUSTED" });
    expect(env.limiter.admissible("shared")).toBe(false);
    expect(env.limiter.admissible("auth")).toBe(true);
    await flush();
    expect(env.alerts.filter(a => a.code === "COMM_QUOTA_USAGE_THRESHOLD").map(a => a.details.thresholdPct)).toEqual([70, 85]);
  });

  it("rebuilds usage from comm.attempt before the first send and after Redis was emptied", async () => {
    const env = setup({ rebuild: [{ minute: Math.floor(T0 / 60_000) - 5, count: 40 }] });
    await env.limiter.start();
    expect(env.rebuildCalls()).toBe(1);
    expect(await env.store.usage(env.now())).toBe(40);
    env.store.flush(); // Redis emptied (also loses the persisted quota; the monitor keeps it in memory)
    env.setRebuild([{ minute: Math.floor(T0 / 60_000) - 5, count: 41 }]);
    const d = await env.limiter.acquire("shared");
    expect(d.kind).toBe("granted");
    expect(env.rebuildCalls()).toBe(2);
    expect(await env.store.usage(env.now())).toBe(42);
    await flush();
    expect(env.alerts.filter(a => a.code === "COMM_USAGE_REBUILT")).toHaveLength(1);
  });

  it("rebuild failure → nothing sends, critical alert", async () => {
    const env = setup({ rebuild: new Error("pg down") });
    await env.limiter.start();
    expect(await env.limiter.acquire("auth")).toMatchObject({ kind: "blocked", reason: "REBUILD_PENDING" });
    expect(await env.limiter.acquire("shared")).toMatchObject({ kind: "blocked", reason: "REBUILD_PENDING" });
    await flush();
    expect(env.alerts.some(a => a.code === "COMM_USAGE_REBUILD_FAILED" && a.severity === "critical")).toBe(true);
  });

  it("no quota ever read → nothing sends (no safe capacity), alert", async () => {
    const env = setup({ reading: null });
    await env.limiter.start();
    expect(await env.limiter.acquire("auth")).toMatchObject({ kind: "blocked", reason: "NO_SAFE_CAPACITY" });
    expect(env.limiter.admissible("auth")).toBe(false);
    await flush();
    expect(env.alerts.map(a => a.code)).toEqual(expect.arrayContaining(["COMM_QUOTA_UNKNOWN", "COMM_NO_SAFE_CAPACITY"]));
  });

  it("Redis unavailable → non-auth stops, auth at 1/s locally, then catches the counter up", async () => {
    const env = setup({ rebuild: [{ minute: Math.floor(T0 / 60_000) - 5, count: 100 }] });
    await env.limiter.start();
    await env.limiter.acquire("auth");
    env.store.fail = Object.assign(new Error("Connection is closed."), { code: "ECONNREFUSED" });
    expect(await env.limiter.acquire("shared")).toMatchObject({ kind: "blocked", reason: "REDIS_UNAVAILABLE" });
    expect(env.limiter.admissible("shared")).toBe(false);
    const r = await simulate(env, 10, { auth: 5, shared: 5 });
    expect(r.shared).toBe(0);
    expect(r.authLocal).toBe(r.auth);
    expect(r.auth).toBeGreaterThanOrEqual(10);
    expect(r.auth).toBeLessThanOrEqual(11);
    expect(env.limiter.status().mode).toBe("local");
    await flush();
    expect(env.alerts.filter(a => a.code === "COMM_LIMITER_REDIS_UNAVAILABLE")).toHaveLength(1);
    // Redis back: the local sends are added to the shared counter before the next acquire.
    env.store.fail = null;
    const before = 101;
    const d = await env.limiter.acquire("shared");
    expect(d.kind).toBe("granted");
    expect(await env.store.usage(env.now())).toBe(before + r.auth + 1);
    expect(env.limiter.status().mode).toBe("redis");
  });

  it("Redis unavailable and never seen, SQL unavailable too → auth blocked", async () => {
    const store = new MemoryLimiterStore();
    store.fail = new Error("down");
    const env = setup({ store, rebuild: new Error("pg down") });
    await env.limiter.start();
    expect(await env.limiter.acquire("auth")).toMatchObject({ kind: "blocked", reason: "NO_SAFE_CAPACITY" });
  });

  it("Redis unavailable: the local daily guard never exceeds the daily limit", async () => {
    const env = setup({ reading: { maxSendRate: 14, max24HourSend: 1_000, sentLast24Hours: 0 }, rebuild: [{ minute: Math.floor(T0 / 60_000) - 5, count: 998 }] });
    await env.limiter.start();
    env.store.fail = new Error("down");
    const r = await simulate(env, 10, { auth: 5, shared: 0 });
    expect(r.auth).toBe(2);
  });

  it("stale quota halves throughput and keeps the auth reserve", async () => {
    const env = setup();
    await env.limiter.start();
    env.setReading(new Error("GetAccount failing"));
    env.advance(16 * 60_000);
    await env.quota.refresh();
    const r = await simulate(env, 10, { auth: 2, shared: 50 });
    expect(r.auth).toBeGreaterThanOrEqual(19); // reserve at 7/s is 2/s
    expect(r.shared).toBeLessThanOrEqual(5 * 10 + 11 + 1); // first burst may use tokens left from before
    expect(r.shared).toBeGreaterThanOrEqual(5 * 10 - 2);
  });

  it("AWS lowers the quota → recomputed reserves; non-auth paused until under the new cap", async () => {
    const env = setup({ rebuild: [{ minute: Math.floor(T0 / 60_000) - 5, count: 9_500 }] });
    await env.limiter.start();
    expect((await env.limiter.acquire("shared")).kind).toBe("granted");
    env.setReading({ maxSendRate: 5, max24HourSend: 10_000, sentLast24Hours: 9_501 });
    await env.quota.refresh();
    env.advance(1_000);
    expect(await env.limiter.acquire("shared")).toMatchObject({ kind: "blocked", reason: "QUOTA_EXHAUSTED" }); // 9,501 ≥ 9,000
    expect((await env.limiter.acquire("auth")).kind).toBe("granted");
    await flush();
    expect(env.alerts.some(a => a.code === "COMM_QUOTA_LOWERED")).toBe(true);
  });

  it("raises the counter to SES SentLast24Hours on refresh (sends made outside the service)", async () => {
    const env = setup();
    await env.limiter.start();
    env.setReading({ maxSendRate: 14, max24HourSend: 50_000, sentLast24Hours: 321 });
    await env.quota.refresh();
    expect(await env.store.usage(env.now())).toBe(321);
  });

  it("a waiting acquire reports the time until a token", async () => {
    const env = setup({ reading: { maxSendRate: 1, max24HourSend: 1_000, sentLast24Hours: 0 } });
    await env.limiter.start();
    expect((await env.limiter.acquire("auth")).kind).toBe("granted");
    expect(await env.limiter.acquire("auth")).toEqual({ kind: "wait", waitMs: 1_000 });
    expect(await env.limiter.acquire("shared")).toMatchObject({ kind: "blocked", reason: "NO_SAFE_CAPACITY" });
  });
});
