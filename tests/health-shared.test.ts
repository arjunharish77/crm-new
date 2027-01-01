import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ATK-08 (audit of January 2027): /api/health read the database and Redis on every call, and anybody can call it.
const mocks = vi.hoisted(() => ({ row: vi.fn(), ping: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ queryOneAsSystem: mocks.row }));
vi.mock("ioredis", () => ({ default: class { on() {} ping = mocks.ping; hgetall = async () => ({}); pipeline = () => ({ hexists() {}, exec: async () => [] }); } }));

let GET: () => Promise<Response>;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubEnv("REDIS_URL", "redis://127.0.0.1:1");
  vi.resetModules();
  mocks.row.mockReset().mockResolvedValue({ ok: 1 });
  mocks.ping.mockReset().mockResolvedValue("PONG");
  ({ GET } = await import("@/app/api/health/route"));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("GET /api/health", () => {
  it("looks once for everybody who asks at the same time", async () => {
    const answers = await Promise.all(Array.from({ length: 50 }, () => GET()));
    expect(answers.every((answer) => answer.status === 200)).toBe(true);
    expect((await answers[49].json()).database).toBe("ok");
    expect(mocks.row).toHaveBeenCalledTimes(1);
  });

  it("keeps a good answer for two seconds", async () => {
    await GET();
    vi.advanceTimersByTime(1_900);
    await GET();
    expect(mocks.row).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(200);
    await GET();
    expect(mocks.row).toHaveBeenCalledTimes(2);
  });

  it("keeps no bad answer: Docker and the deploy script see that it works again at once", async () => {
    mocks.row.mockRejectedValueOnce(new Error("down"));
    expect((await GET()).status).toBe(503);
    expect((await GET()).status).toBe(200);
  });

  it("nor one without Redis, which the deploy script refuses", async () => {
    mocks.ping.mockRejectedValueOnce(new Error("down"));
    expect((await (await GET()).json()).redis).toBe("error");
    expect((await (await GET()).json()).redis).toBe("ok");
  });

  it("sees a failure at most two seconds late, and browsers and middlemen keep nothing", async () => {
    expect((await GET()).headers.get("cache-control")).toBe("no-store");
    mocks.row.mockRejectedValue(new Error("down"));
    vi.advanceTimersByTime(2_001);
    expect((await GET()).status).toBe(503);
  });
});
