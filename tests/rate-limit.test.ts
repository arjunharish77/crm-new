import { beforeEach, describe, expect, it, vi } from "vitest";

// A minimal in-memory fake standing in for ioredis -- real enough to exercise
// checkRateLimit's fixed-window counter logic (incr/expire/ttl) without a live Redis.
class FakeRedis {
  store = new Map<string, { count: number; expiresAt: number; hasExplicitExpiry: boolean }>();
  async incr(key: string) {
    const now = Date.now();
    const entry = this.store.get(key);
    if (!entry || entry.expiresAt <= now) {
      // No real TTL yet (hasExplicitExpiry: false) -- a placeholder far-future expiresAt just
      // keeps get()/ttl() sane before the real EXPIRE call runs, mirroring how a real Redis key
      // created by a bare INCR has no TTL at all until something sets one.
      this.store.set(key, { count: 1, expiresAt: now + 999_000, hasExplicitExpiry: false });
      return 1;
    }
    entry.count += 1;
    return entry.count;
  }
  async expire(key: string, seconds: number) {
    const entry = this.store.get(key);
    if (entry) {
      entry.expiresAt = Date.now() + seconds * 1000;
      entry.hasExplicitExpiry = true;
    }
  }
  async ttl(key: string) {
    const entry = this.store.get(key);
    if (!entry) return -2;
    return Math.max(1, Math.round((entry.expiresAt - Date.now()) / 1000));
  }
  async get(key: string) {
    const entry = this.store.get(key);
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return String(entry.count);
  }
  // Hashes, for the busiest screens and requests behind an alert.
  hashes = new Map<string, Map<string, number>>();
  async hincrby(key: string, field: string, by: number) {
    const hash = this.hashes.get(key) ?? new Map<string, number>();
    hash.set(field, (hash.get(field) ?? 0) + by);
    this.hashes.set(key, hash);
    return hash.get(field)!;
  }
  async hgetall(key: string) {
    return Object.fromEntries([...(this.hashes.get(key) ?? [])].map(([field, count]) => [field, String(count)]));
  }
  on() {}

  // F29 fix (WP11): checkRateLimit/recordRateLimitViolation now use a single MULTI/EXEC
  // (INCR + EXPIRE ... NX [+ TTL]) instead of two separate round trips, so this fake needs a
  // `.multi()` chain that mimics ioredis's own shape closely enough to exercise that real code
  // path -- a real Redis MULTI/EXEC returns an array of [error, result] tuples, one per queued
  // command, which is what callers destructure.
  multi() {
    const ops: Array<() => Promise<unknown>> = [];
    const chain = {
      incr: (key: string) => {
        ops.push(() => this.incr(key));
        return chain;
      },
      expire: (key: string, seconds: number, flag?: string) => {
        ops.push(async () => {
          const entry = this.store.get(key);
          // NX: only set the TTL if this key doesn't already have a REAL (explicitly-set) one --
          // mirrors real Redis EXPIRE ... NX semantics, and is exactly the behavior this fix
          // relies on (a key that somehow ended up with no TTL still gets one fixed here).
          if (flag === "NX" && entry?.hasExplicitExpiry) return 0;
          await this.expire(key, seconds);
          return 1;
        });
        return chain;
      },
      hincrby: (key: string, field: string, by: number) => {
        ops.push(() => this.hincrby(key, field, by));
        return chain;
      },
      ttl: (key: string) => {
        ops.push(() => this.ttl(key));
        return chain;
      },
      exec: async () => {
        const results: Array<[null, unknown]> = [];
        for (const op of ops) results.push([null, await op()]);
        return results;
      },
    };
    return chain;
  }

  // BE-103 (January 2027 audit): the person's count and the workspace's in one trip. Does what COUNT_BOTH_SCRIPT says;
  // scripts/signed-in-person-smoke.ts runs the script itself on a real Redis.
  trips = 0;
  async eval(_script: string, keyCount: number, ...rest: Array<string | number>) {
    this.trips += 1;
    const keys = rest.slice(0, keyCount) as string[];
    const [windowSeconds, limit] = rest.slice(keyCount).map(Number);
    const count = async (key: string) => {
      const [[, n], , [, ttl]] = await this.multi().incr(key).expire(key, windowSeconds, "NX").ttl(key).exec();
      return [n, ttl] as number[];
    };
    const first = await count(keys[0]);
    return first[0] > limit || !keys[1] ? first : [...first, ...(await count(keys[1]))];
  }

  // F23 fix (WP11): getActiveRateLimitViolationSnapshot scans for "ratelimit-violations:*" keys
  // and reads their current values -- a single-page fake (real ioredis SCAN is cursor-paginated;
  // this fake just returns everything in one page and a "0" cursor, which is exactly what real
  // Redis does once a scan has covered the whole keyspace).
  async scan(_cursor: string, _matchFlag: string, pattern: string) {
    const now = Date.now();
    const regex = new RegExp("^" + pattern.replace(/\*/g, ".*") + "$");
    const keys = [...this.store.keys()].filter((key) => regex.test(key) && (this.store.get(key)?.expiresAt ?? 0) > now);
    return ["0", keys] as [string, string[]];
  }

  async mget(...keys: string[]) {
    return keys.map((key) => {
      const entry = this.store.get(key);
      return entry && entry.expiresAt > Date.now() ? String(entry.count) : null;
    });
  }
}

const fakeRedisInstance = new FakeRedis();
const alertMocks = vi.hoisted(() => ({ alertAbuseThresholdCrossed: vi.fn().mockResolvedValue(undefined) }));

vi.mock("ioredis", () => ({
  default: vi.fn().mockImplementation(function RedisMock() {
    return fakeRedisInstance;
  }),
}));
vi.mock("@/lib/server/abuse-alerts", () => alertMocks);

process.env.REDIS_URL = "redis://localhost:6379";

import {
  checkRateLimit,
  checkRateLimitWithAlert,
  assertGeneralRateLimit,
  peekRateLimit,
  getActiveRateLimitViolationSnapshot,
  RateLimitExceededError,
  resetRateLimitMemoryForTests,
  GENERAL_USER_LIMIT,
} from "@/lib/server/rate-limit";

beforeEach(() => {
  fakeRedisInstance.store.clear();
  fakeRedisInstance.hashes.clear();
  alertMocks.alertAbuseThresholdCrossed.mockClear();
});

describe("checkRateLimit", () => {
  it("allows requests within the limit and reports remaining correctly", async () => {
    const first = await checkRateLimit({ key: "test:a", limit: 3, windowSeconds: 60 });
    expect(first).toMatchObject({ allowed: true, remaining: 2 });
    const second = await checkRateLimit({ key: "test:a", limit: 3, windowSeconds: 60 });
    expect(second).toMatchObject({ allowed: true, remaining: 1 });
  });

  it("blocks once the limit is exceeded", async () => {
    for (let i = 0; i < 3; i++) await checkRateLimit({ key: "test:b", limit: 3, windowSeconds: 60 });
    const blocked = await checkRateLimit({ key: "test:b", limit: 3, windowSeconds: 60 });
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
  });

  it("scopes independently by key -- one key's usage never affects another's", async () => {
    for (let i = 0; i < 5; i++) await checkRateLimit({ key: "test:c1", limit: 3, windowSeconds: 60 });
    const other = await checkRateLimit({ key: "test:c2", limit: 3, windowSeconds: 60 });
    expect(other.allowed).toBe(true);
  });

  // F29 fix (WP11): previously INCR and EXPIRE were two separate round trips -- a crash (or a
  // Redis failover) between them could leave a counter key with a real count but NO expiry at
  // all, pinning it above its limit forever with no way for the window to ever reset. Simulates
  // exactly that stuck state, then confirms the new atomic MULTI (INCR + EXPIRE ... NX) self-
  // heals it on the very next call, since EXPIRE ... NX still fires when there's no real TTL yet.
  it("self-heals a counter that was somehow left without a TTL (the crash-between-incr-and-expire scenario)", async () => {
    fakeRedisInstance.store.set("ratelimit:test:stuck", { count: 3, expiresAt: Date.now() + 999_000, hasExplicitExpiry: false });
    const result = await checkRateLimit({ key: "test:stuck", limit: 3, windowSeconds: 60 });
    expect(result.resetSeconds).toBeLessThanOrEqual(60);
    expect(fakeRedisInstance.store.get("ratelimit:test:stuck")?.hasExplicitExpiry).toBe(true);
  });
});

describe("peekRateLimit", () => {
  it("reports the current count without incrementing it -- calling it repeatedly never trips the limit by itself", async () => {
    await checkRateLimit({ key: "test:peek", limit: 3, windowSeconds: 60 }); // count = 1
    for (let i = 0; i < 5; i++) {
      const peek = await peekRateLimit({ key: "test:peek", limit: 3, windowSeconds: 60 });
      expect(peek).toMatchObject({ allowed: true, remaining: 2 });
    }
  });

  it("reflects allowed=false once a real (incrementing) check has pushed the count to the limit", async () => {
    for (let i = 0; i < 3; i++) await checkRateLimit({ key: "test:peek2", limit: 3, windowSeconds: 60 });
    const peek = await peekRateLimit({ key: "test:peek2", limit: 3, windowSeconds: 60 });
    expect(peek.allowed).toBe(false);
  });

  it("reports allowed=true with the full limit remaining for a key that's never been touched", async () => {
    const peek = await peekRateLimit({ key: "test:peek-fresh", limit: 5, windowSeconds: 60 });
    expect(peek).toMatchObject({ allowed: true, remaining: 5 });
  });
});

describe("checkRateLimitWithAlert", () => {
  it("fires an abuse alert exactly once, on the 5th violation within the window", async () => {
    for (let i = 0; i < 4; i++) {
      await checkRateLimitWithAlert({ key: "test:d", limit: 0, windowSeconds: 60, tenantId: "tenant-a", category: "TEST", detail: "d" });
    }
    expect(alertMocks.alertAbuseThresholdCrossed).not.toHaveBeenCalled();

    await checkRateLimitWithAlert({ key: "test:d", limit: 0, windowSeconds: 60, tenantId: "tenant-a", category: "TEST", detail: "d" });
    expect(alertMocks.alertAbuseThresholdCrossed).toHaveBeenCalledTimes(1);
    expect(alertMocks.alertAbuseThresholdCrossed).toHaveBeenCalledWith("tenant-a", "TEST", "d", undefined);

    // A 6th violation in the same window must not re-fire the alert.
    await checkRateLimitWithAlert({ key: "test:d", limit: 0, windowSeconds: 60, tenantId: "tenant-a", category: "TEST", detail: "d" });
    expect(alertMocks.alertAbuseThresholdCrossed).toHaveBeenCalledTimes(1);
  });

  it("never fires an alert when the underlying limit isn't actually exceeded", async () => {
    for (let i = 0; i < 10; i++) {
      await checkRateLimitWithAlert({ key: "test:e", limit: 100, windowSeconds: 60, tenantId: "tenant-a", category: "TEST", detail: "e" });
    }
    expect(alertMocks.alertAbuseThresholdCrossed).not.toHaveBeenCalled();
  });

  it("does not track violations without a tenantId (no tenant to attribute an alert to)", async () => {
    for (let i = 0; i < 6; i++) {
      await checkRateLimitWithAlert({ key: "test:f", limit: 0, windowSeconds: 60, tenantId: null, category: "TEST", detail: "f" });
    }
    expect(alertMocks.alertAbuseThresholdCrossed).not.toHaveBeenCalled();
  });
});

describe("assertGeneralRateLimit", () => {
  it("does not throw when well under both the per-user and per-tenant limits", async () => {
    await expect(assertGeneralRateLimit({ id: "user-1", tenantId: "tenant-a" })).resolves.toBeUndefined();
  });

  it("throws RateLimitExceededError once the per-user limit is exceeded", async () => {
    for (let i = 0; i < GENERAL_USER_LIMIT; i++) {
      await checkRateLimit({ key: "general:user:user-2", limit: GENERAL_USER_LIMIT, windowSeconds: 60 });
    }
    await expect(assertGeneralRateLimit({ id: "user-2", tenantId: "tenant-a" })).rejects.toBeInstanceOf(RateLimitExceededError);
  });

  // 22 Dec 2026: UNext sales users tripped the old 300/min ceiling by opening a batch of lead
  // pages at once (about 23 requests per lead page, measured on the production build).
  it("lets one person open 50 lead pages within a minute", async () => {
    expect(GENERAL_USER_LIMIT).toBe(1200);
    for (let i = 0; i < 50 * 23; i++) {
      await expect(assertGeneralRateLimit({ id: "batch-opener", tenantId: "tenant-a" })).resolves.toBeUndefined();
    }
  });

  it("names the person in the alert it raises after repeated refusals", async () => {
    for (let i = 0; i < GENERAL_USER_LIMIT; i++) {
      await checkRateLimit({ key: "general:user:user-9", limit: GENERAL_USER_LIMIT, windowSeconds: 60 });
    }
    for (let i = 0; i < 5; i++) {
      await expect(assertGeneralRateLimit({ id: "user-9", tenantId: "tenant-a" })).rejects.toBeInstanceOf(RateLimitExceededError);
    }
    expect(alertMocks.alertAbuseThresholdCrossed).toHaveBeenCalledWith("tenant-a", "GENERAL_USER", "user user-9", { userId: "user-9", limitPerMinute: 1200, activity: null });
  });

  it("adds the busiest screens and requests to that alert (26 Dec 2026)", async () => {
    const request = (n: number) => new Request(`https://crm.example.test/api/leads/${n}0000000-aaaa-4bbb-8ccc-dddddddddddd?x=1`, {
      headers: { referer: `https://crm.example.test/dashboard/leads/${n}0000000-aaaa-4bbb-8ccc-dddddddddddd` },
    });
    for (let i = 0; i < GENERAL_USER_LIMIT; i++) await assertGeneralRateLimit({ id: "busy-1", tenantId: null }, request(i % 4));
    for (let i = 0; i < 5; i++) {
      await expect(assertGeneralRateLimit({ id: "busy-1", tenantId: "tenant-a" }, request(0))).rejects.toBeInstanceOf(RateLimitExceededError);
    }
    const subject = alertMocks.alertAbuseThresholdCrossed.mock.calls[0][3];
    expect(subject.activity).toEqual({
      counted: 900,
      pages: [{ page: "/dashboard/leads/:id", label: "Leads record pages", requests: 900, share: 100, different: 4 }],
      actions: [{ action: "GET /api/leads/:id", requests: 900, share: 100 }],
    });
  });

  it("counts nothing for ordinary use, so it costs nothing extra", async () => {
    const redis = fakeRedisInstance;
    for (let i = 0; i < 300; i++) await assertGeneralRateLimit({ id: "calm-1", tenantId: null }, new Request("https://crm.example.test/api/leads"));
    expect([...redis.hashes.keys()].filter((key) => key.includes("calm-1"))).toEqual([]);
  });

  it("counts the person and the workspace in one trip to Redis", async () => {
    fakeRedisInstance.trips = 0;
    const separately = vi.spyOn(fakeRedisInstance, "multi");
    await assertGeneralRateLimit({ id: "one-trip", tenantId: "tenant-trip" });
    expect(fakeRedisInstance.trips).toBe(1);
    expect(separately).toHaveBeenCalledTimes(2); // both inside that trip
    separately.mockRestore();
    expect(fakeRedisInstance.store.get("ratelimit:general:user:one-trip")?.count).toBe(1);
    expect(fakeRedisInstance.store.get("ratelimit:general:tenant:tenant-trip")?.count).toBe(1);
  });

  it("does not count a refused person for their workspace", async () => {
    fakeRedisInstance.store.set("ratelimit:general:user:too-fast", { count: GENERAL_USER_LIMIT, expiresAt: Date.now() + 40_000, hasExplicitExpiry: true });
    const refused = await assertGeneralRateLimit({ id: "too-fast", tenantId: "tenant-calm" }).catch((error) => error);
    expect(refused).toBeInstanceOf(RateLimitExceededError);
    expect(refused.retryAfterSeconds).toBe(40);
    expect(fakeRedisInstance.store.has("ratelimit:general:tenant:tenant-calm")).toBe(false);
  });

  it("skips the per-tenant check entirely when the user has no tenant", async () => {
    await expect(assertGeneralRateLimit({ id: "user-3", tenantId: null })).resolves.toBeUndefined();
  });

  // FE-02 (January 2027 audit): the workspace ceiling was 5,000 a minute (250 people at 20 requests), but one lead
  // page is 26 calls, so about 190 lead pages a minute stopped everyone in that workspace. Now 250 people at 120.
  it("the workspace ceiling covers 250 people who each open four lead pages in a minute", async () => {
    for (let person = 0; person < 250; person += 1) {
      for (let call = 0; call < 4 * 26; call += 1) await assertGeneralRateLimit({ id: `capacity-user-${person}`, tenantId: "capacity-tenant" });
    }
  });

  it("the workspace ceiling is still a limit: request 30,001 in a minute is refused", async () => {
    for (let i = 0; i < 29_999; i += 1) await checkRateLimit({ key: "general:tenant:finite-tenant", limit: 30_000, windowSeconds: 60 });
    await expect(assertGeneralRateLimit({ id: "finite-user-1", tenantId: "finite-tenant" })).resolves.toBeUndefined();
    await expect(assertGeneralRateLimit({ id: "finite-user-2", tenantId: "finite-tenant" })).rejects.toBeInstanceOf(RateLimitExceededError);
  });
});

// F23 fix (WP11): /dashboard/admin/rate-limits previously called an API route that didn't exist,
// silently showing 0. There is no persistent violation log in this app, so this reads a real,
// live snapshot of currently-active violation counters instead of fabricating a history.
describe("getActiveRateLimitViolationSnapshot", () => {
  it("reports zero and scanned=true when there are no active violations", async () => {
    const snapshot = await getActiveRateLimitViolationSnapshot();
    expect(snapshot).toEqual({ scanned: true, totalActive: 0, byTenant: [], byCategory: [] });
  });

  it("aggregates active violation counters by tenant and by category", async () => {
    await checkRateLimitWithAlert({ key: "snap:a", limit: 0, windowSeconds: 60, tenantId: "tenant-x", category: "LOGIN", detail: "a" });
    await checkRateLimitWithAlert({ key: "snap:b", limit: 0, windowSeconds: 60, tenantId: "tenant-x", category: "LOGIN", detail: "b" });
    await checkRateLimitWithAlert({ key: "snap:c", limit: 0, windowSeconds: 60, tenantId: "tenant-y", category: "GENERAL_TENANT", detail: "c" });

    const snapshot = await getActiveRateLimitViolationSnapshot();
    expect(snapshot.scanned).toBe(true);
    expect(snapshot.totalActive).toBe(3);
    expect(snapshot.byTenant).toEqual(
      expect.arrayContaining([
        { tenantId: "tenant-x", violationCount: 2 },
        { tenantId: "tenant-y", violationCount: 1 },
      ]),
    );
    expect(snapshot.byCategory).toEqual(
      expect.arrayContaining([
        { category: "LOGIN", violationCount: 2 },
        { category: "GENERAL_TENANT", violationCount: 1 },
      ]),
    );
  });

  it("does not count an expired violation counter", async () => {
    fakeRedisInstance.store.set("ratelimit-violations:tenant-expired:LOGIN", {
      count: 9,
      expiresAt: Date.now() - 1000,
      hasExplicitExpiry: true,
    });
    const snapshot = await getActiveRateLimitViolationSnapshot();
    expect(snapshot.byTenant.find((row) => row.tenantId === "tenant-expired")).toBeUndefined();
  });
});

describe("when Redis is unreachable (round-2 plan S9)", () => {
  it("keeps both general ceilings with in-process counters", async () => {
    resetRateLimitMemoryForTests();
    const down = vi.spyOn(fakeRedisInstance, "eval").mockRejectedValue(new Error("connect ECONNREFUSED"));
    try {
      for (let i = 0; i < GENERAL_USER_LIMIT; i++) await assertGeneralRateLimit({ id: "down-1", tenantId: "tenant-down" });
      await expect(assertGeneralRateLimit({ id: "down-1", tenantId: "tenant-down" })).rejects.toBeInstanceOf(RateLimitExceededError);
      await expect(assertGeneralRateLimit({ id: "down-2", tenantId: "tenant-down" })).resolves.toBeUndefined();
    } finally {
      down.mockRestore();
    }
  });

  it("keeps limiting with an in-process counter instead of allowing everything", async () => {
    resetRateLimitMemoryForTests();
    const multi = vi.spyOn(fakeRedisInstance as any, "multi").mockImplementation(() => {
      throw new Error("connect ECONNREFUSED");
    });
    const get = vi.spyOn(fakeRedisInstance as any, "get").mockRejectedValue(new Error("connect ECONNREFUSED"));
    try {
      for (let i = 0; i < 3; i++) expect((await checkRateLimit({ key: "login:down", limit: 3, windowSeconds: 60 })).allowed).toBe(true);
      expect((await checkRateLimit({ key: "login:down", limit: 3, windowSeconds: 60 })).allowed).toBe(false);
      expect((await peekRateLimit({ key: "login:down", limit: 3, windowSeconds: 60 })).allowed).toBe(false);
      expect((await peekRateLimit({ key: "login:other", limit: 3, windowSeconds: 60 })).allowed).toBe(true);
    } finally {
      multi.mockRestore();
      get.mockRestore();
    }
  });
});
