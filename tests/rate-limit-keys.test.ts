import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ATK-04 (audit of January 2027): text out of a request mustn't make a counter of its own in Redis, and the counters
// kept in the process while Redis is away mustn't grow without end. AUTH-20: an IPv6 home counts as one.
const redis = vi.hoisted(() => ({ keys: new Map<string, number>(), marks: new Set<string>(), down: false }));
vi.mock("ioredis", () => ({
  default: class {
    on() {}
    multi() {
      if (redis.down) throw new Error("connect ECONNREFUSED");
      const chain = {
        incr: (key: string) => { redis.keys.set(key, (redis.keys.get(key) ?? 0) + 1); chain.key = key; return chain; }, expire: () => chain, ttl: () => chain, key: "",
        exec: async () => [[null, redis.keys.get(chain.key)], [null, 1], [null, 60]],
      };
      return chain;
    }
    async get(key: string) { if (redis.down) throw new Error("connect ECONNREFUSED"); return redis.keys.get(key) ?? null; }
    async ttl() { return 60; }
    async set(key: string) { if (redis.down) throw new Error("connect ECONNREFUSED"); const isNew = !redis.marks.has(key); redis.marks.add(key); return isNew ? "OK" : null; }
    async exists(key: string) { if (redis.down) throw new Error("connect ECONNREFUSED"); return redis.marks.has(key) ? 1 : 0; }
    async expire() { return 1; }
  },
}));
vi.mock("@/lib/server/abuse-alerts", () => ({ alertAbuseThresholdCrossed: vi.fn() }));
const ring = vi.hoisted(() => ({ now: null as never }));
const world = vi.hoisted(() => ({ real: "3f0c9a52-6d1e-4b7a-9c35-0a1b2c3d4e5f", after: vi.fn() }));
vi.mock("@/lib/server/communications", () => ({ recordProviderWebhookForConfig: async ({ providerConfigId }: { providerConfigId: string }) => (providerConfigId === world.real ? { ok: true, duplicate: false } : { ok: false, reason: "NOT_FOUND" }) }));
vi.mock("next/server", async (original) => ({ ...(await original<typeof import("next/server")>()), after: world.after }));
vi.mock("@/lib/server/capture/sources", () => ({ sourceBySender: async () => null, hashOf: (value: string) => `hash of ${value}`, SourceError: class extends Error {} }));
vi.mock("@/lib/server/capture/agency-page", () => ({ askForLink: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requireTenantAdmin: vi.fn() }));
vi.mock("@/lib/server/capture/intake", () => ({ keep: vi.fn(), processNow: vi.fn() }));
vi.mock("@/lib/server/capture/agency-system", () => ({ agencyBody: () => ({ key: "x", values: {} }), agencyAnswer: vi.fn() }));
vi.mock("@/lib/capture/google-lead", () => ({ googleLead: () => ({ key: "x" }) }));
vi.mock("@/lib/server/capture/meta", () => ({ processMetaNews: vi.fn(), receiveMetaHook: async () => null, verifyMetaHook: async () => null }));
vi.mock("@/lib/server/whatsapp/files", () => ({ fetchReceivedFiles: vi.fn() }));
vi.mock("@/lib/server/whatsapp/inbound", () => ({ receiveWebhook: async () => ({ result: "REFUSED" }), verifyWebhook: vi.fn(), processWebhookEvents: vi.fn() }));
vi.mock("@/lib/server/portals/payments/orders", () => ({ receiveMessage: async () => ({ result: "REFUSED" }) }));
vi.mock("@/lib/server/secret-keyring", async (original) => ({ ...(await original<typeof import("@/lib/server/secret-keyring")>()), getSecretKeyring: () => ring.now }));
vi.mock("@/lib/server/portals/site", () => ({ hashToken: (value: string) => `hash of ${value.length}` }));

process.env.REDIS_URL = "redis://127.0.0.1:6379";
import { checkRateLimit, peekRateLimit, rateLimitMemorySizeForTests, resetRateLimitMemoryForTests } from "@/lib/server/rate-limit";
import { forgetSendersForTests, webhookGate } from "@/lib/server/rate-limit-keys";
import { publicPreferenceLimit } from "@/lib/server/comm-preference-http";
import { mintPreferenceToken } from "@/lib/server/comm-preference-token";
import { trackingLimit } from "@/lib/server/comm-tracking-http";
import { mintOpenToken } from "@/lib/server/comm-tracking-token";
import { explicitSecretKeyring } from "@/lib/server/secret-keyring";
import { POST as provider } from "@/app/api/communications/webhooks/provider/[configId]/[token]/route";
import { POST as whatsapp } from "@/app/api/communications/webhooks/whatsapp/[connectionId]/route";
import { POST as agency } from "@/app/api/public/capture/agency/[sourceId]/route";
import { POST as agencyLink } from "@/app/api/agency/[sourceId]/link/route";
import { POST as google } from "@/app/api/public/capture/google-ads/[sourceId]/route";
import { GET as metaCheck, POST as meta } from "@/app/api/public/capture/meta/[connectionId]/route";
import { POST as gateway } from "@/app/api/public/portal-payments/[provider]/[token]/route";

const from = (ip: string, method = "POST") => new Request("https://crm.example/x", { method, headers: { "x-forwarded-for": ip, "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
const uuid = (turn: number) => `3f0c9a52-6d1e-4b7a-9c35-${String(turn).padStart(12, "0")}`;
beforeEach(() => { redis.keys.clear(); redis.marks.clear(); redis.down = false; forgetSendersForTests(); resetRateLimitMemoryForTests(); });

describe("an id in the address of a request", () => {
  const routes: Array<[string, (id: string, request: Request) => Promise<Response>, string, number]> = [
    ["a message provider", (configId, request) => provider(request, { params: Promise.resolve({ configId, token: "x" }) }), "provider-webhook", 404],
    ["WhatsApp", (connectionId, request) => whatsapp(request, { params: Promise.resolve({ connectionId }) }), "whatsapp-webhook", 404],
    ["an agency", (sourceId, request) => agency(request, { params: Promise.resolve({ sourceId }) }), "capture-agency", 401],
    ["Google Ads", (sourceId, request) => google(request, { params: Promise.resolve({ sourceId }) }), "capture-google", 403],
    ["Meta", (connectionId, request) => meta(request, { params: Promise.resolve({ connectionId }) }), "capture-meta", 404],
    ["Meta's check", (connectionId) => metaCheck(from("2001:db8:1:2::9", "GET"), { params: Promise.resolve({ connectionId }) }), "capture-meta-check", 404],
  ];
  it.each(routes)("%s: unknown and badly formed ones share one counter and one answer", async (_name, call, area, status) => {
    const answers = [];
    for (let turn = 0; turn < 20; turn += 1) for (const id of [uuid(turn), `${turn}${"x".repeat(4000)}`]) { const answer = await call(id, from(`2001:db8:1:2::${turn}`)); answers.push(`${answer.status} ${await answer.text()}`); }
    expect(new Set(answers).size).toBe(1); expect(answers[0]).toMatch(new RegExp(`^${status} `));
    const keys = [...redis.keys.keys()];
    expect(keys).toEqual([`ratelimit:${area}:refused:2001:db8:1:2::/64`]); expect(redis.keys.get(keys[0])).toBe(40);
  });
  it("a payment gateway: the same, and the secret in the address is in no key", async () => {
    for (let turn = 0; turn < 20; turn += 1) expect((await gateway(from("192.0.2.1"), { params: Promise.resolve({ provider: "payu", token: `${turn}`.padEnd(40, "a") }) })).status).toBe(404);
    expect([...redis.keys.keys()]).toEqual(["ratelimit:portal-gateway:refused:192.0.2.1"]);
  });
  it("has a counter of its own once the sender proved itself, and a stranger's requests stay out of it", async () => {
    const send = (id: string, ip: string) => provider(from(ip), { params: Promise.resolve({ configId: id, token: "x" }) });
    for (let turn = 0; turn < 3; turn += 1) expect((await send(world.real, "192.0.2.1")).status).toBe(200);
    for (let turn = 0; turn < 5; turn += 1) await send(uuid(turn), "192.0.2.9");
    expect(Object.fromEntries(redis.keys)).toEqual({ [`ratelimit:provider-webhook:${world.real}`]: 3, "ratelimit:provider-webhook:refused:192.0.2.9": 5 });
  });
  it("is known after a restart too, so that a broken one on the same connection doesn't hold it up", async () => {
    const gate = (turn: number) => webhookGate("files", uuid(turn), from("192.0.2.1"), { accepted: 10, refused: 2 });
    await (await gate(1)).accepted();
    forgetSendersForTests();
    for (let turn = 0; turn < 3; turn += 1) await (await gate(2)).refused(null);
    expect((await gate(2)).retryAfter).toBe(60); expect((await gate(1)).retryAfter).toBeNull();
    // Nobody can make such a mark without a proof, and the id isn't readable in it.
    expect([...redis.marks]).toHaveLength(1); expect([...redis.marks][0]).not.toContain(uuid(1));
  });
  it("is remembered for a limited number of ids", async () => {
    const gate = (turn: number) => webhookGate("a", uuid(turn), from("192.0.2.1"), { accepted: 10, refused: 10 });
    for (let turn = 0; turn < 5_001; turn += 1) await (await gate(turn)).accepted();
    redis.keys.clear(); redis.marks.clear();
    for (const turn of [0, 1, 5_000]) await (await gate(turn)).refused(null);
    expect([...redis.keys.keys()]).toEqual(["ratelimit:a:refused:192.0.2.1", `ratelimit:a:${uuid(1)}:refused:192.0.2.1`, `ratelimit:a:${uuid(5_000)}:refused:192.0.2.1`]);
  });
});

describe("a sign-in link for an agency's page", () => {
  const ask = (sourceId: string, email: string) => agencyLink(new Request("https://crm.example/x", { method: "POST", headers: { "x-forwarded-for": "192.0.2.1" }, body: JSON.stringify({ email }) }), { params: Promise.resolve({ sourceId }) });
  it("is answered alike for an unknown and a badly formed id, and looked for only for the first", async () => {
    const answers = [await ask(uuid(1), "a@example.com"), await ask("x".repeat(4000), "a@example.com")];
    expect(await Promise.all(answers.map(async (answer) => [answer.status, await answer.json()]))).toEqual([[200, { ok: true }], [200, { ok: true }]]);
    expect(world.after).toHaveBeenCalledTimes(1);
  });
  it("makes no more counters once the connection is over its limit", async () => {
    for (let turn = 0; turn < 50; turn += 1) expect((await ask(uuid(1), `${turn}@example.com`)).status).toBe(turn < 20 ? 200 : 429);
    expect(redis.keys.size).toBe(21);
  });
});

describe("the token of an email's link", () => {
  beforeEach(() => { ring.now = explicitSecretKeyring({ current: "k202612", keys: { k202612: randomBytes(32) } }) as never; });
  it("has a counter of its own only when we made it", async () => {
    const request = from("2001:db8:1:2::1");
    for (let turn = 0; turn < 10; turn += 1) { const made = `k202612.${String(turn).padEnd(120, "A")}`; await trackingLimit(request, `o1.${made}`, "open"); await publicPreferenceLimit(request, `pt1.${made}`, "page"); }
    expect([...redis.keys.keys()]).toEqual(["ratelimit:comm-track:open:ip:2001:db8:1:2::/64", "ratelimit:comm-pref:page:ip:2001:db8:1:2::/64"]);
    await trackingLimit(request, mintOpenToken({ tenantId: "t1", messageId: "m1" }), "open");
    await publicPreferenceLimit(request, mintPreferenceToken({ tenantId: "t1", recipientId: "r1", channel: "EMAIL" }), "page");
    expect([...redis.keys.keys()].filter((key) => key.includes(":tok:"))).toHaveLength(2);
  });
});

describe("the counters kept while Redis is away", () => {
  const count = (key: string, limit = 5) => checkRateLimit({ key, limit, windowSeconds: 900 });
  beforeEach(() => { redis.down = true; });
  it("are never more than ten thousand, and a new key is still let in and counted", async () => {
    for (let turn = 0; turn < 25_000; turn += 1) expect((await count(`flood:${turn}`, 600)).allowed).toBe(true);
    expect(rateLimitMemorySizeForTests()).toBeLessThanOrEqual(10_000);
    for (let turn = 0; turn < 5; turn += 1) expect((await count("login:new")).allowed).toBe(true);
    expect((await count("login:new")).allowed).toBe(false);
  });
  it("keep the one that is near its limit while a flood of new keys comes in", async () => {
    for (let turn = 0; turn < 6; turn += 1) await count("login:tried");
    for (let turn = 0; turn < 25_000; turn += 1) await count(`flood:${turn}`, 600);
    expect((await peekRateLimit({ key: "login:tried", limit: 5, windowSeconds: 900 })).allowed).toBe(false);
  });
});
