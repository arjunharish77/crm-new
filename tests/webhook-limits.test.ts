import { beforeEach, describe, expect, it, vi } from "vitest";

// ATK-09 (audit of January 2027): a stranger who knows the address of a real connector mustn't be able to use up the
// limit its provider needs. What was refused counts for the connection it came from, what was accepted for the connector.
const redis = vi.hoisted(() => ({ keys: new Map<string, number>() }));
vi.mock("ioredis", () => ({
  default: class {
    on() {}
    multi() {
      const chain = { incr: (key: string) => { redis.keys.set(key, (redis.keys.get(key) ?? 0) + 1); chain.key = key; return chain; }, expire: () => chain, ttl: () => chain, key: "", exec: async () => [[null, redis.keys.get(chain.key)], [null, 1], [null, 60]] };
      return chain;
    }
    async get(key: string) { return redis.keys.get(key) ?? null; }
    async ttl() { return 60; }
  },
}));
// Every sender proves itself with the word "right" where its real proof would be.
const PROOF = "x-hub-signature-256", ID = "3f0c9a52-6d1e-4b7a-9c35-0a1b2c3d4e5f";
const world = vi.hoisted(() => ({ worked: 0 }));
vi.mock("next/server", async (original) => ({ ...(await original<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/server/communications", () => ({ recordProviderWebhookForConfig: async ({ token }: { token: string }) => (token === "right" ? { ok: true, duplicate: false } : { ok: false, reason: "NOT_FOUND" }) }));
vi.mock("@/lib/server/capture/sources", () => ({ sourceBySender: async (_kind: string, _id: string, key: string) => (key === "right" ? { tenantId: "t1", isActive: true } : null) }));
vi.mock("@/lib/server/capture/intake", () => ({ keep: async () => ({ repeat: true }), processNow: vi.fn() }));
vi.mock("@/lib/server/capture/agency-system", () => ({ agencyBody: (_text: string, headers: Headers) => ({ key: headers.get("x-hub-signature-256"), values: {} }), agencyAnswer: async () => ({ status: 200, body: {} }) }));
vi.mock("@/lib/capture/google-lead", () => ({ googleLead: (text: string) => ({ key: JSON.parse(text).key }) }));
vi.mock("@/lib/server/capture/meta", () => ({
  processMetaNews: vi.fn(), receiveMetaHook: async (_id: string, _raw: Buffer, signature: string) => (signature === "right" ? { eventIds: [] } : null),
  verifyMetaHook: async (_id: string, search: URLSearchParams) => (search.get("key") === "right" ? "challenge" : null),
}));
vi.mock("@/lib/server/whatsapp/files", () => ({ fetchReceivedFiles: vi.fn() }));
vi.mock("@/lib/server/whatsapp/inbound", () => ({
  receiveWebhook: async (_id: string, _raw: Buffer, signature: string) => ({ result: signature === "right" ? "IGNORED" : "REFUSED" }), processWebhookEvents: vi.fn(),
  verifyWebhook: async (_id: string, search: URLSearchParams) => (search.get("key") === "right" ? "challenge" : null),
}));
vi.mock("@/lib/server/portals/payments/orders", () => ({ receiveMessage: async (_provider: string, _token: string, _raw: Buffer, headers: Headers) => (headers.get("x-hub-signature-256") === "right" ? { result: "DONE", payment: null } : { result: "REFUSED" }) }));
vi.mock("@/lib/server/portals/site", () => ({ hashToken: (value: string) => `hash of ${value.length}` }));
vi.mock("@/lib/server/inbound-webhooks", () => ({
  inboundWebhookMayBeReal: async () => true, captureInboundLead: async () => ({ duplicate: false, lead: { id: "l1" }, leadId: "l1" }),
  runVerifiedInboundWebhookRequest: async (_tenant: string, _raw: string, headers: { signature: string }, work: () => Promise<unknown>) => (headers.signature === "right" ? { ok: true, value: await work() } : { ok: false, reason: "INVALID_SIGNATURE" }),
}));
vi.mock("@/lib/server/signed-once", () => ({ answerSignedOnce: async (_signed: unknown, work: () => Promise<{ answer: Response }>) => (await work()).answer }));
vi.mock("@/lib/repositories/case-inbound-postgres", () => ({ captureInboundCaseMessage: async () => ({ status: "ROUTED", caseId: "c1" }) }));
vi.mock("@/lib/server/telephony-webhook", () => ({ verifyTelephonyWebhookRequest: async (_tenant: string, _raw: string, headers: { signature: string }) => (headers.signature === "right" ? { ok: true } : { ok: false, reason: "INVALID_SIGNATURE" }) }));
vi.mock("@/lib/server/telephony-call-updates", () => ({
  ingestSignedCallUpdate: async () => ({ callLogId: "c1", status: "ringing", deduped: false }),
  receiveCallUpdateForSetting: async ({ token }: { token: string }) => (token === "right" ? { ok: true, callLogId: "c1" } : { ok: false, reason: "INVALID_TOKEN" }),
}));
vi.mock("@/lib/server/telephony-inbound-routing", () => ({ lookupInboundRouteForSetting: async ({ token }: { token: string }) => (token === "right" ? { ok: true, answer: {} } : { ok: false, reason: "INVALID_TOKEN" }), routingAnswerText: () => "" }));
vi.mock("@/lib/server/plivo", () => ({
  PLIVO_CALLBACK_ACTIONS: ["event"], plivoNonceAlreadyUsed: async () => true, rememberPlivoNonce: vi.fn(),
  verifyPlivoRequest: async (request: Request) => ({ verified: request.headers.get("x-hub-signature-256") === "right", nonce: "n", config: {} }),
}));
vi.mock("@/lib/server/voice-bot-calls", () => ({ findVoiceBotCall: async () => null }));
vi.mock("@/lib/db/tenant-context", async (original) => ({ ...(await original<typeof import("@/lib/db/tenant-context")>()), runInWorkspace: (_tenant: string, work: () => unknown) => work() }));

process.env.REDIS_URL = "redis://127.0.0.1:6379";
import { forgetSendersForTests } from "@/lib/server/rate-limit-keys";
import { resetRateLimitMemoryForTests } from "@/lib/server/rate-limit";
import { POST as provider } from "@/app/api/communications/webhooks/provider/[configId]/[token]/route";
import { GET as whatsappCheck, POST as whatsapp } from "@/app/api/communications/webhooks/whatsapp/[connectionId]/route";
import { POST as agency } from "@/app/api/public/capture/agency/[sourceId]/route";
import { POST as google } from "@/app/api/public/capture/google-ads/[sourceId]/route";
import { GET as metaCheck, POST as meta } from "@/app/api/public/capture/meta/[connectionId]/route";
import { POST as gateway } from "@/app/api/public/portal-payments/[provider]/[token]/route";
import { POST as gatewayReturn } from "@/app/api/public/portal-payments/[provider]/[token]/return/route";
import { POST as leads } from "@/app/api/integrations/inbound/leads/[tenantId]/route";
import { POST as caseMessages } from "@/app/api/integrations/inbound/case-messages/[tenantId]/route";
import { POST as signedCalls } from "@/app/api/integrations/telephony/webhook/route";
import { POST as callUrl } from "@/app/api/integrations/telephony/webhook/u/[settingId]/[token]/route";
import { POST as routingUrl } from "@/app/api/integrations/telephony/routing/u/[settingId]/[token]/route";
import { POST as plivo } from "@/app/api/integrations/telephony/plivo/[tenantId]/[action]/route";

const PROVIDER = "192.0.2.1", STRANGER = "198.51.100.7";
const from = (ip: string, proof: string, method = "POST") => new Request(`https://crm.example/x?callId=c&source=ring&key=${proof}`, {
  method, headers: { "x-forwarded-for": ip, "content-type": "application/json", "content-length": "90", [PROOF]: proof, "x-webhook-signature": proof },
  ...(method === "POST" ? { body: JSON.stringify({ key: proof, tenantId: ID, channel: "EMAIL", fromAddress: "a@example.com", body: "x", name: "A" }) } : {}),
});
const at = <T>(params: T) => ({ params: Promise.resolve(params) });
/** name, how it is called, how many refused ones a connection has in a minute, the connector's own limit, its counter. */
const webhooks: Array<[string, (ip: string, proof: string) => Promise<Response>, number, number, string]> = [
  ["a message provider", (ip, proof) => provider(from(ip, proof), at({ configId: ID, token: proof })), 600, 600, `provider-webhook:${ID}`],
  ["WhatsApp", (ip, proof) => whatsapp(from(ip, proof), at({ connectionId: ID })), 6000, 6000, `whatsapp-webhook:${ID}`],
  ["WhatsApp's check", (ip, proof) => whatsappCheck(from(ip, proof, "GET"), at({ connectionId: ID })), 60, 60, `whatsapp-webhook-check:${ID}`],
  ["an agency", (ip, proof) => agency(from(ip, proof), at({ sourceId: ID })), 300, 300, `capture-agency:${ID}`],
  ["Google Ads", (ip, proof) => google(from(ip, proof), at({ sourceId: ID })), 600, 600, `capture-google:${ID}`],
  ["Meta", (ip, proof) => meta(from(ip, proof), at({ connectionId: ID })), 1200, 1200, `capture-meta:${ID}`],
  ["Meta's check", (ip, proof) => metaCheck(from(ip, proof, "GET"), at({ connectionId: ID })), 60, 60, `capture-meta-check:${ID}`],
  ["a payment gateway", (ip, proof) => gateway(from(ip, proof), at({ provider: "payu", token: "a".repeat(40) })), 1200, 1200, "portal-gateway:hash of 40"],
  ["a payment gateway's way back", (ip, proof) => gatewayReturn(from(ip, proof), at({ provider: "payu", token: "a".repeat(40) })), 1200, 1200, "portal-gateway:hash of 40"],
  ["signed leads", (ip, proof) => leads(from(ip, proof), at({ tenantId: ID })), 600, 6000, `inbound-lead:${ID}`],
  ["signed case messages", (ip, proof) => caseMessages(from(ip, proof), at({ tenantId: ID })), 600, 6000, `inbound-case:${ID}`],
  ["signed call updates", (ip, proof) => signedCalls(from(ip, proof)), 600, 6000, `telephony-webhook:${ID}`],
  ["Plivo", (ip, proof) => plivo(from(ip, proof), at({ tenantId: ID, action: "event" })), 1200, 6000, `plivo-webhook:${ID}`],
];

beforeEach(() => { redis.keys.clear(); forgetSendersForTests(); resetRateLimitMemoryForTests(); world.worked = 0; });
const fill = (key: string, count: number) => redis.keys.set(`ratelimit:${key}`, count);

describe("a webhook whose address a stranger knows", () => {
  it.each(webhooks)("%s: the stranger runs out of tries, the real sender doesn't notice", async (_name, call, refused, _accepted, own) => {
    expect((await call(PROVIDER, "right")).status).toBe(200);
    expect(redis.keys.get(`ratelimit:${own}`)).toBe(1);
    const first = await call(STRANGER, "wrong");
    expect([400, 401, 403, 404]).toContain(first.status);
    // Nothing of it in the connector's counter.
    expect(redis.keys.get(`ratelimit:${own}`)).toBe(1);
    const [theirs] = [...redis.keys.keys()].filter((key) => key.includes(STRANGER));
    redis.keys.set(theirs, refused - 1);
    expect((await call(STRANGER, "wrong")).status).toBe(first.status);
    expect((await call(STRANGER, "wrong")).status).toBe(429);
    for (let turn = 0; turn < 5; turn += 1) expect((await call(PROVIDER, "right")).status).toBe(200);
  });
  it("600 wrong requests to a message provider's address leave its next receipt through", async () => {
    const [, call] = webhooks[0];
    for (let turn = 0; turn < 2; turn += 1) await call(PROVIDER, "right");
    for (let turn = 0; turn < 600; turn += 1) await call(STRANGER, "wrong");
    expect((await call(PROVIDER, "right")).status).toBe(200);
  });
  it.each(webhooks)("%s: a real sender still has its own limit", async (_name, call, _refused, accepted, own) => {
    await call(PROVIDER, "right");
    fill(own, accepted - 1);
    expect((await call(PROVIDER, "right")).status).toBe(200);
    expect((await call(PROVIDER, "right")).status).toBe(429);
  });
  it.each(webhooks)("%s: refusals of an address nobody has proved don't touch one that was", async (_name, call, refused) => {
    await call(PROVIDER, "right");
    // Another workspace's broken connection, sent from the same servers of the same provider.
    for (const area of ["provider-webhook", "whatsapp-webhook", "capture-agency", "capture-google", "capture-meta", "portal-gateway", "inbound-lead", "telephony-webhook", "plivo-webhook"]) fill(`${area}:refused:${PROVIDER}`, refused);
    expect((await call(PROVIDER, "right")).status).toBe(200);
  });
  it.each([
    ["call updates", (ip: string, proof: string) => callUrl(from(ip, proof), at({ settingId: ID, token: proof }))],
    ["the routing question", (ip: string, proof: string) => routingUrl(from(ip, proof), at({ settingId: ID, token: proof }))],
  ] as const)("the secret address for %s: wrong ones run out per connection", async (_name, call) => {
    expect((await call(PROVIDER, "right")).status).toBe(200);
    expect((await call(STRANGER, "wrong")).status).toBe(404);
    const [theirs] = [...redis.keys.keys()].filter((key) => key.includes(STRANGER));
    redis.keys.set(theirs, 600);
    expect((await call(STRANGER, "wrong")).status).toBe(429);
    expect((await call(PROVIDER, "right")).status).toBe(200);
  });
});
