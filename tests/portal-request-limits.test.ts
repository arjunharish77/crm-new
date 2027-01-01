import { beforeEach, describe, expect, it, vi } from "vitest";

// AUTH-24 (audit of January 2027): the requests of a portal are counted apart for each kind, so that a page with many
// pictures can't use up the tries at signing in. Real routes and the real counter, on a stand-in for Redis.
const redis = vi.hoisted(() => ({ keys: new Map<string, number>() }));
vi.mock("ioredis", () => ({
  default: class {
    on() {}
    multi() {
      const chain = { incr: (key: string) => { redis.keys.set(key, (redis.keys.get(key) ?? 0) + 1); chain.key = key; return chain; }, expire: () => chain, ttl: () => chain, key: "", exec: async () => [[null, redis.keys.get(chain.key)], [null, 1], [null, 60]] };
      return chain;
    }
  },
}));
vi.mock("@/lib/server/portals/site", () => {
  const site = { portalId: "portal-1", tenantId: "tenant-1", isTest: false };
  return { CODE_COOKIE: "code", SESSION_COOKIE: "session", KNOWN_COOKIE: "known", cookieOf: () => null, siteContext: async () => site, assertOpen: async () => undefined, requireSitePerson: async () => ({ site, account: { id: "person-1" } }) };
});
vi.mock("@/lib/server/portals/staff-session", () => ({ STAFF_COOKIE: "staff" }));
vi.mock("@/lib/server/portals/accounts", () => ({ askSignInCode: async () => ({ challenge: "c", channel: "EMAIL" }), askContactCode: async () => ({ challenge: "c", channel: "EMAIL" }) }));
vi.mock("@/lib/server/portals/site-files", () => ({ siteAsset: async () => new Response("picture") }));
vi.mock("@/lib/server/portals/catalogue", () => ({ programmes: async () => [] }));
vi.mock("@/lib/server/portals/page", () => ({ submissionDetail: async () => ({}) }));
vi.mock("@/lib/server/portals/submissions", () => ({ saveAnswers: async () => ({}) }));

const from = (address: string, method = "GET") => new Request("https://apply.example.com/api/portal/x", { method, headers: { "x-forwarded-for": address }, ...(method === "GET" ? {} : { body: "{}" }) });
const at = (params: Record<string, string> = {}) => ({ params: Promise.resolve(params) });
const times = async (count: number, work: () => Promise<Response>) => { let last = 0; for (let turn = 0; turn < count; turn += 1) last = (await work()).status; return last; };
beforeEach(() => { redis.keys.clear(); process.env.REDIS_URL = "redis://127.0.0.1:1/0"; });

describe("the requests of a portal", () => {
  it("lets somebody sign in after a page with many pictures and a long list", async () => {
    const asset = await import("@/app/api/portal/assets/[assetId]/route"), list = await import("@/app/api/portal/programmes/route"), code = await import("@/app/api/portal/sign-in/code/route");
    expect(await times(80, () => asset.GET(from("192.0.2.1"), at({ assetId: "a" })))).toBe(200);
    expect(await times(80, () => list.GET(from("192.0.2.1"), at()))).toBe(200);
    expect((await code.POST(from("192.0.2.1", "POST"), at())).status).toBe(200);
  });
  it("lets a hall full of people behind one address sign in, and still has an end", async () => {
    const code = await import("@/app/api/portal/sign-in/code/route"), ask = () => code.POST(from("192.0.2.2", "POST"), at());
    expect(await times(600, ask)).toBe(200); expect(await times(1, ask)).toBe(429);
    // Pictures go on, and so does everybody else.
    const asset = await import("@/app/api/portal/assets/[assetId]/route");
    expect((await asset.GET(from("192.0.2.2"), at({ assetId: "a" }))).status).toBe(200);
    expect((await code.POST(from("192.0.2.3", "POST"), at())).status).toBe(200);
  });
  it("counts a home's IPv6 addresses as one", async () => {
    const code = await import("@/app/api/portal/sign-in/code/route");
    await times(600, () => code.POST(from("2001:db8:1:2::1", "POST"), at()));
    expect((await code.POST(from("2001:db8:1:2:ffff::9", "POST"), at())).status).toBe(429);
  });
  it("keeps a signed-in person's saving apart from their codes", async () => {
    const save = await import("@/app/api/portal/submissions/[id]/route"), contact = await import("@/app/api/portal/me/contact/route");
    expect(await times(100, () => save.PATCH(from("192.0.2.4", "PATCH"), at({ id: "s" })))).toBe(200);
    expect((await contact.POST(from("192.0.2.4", "POST"), at())).status).toBe(200);
  });
});
