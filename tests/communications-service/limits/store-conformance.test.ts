import { randomBytes } from "node:crypto";
import Redis from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeBudget } from "../../../apps/communications/src/limits/budget";
import { MemoryLimiterStore } from "../../../apps/communications/src/limits/memory-store";
import { RedisLimiterStore } from "../../../apps/communications/src/limits/redis-store";
import { DEFAULT_LIMITER_SETTINGS as S } from "../../../apps/communications/src/limits/settings";
import type { LimiterStore } from "../../../apps/communications/src/limits/store";

// One scenario list, two stores: the in-memory port (always) and the Lua scripts on a real Redis
// (only when COMM_TEST_REDIS_URL points at a disposable local Redis; the default suite stays
// hermetic, tests/setup.ts). This keeps memory-store.ts and lua.ts in step.

const REDIS_URL = process.env.COMM_TEST_REDIS_URL;
const B = computeBudget({ maxSendRate: 14, max24HourSend: 50_000 }, 1, S)!;
const T0 = Date.UTC(2026, 11, 13, 10, 0, 0);
const MIN = 60_000;

type Factory = () => Promise<{ store: LimiterStore; cleanup: () => Promise<void> }>;

function scenarios(name: string, factory: () => Factory) {
  describe(`limiter store: ${name}`, () => {
    let make: Factory;
    beforeAll(() => {
      make = factory();
    });

    it("refuses every acquire until usage was rebuilt and seeded", async () => {
      const { store, cleanup } = await make();
      expect(await store.acquire({ nowMs: T0, cls: "auth", recipients: 1, budget: B, authPriorityHoldMs: 0 })).toEqual({ status: "REBUILD_REQUIRED" });
      expect(await store.usage(T0)).toBeNull();
      expect(await store.addUsage(T0, [{ minute: 1, count: 1 }])).toBeNull();
      expect(await store.topUp(T0, 10)).toBeNull();
      const seeded = await store.seed(T0, [
        { minute: Math.floor(T0 / MIN) - 10, count: 7 },
        { minute: Math.floor(T0 / MIN) - 2000, count: 99 }, // older than 24 h: ignored
      ]);
      expect(seeded).toEqual({ status: "SEEDED", total: 7 });
      expect(await store.seed(T0, [{ minute: Math.floor(T0 / MIN), count: 500 }])).toEqual({ status: "ALREADY", total: 7 });
      await cleanup();
    });

    it("token buckets: shared drains at 11, auth keeps 3 and borrows from shared", async () => {
      const { store, cleanup } = await make();
      await store.seed(T0, []);
      let granted = 0;
      for (let i = 0; i < 20; i += 1) {
        const r = await store.acquire({ nowMs: T0, cls: "shared", recipients: 1, budget: B, authPriorityHoldMs: 0 });
        if (r.status === "GRANTED") granted += 1;
        else expect(r.status).toBe("WAIT");
      }
      expect(granted).toBe(11);
      const sources: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const r = await store.acquire({ nowMs: T0, cls: "auth", recipients: 1, budget: B, authPriorityHoldMs: 0 });
        sources.push(r.status === "GRANTED" ? r.source : r.status);
      }
      expect(sources).toEqual(["auth", "auth", "auth", "WAIT"]);
      // 500 ms later: shared refilled 5.5, auth 1.5. Auth takes its own first, then borrows shared.
      const later = T0 + 500;
      const a1 = await store.acquire({ nowMs: later, cls: "auth", recipients: 1, budget: B, authPriorityHoldMs: 0 });
      expect(a1).toMatchObject({ status: "GRANTED", source: "auth" });
      const a2 = await store.acquire({ nowMs: later, cls: "auth", recipients: 1, budget: B, authPriorityHoldMs: 0 });
      expect(a2).toMatchObject({ status: "GRANTED", source: "shared" });
      expect(await store.usage(later)).toBe(16);
      await cleanup();
    });

    it("non-auth stops at the non-auth daily cap; auth continues to the full daily limit", async () => {
      const { store, cleanup } = await make();
      const nowMin = Math.floor(T0 / MIN);
      await store.seed(T0, [{ minute: nowMin - 60, count: 44_999 }]);
      expect(await store.acquire({ nowMs: T0, cls: "shared", recipients: 1, budget: B, authPriorityHoldMs: 0 })).toMatchObject({ status: "GRANTED", total: 45_000 });
      expect(await store.acquire({ nowMs: T0 + 1_000, cls: "shared", recipients: 1, budget: B, authPriorityHoldMs: 0 })).toEqual({ status: "QUOTA_EXHAUSTED", total: 45_000 });
      expect(await store.acquire({ nowMs: T0 + 1_000, cls: "auth", recipients: 1, budget: B, authPriorityHoldMs: 0 })).toMatchObject({ status: "GRANTED", total: 45_001 });
      await store.addUsage(T0 + 1_000, [{ minute: nowMin, count: 4_999 }]);
      expect(await store.acquire({ nowMs: T0 + 5_000, cls: "auth", recipients: 1, budget: B, authPriorityHoldMs: 0 })).toEqual({ status: "QUOTA_EXHAUSTED", total: 50_000 });
      await cleanup();
    });

    it("the rolling window releases usage after 24 h (minute buckets, never early)", async () => {
      const { store, cleanup } = await make();
      const nowMin = Math.floor(T0 / MIN);
      await store.seed(T0, [
        { minute: nowMin - 1439, count: 100 },
        { minute: nowMin - 30, count: 5 },
      ]);
      expect(await store.usage(T0)).toBe(105);
      expect(await store.usage(T0 + MIN - 1)).toBe(105);
      expect(await store.usage(T0 + MIN)).toBe(5); // the oldest minute is now older than 24 h
      expect(await store.usage(T0 + 3 * 86_400_000)).toBe(0);
      await cleanup();
    });

    it("tops up from SES SentLast24Hours but never lowers the counter", async () => {
      const { store, cleanup } = await make();
      await store.seed(T0, [{ minute: Math.floor(T0 / MIN) - 5, count: 10 }]);
      expect(await store.topUp(T0, 4)).toBe(10);
      expect(await store.topUp(T0, 25)).toBe(25);
      expect(await store.usage(T0)).toBe(25);
      await cleanup();
    });

    it("a lower budget clips the buckets (quota lowered by AWS)", async () => {
      const { store, cleanup } = await make();
      await store.seed(T0, []);
      const low = computeBudget({ maxSendRate: 2, max24HourSend: 1_000 }, 1, S)!;
      expect(low).toMatchObject({ authRate: 1, sharedRate: 1 });
      await store.acquire({ nowMs: T0, cls: "shared", recipients: 1, budget: B, authPriorityHoldMs: 0 }); // shared bucket now 10/11
      const r1 = await store.acquire({ nowMs: T0 + 10, cls: "shared", recipients: 1, budget: low, authPriorityHoldMs: 0 });
      expect(r1).toMatchObject({ status: "GRANTED" });
      expect((await store.acquire({ nowMs: T0 + 20, cls: "shared", recipients: 1, budget: low, authPriorityHoldMs: 0 })).status).toBe("WAIT");
      await cleanup();
    });

    it("auth priority hold: a waiting auth request makes shared yield, so auth borrows shared tokens", async () => {
      const { store, cleanup } = await make();
      await store.seed(T0, []);
      const acq = (nowMs: number, cls: "auth" | "shared") => store.acquire({ nowMs, cls, recipients: 1, budget: B, authPriorityHoldMs: 250 });
      for (let i = 0; i < 11; i += 1) await acq(T0, "shared"); // shared drained
      for (let i = 0; i < 3; i += 1) await acq(T0, "auth"); // auth reserve drained
      const w = await acq(T0, "auth");
      expect(w).toMatchObject({ status: "WAIT", waitMs: 91 }); // next shared token in 1/11 s
      // At +100 ms a shared token exists, but shared must yield to the waiting auth request.
      expect(await acq(T0 + 100, "shared")).toMatchObject({ status: "WAIT" });
      expect(await acq(T0 + 100, "auth")).toMatchObject({ status: "GRANTED", source: "shared" }); // own refill only 0.3: borrows
      // After the hold expires shared is served again.
      expect(await acq(T0 + 100 + 91 + 250 + 1, "shared")).toMatchObject({ status: "GRANTED", source: "shared" });
      await cleanup();
    });

    it("persists the quota reading and the alert state", async () => {
      const { store, cleanup } = await make();
      expect(await store.readQuota()).toBeNull();
      await store.writeQuota({ maxSendRate: 14, max24HourSend: 50_000, readAt: T0 });
      expect(await store.readQuota()).toEqual({ maxSendRate: 14, max24HourSend: 50_000, readAt: T0 });
      await store.writeAlertState({ t70: { active: true, lastEmittedAt: T0 } });
      expect(await store.readAlertState()).toEqual({ t70: { active: true, lastEmittedAt: T0 } });
      await cleanup();
    });

    it("zero shared rate → NO_CAPACITY for non-auth, auth still served", async () => {
      const { store, cleanup } = await make();
      await store.seed(T0, []);
      const one = computeBudget({ maxSendRate: 1, max24HourSend: 200 }, 1, S)!;
      expect(await store.acquire({ nowMs: T0, cls: "shared", recipients: 1, budget: one, authPriorityHoldMs: 0 })).toEqual({ status: "NO_CAPACITY" });
      expect(await store.acquire({ nowMs: T0, cls: "auth", recipients: 1, budget: one, authPriorityHoldMs: 0 })).toMatchObject({ status: "GRANTED", source: "auth" });
      expect(await store.acquire({ nowMs: T0 + 100, cls: "auth", recipients: 1, budget: one, authPriorityHoldMs: 0 })).toMatchObject({ status: "WAIT", waitMs: 900 });
      await cleanup();
    });
  });
}

scenarios("memory", () => async () => ({ store: new MemoryLimiterStore(), cleanup: async () => {} }));

describe.skipIf(!REDIS_URL)("redis-backed", () => {
  let redis: Redis;
  beforeAll(async () => {
    redis = new Redis(REDIS_URL!, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await redis.connect();
  });
  afterAll(async () => {
    await redis?.quit();
  });
  scenarios("redis (Lua)", () => async () => {
    const prefix = `wp6test${randomBytes(4).toString("hex")}`;
    const store = new RedisLimiterStore(redis, { prefix, account: "433464105528", region: "ap-south-1" });
    return {
      store,
      cleanup: async () => {
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
      },
    };
  });

  it("NOSCRIPT after SCRIPT FLUSH falls back to EVAL", async () => {
    const prefix = `wp6test${randomBytes(4).toString("hex")}`;
    const store = new RedisLimiterStore(redis, { prefix, account: "433464105528", region: "ap-south-1" });
    await store.seed(T0, []);
    await redis.script("FLUSH");
    expect(await store.usage(T0)).toBe(0);
    const keys = await redis.keys(`${prefix}:*`);
    if (keys.length) await redis.del(...keys);
  });
});
