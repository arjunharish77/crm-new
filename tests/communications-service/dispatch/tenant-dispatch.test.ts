import { describe, expect, it } from "vitest";
import { ClaimedMessage, ClaimRequest, PayloadResponse } from "../../../packages/communication-contracts/src/index";
import { MemoryMetrics } from "../../../apps/communications/src/dispatch/metrics";
import { processClaim, splitFrom, tenantCategoryFor, type PipelineDeps } from "../../../apps/communications/src/dispatch/pipeline";
import { createOutcomeReporter, MemoryPendingReports } from "../../../apps/communications/src/dispatch/reporter";
import type { ClaimedWork, CrmOperations, DispatchSendRequest } from "../../../apps/communications/src/dispatch/types";
import { DEFAULT_LATENCY_TARGETS } from "../../../apps/communications/src/limits/settings";
import { createScopedDispatchSender, createTenantDispatchSender } from "../../../apps/communications/src/sender-dispatch";
import { createTenantSesAdapter, createTenantSesApi, encodeTenantDisplayName } from "../../../apps/communications/src/ses/tenant-adapter";
import { createCrmOperations } from "../../../apps/communications/src/crm-client/operations";
import { makeSecretsDir, silentLog } from "../helpers";
import { fakeApi, settingsFor, STAFF, TEST_ACCOUNT_ID } from "../ses/fixtures";
import { claimFor, FakeSender, MemoryAttemptStore, PROVIDER } from "./fakes";

// P2 WP-J: the service's tenant path. A TENANT claim carries its workspace binding (from the CRM's
// rows), its payload is the snapshot with the exact header values, the attempt row is TENANT-scoped
// with the claim's tenant id (0172 key, 0183 fence), and the send goes to WP-F's tenant adapter with
// the RFC 8058 pair. The platform path is unchanged.
const OPAQUE = "abcdefghijkl";
const TX = `unnatify-prod-tenant-${OPAQUE}-tx`;
const BINDING = { tenantId: "tenant_a", sesTenantRef: OPAQUE, sesTenantName: `unnatify-prod-tenant-${OPAQUE}`, verifiedDomains: ["acme.com"] };
const ONE_CLICK = "<https://crm.example.test/api/public/comm/unsubscribe/pt1.k1.abc>";

function tenantClaim(overrides: Partial<ClaimedWork> = {}): ClaimedWork {
  return claimFor({ scope: "TENANT", workload: "campaign", sender: { from: "news@acme.com" }, configurationSet: `unnatify-prod-tenant-${OPAQUE}-mkt`, recipient: STAFF, tenant: BINDING, ...overrides });
}

function env(payloadFrom = "Acme News <news@acme.com>") {
  const attempts = new MemoryAttemptStore();
  attempts.fence = () => true;
  const sender = new FakeSender();
  const reports: unknown[] = [];
  const crm: CrmOperations = {
    claim: async () => [],
    eligibility: async () => ({ ok: true }),
    payload: async () => ({ subject: "News", html: "<p>News</p>", text: "News", headers: { from: payloadFrom, listUnsubscribe: ONE_CLICK, listUnsubscribePost: "List-Unsubscribe=One-Click" } }),
    reportOutcome: async report => void reports.push(report),
    releaseClaim: async () => ({ released: true, status: "QUEUED" }),
  };
  const { log } = silentLog();
  const deps: PipelineDeps = {
    crm, sender, attempts,
    limiter: { acquire: async () => ({ kind: "granted", mode: "redis", source: "shared", budget: null as never }) },
    reporter: createOutcomeReporter({ crm, pending: new MemoryPendingReports(), log }),
    provider: PROVIDER, log, metrics: new MemoryMetrics(), alerts: null, targets: DEFAULT_LATENCY_TARGETS, sleep: async () => {},
  };
  return { attempts, sender, reports, deps };
}

describe("tenant claims in the contracts", () => {
  it("a TENANT claim needs its binding and a PLATFORM claim may not carry one; requests never carry a tenant id", () => {
    const tenant = tenantClaim();
    expect(ClaimedMessage.safeParse(tenant).success).toBe(true);
    expect(ClaimedMessage.safeParse({ ...tenant, tenant: undefined }).success).toBe(false);
    expect(ClaimedMessage.safeParse(claimFor({ tenant: BINDING })).success).toBe(false);
    expect(ClaimedMessage.safeParse({ ...tenant, tenant: { ...BINDING, sesTenantName: "unnatify-platform" } }).success).toBe(false);
    expect(ClaimRequest.safeParse({ contractVersion: 1, workload: "transactional", batchSize: 5, includeTenant: true }).success).toBe(true);
    expect(ClaimRequest.safeParse({ contractVersion: 1, workload: "transactional", batchSize: 5, tenantId: "tenant_a" }).success).toBe(false);
    expect(PayloadResponse.safeParse({ contractVersion: 1, subject: "s", html: "", text: "t", headers: { from: "A <a@acme.com>", listUnsubscribe: "<http://x.test/u>" } }).success).toBe(false);
    expect(PayloadResponse.safeParse({ contractVersion: 1, subject: "s", html: "", text: "t", headers: { from: "A <a@acme.com>\r\nBcc: x@y" } }).success).toBe(false);
  });

  it("the sender asks for tenant claims only while its tenant adapter is usable", async () => {
    const bodies: unknown[] = [];
    const client = { call: async (_op: string, body: unknown) => (bodies.push(body), { ok: true as const, data: { contractVersion: 1, claims: [] } }) };
    let usable = false;
    const ops = createCrmOperations(client as never, { includeTenant: () => usable });
    await ops.claim({ workload: "transactional", batchSize: 2 });
    usable = true;
    await ops.claim({ workload: "transactional", batchSize: 2 });
    expect(bodies).toEqual([
      { contractVersion: 1, workload: "transactional", batchSize: 2 },
      { contractVersion: 1, workload: "transactional", batchSize: 2, includeTenant: true },
    ]);
  });
});

describe("tenant dispatch pipeline", () => {
  it("TENANT attempt with the claim's tenant id, then the tenant send with the binding and the List-Unsubscribe pair", async () => {
    const e = env();
    const claim = tenantClaim();
    const result = await processClaim({ claim, claimedAt: Date.now() }, e.deps);
    expect(result).toMatchObject({ status: "SENT", outcome: "ACCEPTED" });
    expect(e.attempts.attempts).toHaveLength(1);
    expect(e.attempts.attempts[0]).toMatchObject({ scope: "TENANT", tenantId: "tenant_a", targetId: claim.intentRef, configurationSet: claim.configurationSet });
    const sent = e.sender.calls[0].request as DispatchSendRequest;
    expect(sent).toMatchObject({ scope: "TENANT", category: "MARKETING", from: "news@acme.com", tenant: { binding: BINDING, fromName: "Acme News", listUnsubscribe: ONE_CLICK, listUnsubscribePost: "List-Unsubscribe=One-Click" } });
    expect(e.reports).toHaveLength(1);
  });

  it("a payload whose From is not the claimed sender is never sent (no attempt row)", async () => {
    const e = env("Other <other@evil.test>");
    expect(await processClaim({ claim: tenantClaim(), claimedAt: Date.now() }, e.deps)).toEqual({ status: "SKIPPED", reason: "PAYLOAD_SENDER_MISMATCH" });
    expect(e.attempts.attempts).toHaveLength(0);
    expect(e.sender.calls).toHaveLength(0);
  });

  it("helpers: From parsing and workload categories", () => {
    expect(splitFrom("Acme News <News@Acme.com>")).toEqual({ name: "Acme News", address: "news@acme.com" });
    expect(splitFrom("news@acme.com")).toEqual({ name: null, address: "news@acme.com" });
    expect(splitFrom("not an address")).toBeNull();
    expect([tenantCategoryFor("transactional"), tenantCategoryFor("interactive"), tenantCategoryFor("campaign")]).toEqual(["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"]);
  });
});

describe("scoped sender", () => {
  const tenantSendRequest = (): DispatchSendRequest => ({
    scope: "TENANT", category: "TRANSACTIONAL", workload: "transactional", intentRef: "obx_0001", attemptId: "att_0001", correlationId: "att.att_0001",
    to: STAFF, from: "sales@acme.com", configurationSet: TX, subject: "Quote", text: "Here", tenant: { binding: BINDING, fromName: "Acme, Sales Team" },
  });

  it("no tenant adapter: held TENANT_SEND_DISABLED without a network call; platform requests never reach the tenant sender", async () => {
    expect(await createTenantDispatchSender(null).send(tenantSendRequest())).toEqual({ outcome: "TRANSIENT", errorCode: "TENANT_SEND_DISABLED", retryAfterSeconds: 300, networkCallMade: false });
    const platform = new FakeSender();
    const tenant = new FakeSender();
    const scoped = createScopedDispatchSender(platform, tenant);
    await scoped.send({ ...tenantSendRequest(), scope: "PLATFORM", category: "SYSTEM", tenant: undefined });
    await scoped.send(tenantSendRequest());
    expect([platform.calls.length, tenant.calls.length]).toEqual([1, 1]);
  });

  it("the tenant adapter sends the snapshot's List-Unsubscribe headers and an encoded display name; refuses a bad header", async () => {
    const fake = fakeApi();
    fake.callerAccount = TEST_ACCOUNT_ID;
    const files = makeSecretsDir({ comm_aws_sender_tenant: "[comm-send-tenant]\naws_access_key_id = AKIATESTTENANTSEND04\naws_secret_access_key = tenantSendSecretValue0123456789abcdefghi\n" });
    const ses = settingsFor({ COMM_SES_SEND_MODE: "allowlist" });
    const api = createTenantSesApi({ settings: ses, secretsDir: files.dir, env: {}, sdk: () => fake });
    files.cleanup();
    const { log } = silentLog();
    const adapter = createTenantSesAdapter({ ses, tenant: { enabled: true }, api, log });
    const sender = createTenantDispatchSender(adapter);
    const ok = await sender.send({ ...tenantSendRequest(), workload: "campaign", category: "MARKETING", configurationSet: `unnatify-prod-tenant-${OPAQUE}-mkt`,
      tenant: { binding: BINDING, fromName: "Acme, Sales Team", listUnsubscribe: ONE_CLICK, listUnsubscribePost: "List-Unsubscribe=One-Click" } });
    expect(ok.outcome).toBe("ACCEPTED");
    const input = fake.sent[0];
    expect(input.Content.Simple.Headers).toEqual([{ Name: "List-Unsubscribe", Value: ONE_CLICK }, { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" }]);
    expect(input.FromEmailAddress).toBe(`=?UTF-8?B?${Buffer.from("Acme, Sales Team").toString("base64")}?= <sales@acme.com>`);
    expect(input).toMatchObject({ TenantName: BINDING.sesTenantName, ConfigurationSetName: `unnatify-prod-tenant-${OPAQUE}-mkt` });
    const bad = await sender.send({ ...tenantSendRequest(), tenant: { binding: BINDING, listUnsubscribe: "<http://insecure.test/u>" } });
    expect(bad).toMatchObject({ outcome: "REJECTED", errorCode: "SES_HEADER_INVALID", networkCallMade: false });
    expect(fake.sent).toHaveLength(1);
  });

  it("display names: plain stays plain, punctuation and non-ASCII are encoded, injection refused", () => {
    expect(encodeTenantDisplayName("Acme Sales")).toBe("Acme Sales");
    expect(encodeTenantDisplayName("Ünnati Vidya")).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    expect(encodeTenantDisplayName("Evil\r\nBcc: x")).toBeNull();
    expect(encodeTenantDisplayName("a <b@c.d>")).toBeNull();
    expect(encodeTenantDisplayName("")).toBeNull();
  });
});
