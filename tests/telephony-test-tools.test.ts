import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), queryOneAsSystem: vi.fn() }));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
const leadsRepoMocks = vi.hoisted(() => ({ getLeadForTenant: vi.fn(), createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const opportunitiesRepoMocks = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn() }));
const telephonyWebhookMocks = vi.hoisted(() => ({ recordTelephonyCallEvent: vi.fn(), checkTelephonyComplianceForCall: vi.fn() }));
const transport = vi.hoisted(() => ({ sendTelephonyRequest: vi.fn() }));
const rate = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));

vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/phone", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/server/phone")>(), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/repositories/leads-postgres", () => leadsRepoMocks);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunitiesRepoMocks);
vi.mock("@/lib/server/telephony-webhook", () => telephonyWebhookMocks);
vi.mock("@/lib/server/telephony-transport", () => transport);
vi.mock("@/lib/server/rate-limit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/rate-limit")>()), ...rate }));
vi.mock("@/lib/server/date-format", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/date-format")>()), getTenantTimeZone: async () => "Asia/Kolkata" }));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()), assertSafeOutboundUrl: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
}));

import { previewClickToCallRequest } from "@/lib/server/telephony-click-to-call";
import { sealSecret } from "@/lib/server/secret-encryption";
import { POST as previewRoute } from "@/app/api/integrations/telephony/test/preview/route";
import { POST as callRoute } from "@/app/api/integrations/telephony/test/call/route";
import { POST as simulateRoute } from "@/app/api/integrations/telephony/test/simulate-update/route";
import { GET as samplesRoute } from "@/app/api/integrations/telephony/samples/route";

const admin = { id: "user-1", tenantId: "tenant-a", isTenantAdmin: true } as any;
const rep = { id: "user-2", tenantId: "tenant-a" } as any;
const ok = (text: string, status = 200) => ({ status, ok: status < 400, headers: new Headers(), text, truncated: false });
const post = (body: unknown) => new Request("http://localhost/api/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function primeSaved(config: Record<string, unknown>, row: Record<string, unknown> = {}) {
  dbMocks.queryOne.mockImplementation(async (sql: string) => {
    if (sql.includes('"IntegrationSetting"')) return { id: "setting-1", isActive: true, config, webhookToken: "t".repeat(64), ...row };
    if (sql.includes('from "User"')) return { name: "Ravi", email: "ravi@example.com", phone: "" };
    return null;
  });
}

beforeEach(() => {
  for (const mock of [dbMocks.queryOne, dbMocks.execute, dbMocks.queryOneAsSystem, leadsRepoMocks.getLeadForTenant, opportunitiesRepoMocks.getOpportunityForTenant, transport.sendTelephonyRequest]) mock.mockReset();
  dbMocks.query.mockReset().mockResolvedValue([]);
  leadsRepoMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  telephonyWebhookMocks.recordTelephonyCallEvent.mockReset().mockResolvedValue({ id: "log-1" });
  telephonyWebhookMocks.checkTelephonyComplianceForCall.mockReset().mockResolvedValue({ allowed: true });
  rate.checkRateLimit.mockReset().mockResolvedValue({ allowed: true });
  auth.requireCurrentUser.mockReset().mockResolvedValue(admin);
});

describe("preview of unsaved settings", () => {
  it("previews the draft, not the saved settings, and never sends or logs", async () => {
    primeSaved({ provider: "custom", clickToCallUrl: "https://old.example.com/call", connectorApiKeyEncrypted: sealSecret("k3y", { purpose: "telephony.connector_api_key", tenantId: "tenant-1" }) });
    const preview = await previewClickToCallRequest(admin, {
      provider: "custom", clickToCallUrl: "https://new.example.com/call?key={{connector.apiKey}}", clickToCallMethod: "GET", clickToCallRequestType: "QUERY",
      clickToCallTemplate: '{"to":"{{lead.phone.national}}","ref":"{{call.id}}"}',
    }, { phoneNumber: "9876543210" });
    const url = new URL(preview.request!.url);
    expect(url.origin).toBe("https://new.example.com");
    expect(url.searchParams.get("to")).toBe("9876543210");
    expect(url.searchParams.get("ref")).toBe("(assigned when the call is placed)");
    expect(preview.request!.url).not.toContain("k3y");
    // The draft sends {{connector.apiKey}} to another server, so the saved key is left out (review fix 4).
    expect(preview.warnings).toEqual(["The request now goes to a different server and uses {{connector.apiKey}}, so the saved API key can't be kept. Type the API key again."]);
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(telephonyWebhookMocks.recordTelephonyCallEvent).not.toHaveBeenCalled();
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("uses the saved API key when the draft leaves it blank, and a new one when typed, masking both", async () => {
    primeSaved({ provider: "custom", clickToCallUrl: "https://d.example.com/old", connectorApiKeyEncrypted: sealSecret("saved-key", { purpose: "telephony.connector_api_key", tenantId: "tenant-1" }) });
    const draft = { provider: "custom", clickToCallUrl: "https://d.example.com/call?k={{connector.apiKey}}", clickToCallMethod: "GET", clickToCallRequestType: "QUERY" };
    const kept = await previewClickToCallRequest(admin, draft, { phoneNumber: "9876543210" });
    expect(kept.request!.url).not.toContain("saved-key");
    expect(kept.request!.url).toContain("••••••");
    const typed = await previewClickToCallRequest(admin, { ...draft, connectorApiKey: "brand-new" }, { phoneNumber: "9876543210" });
    expect(JSON.stringify(typed)).not.toContain("brand-new");
  });

  it("never shows header values, saved or typed", async () => {
    primeSaved({ provider: "custom", clickToCallHeaders: [{ key: "X-Token", value: sealSecret("saved-secret", { purpose: "telephony.connector_api_key", tenantId: "tenant-1" }) }] });
    const preview = await previewClickToCallRequest(admin, {
      provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallMethod: "POST", clickToCallRequestType: "JSON",
      clickToCallHeaders: [{ key: "X-Token", value: "" }, { key: "Authorization", value: "Bearer typed-secret" }],
    }, { phoneNumber: "9876543210" });
    expect(Object.keys(preview.request!.headers)).toEqual(expect.arrayContaining(["X-Token", "Authorization"]));
    expect(JSON.stringify(preview)).not.toMatch(/saved-secret|typed-secret/);
  });

  it("returns validation problems as warnings instead of throwing", async () => {
    primeSaved({ provider: "custom" });
    const preview = await previewClickToCallRequest(admin, { provider: "custom", clickToCallUrl: "http://insecure.example.com/call", clickToCallMethod: "POST", clickToCallRequestType: "JSON" }, { phoneNumber: "9876543210" });
    expect(preview.warnings).toContain("Web addresses must start with https://.");
    const bad = await previewClickToCallRequest(admin, { provider: "custom", clickToCallUrl: "https://d.example.com/c", clickToCallMethod: "POST", clickToCallRequestType: "JSON", clickToCallTemplate: "{not json" }, { phoneNumber: "9876543210" });
    expect(bad.warnings[0]).toMatch(/isn't valid JSON/);
  });

  it("lists merge fields with no value as warnings", async () => {
    primeSaved({ provider: "custom" });
    const preview = await previewClickToCallRequest(admin, { provider: "custom", clickToCallUrl: "https://d.example.com/c", clickToCallMethod: "POST", clickToCallRequestType: "JSON", clickToCallTemplate: '{"x":"{{nope.field}}"}' }, { phoneNumber: "9876543210" });
    expect(preview.warnings.join(" ")).toContain("nope.field");
  });

  it("shows who Plivo would dial instead of an HTTP request", async () => {
    primeSaved({ provider: "plivo", outboundCallerId: "+918045000000", defaultAgentNumber: "+919000000001" });
    const preview = await previewClickToCallRequest(admin, { provider: "plivo", outboundCallerId: "+918045000000", defaultAgentNumber: "+919000000001" }, { phoneNumber: "9876543210" });
    expect(preview.request).toBeNull();
    expect(preview.plivo).toEqual({ from: "+918045000000", agent: "+919000000001", customer: "+919876543210" });
  });

  it("previews the outcome push with its header values hidden", async () => {
    primeSaved({ provider: "custom" });
    const preview = await previewClickToCallRequest(admin, {
      provider: "custom", clickToCallUrl: "https://d.example.com/c", clickToCallMethod: "POST", clickToCallRequestType: "JSON",
      callDispositionEnabled: true, callDispositionUrl: "https://d.example.com/outcome", callDispositionMethod: "POST", callDispositionRequestType: "JSON",
      callDispositionTemplate: '{"outcome":"{{disposition.name}}"}', callDispositionHeaders: [{ key: "X-Key", value: "outcome-secret" }],
    }, { phoneNumber: "9876543210" });
    expect(JSON.parse(preview.outcomePush!.body!)).toEqual({ outcome: "Interested" });
    expect(JSON.stringify(preview)).not.toContain("outcome-secret");
  });

  it("route: rejects non-admins, bad bodies, and answers with the request", async () => {
    auth.requireCurrentUser.mockResolvedValue(rep);
    expect((await previewRoute(post({ config: {}, phoneNumber: "9876543210" }))).status).toBe(403);
    auth.requireCurrentUser.mockResolvedValue(admin);
    expect((await previewRoute(post({ phoneNumber: "9876543210" }))).status).toBe(400);
    expect((await previewRoute(post({ config: {} }))).status).toBe(400);
    primeSaved({ provider: "custom" });
    const response = await previewRoute(post({ config: { provider: "custom", clickToCallUrl: "https://d.example.com/c", clickToCallMethod: "POST", clickToCallRequestType: "JSON" }, phoneNumber: "9876543210" }));
    expect(response.status).toBe(200);
    expect((await response.json()).request.url).toBe("https://d.example.com/c");
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
  });
});

describe("placing a test call", () => {
  const custom = { provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallMethod: "POST", clickToCallRequestType: "JSON" };

  it("refuses without confirm: true, and dials nothing", async () => {
    primeSaved(custom);
    for (const body of [{ phoneNumber: "9876543210" }, { phoneNumber: "9876543210", confirm: "true" }, { phoneNumber: "9876543210", confirm: false }]) {
      const response = await callRoute(post(body));
      expect(response.status).toBe(400);
      expect((await response.json()).message).toContain("Confirm the test call");
    }
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(telephonyWebhookMocks.recordTelephonyCallEvent).not.toHaveBeenCalled();
  });

  it("is admin-only", async () => {
    primeSaved(custom);
    auth.requireCurrentUser.mockResolvedValue(rep);
    expect((await callRoute(post({ phoneNumber: "9876543210", confirm: true }))).status).toBe(403);
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
  });

  it("places the call with the saved settings through the compliance gate, marks it as a test and audits it", async () => {
    primeSaved(custom);
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok("success"));
    const response = await callRoute(post({ phoneNumber: "9876543210", confirm: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ executed: true, success: true, callLogId: "log-1" });
    expect(telephonyWebhookMocks.checkTelephonyComplianceForCall).toHaveBeenCalledWith("tenant-a", "+919876543210", expect.anything());
    expect(telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0][1].metadata).toMatchObject({ test: true, source: "click-to-call" });
    expect(transport.sendTelephonyRequest).toHaveBeenCalledTimes(1);
    expect(leadsRepoMocks.createAuditLog).toHaveBeenCalledWith(admin, "CREATE", "TELEPHONY_TEST_CALL", "log-1", null, null, expect.objectContaining({ toEnding: "3210", success: true }));
  });

  it("does not dial a number that is do-not-call or in quiet hours, and says why", async () => {
    primeSaved(custom);
    telephonyWebhookMocks.checkTelephonyComplianceForCall.mockResolvedValue({ allowed: false, reason: "QUIET_HOURS" });
    const response = await callRoute(post({ phoneNumber: "9876543210", confirm: true }));
    expect(await response.json()).toMatchObject({ blocked: true, blockReason: "QUIET_HOURS", executed: false });
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(leadsRepoMocks.createAuditLog).toHaveBeenCalledWith(admin, "CREATE", "TELEPHONY_TEST_CALL", expect.anything(), null, null, expect.objectContaining({ blocked: true, blockReason: "QUIET_HOURS" }));
  });

  it("limits how often test calls can be placed", async () => {
    primeSaved(custom);
    rate.checkRateLimit.mockResolvedValue({ allowed: false });
    expect((await callRoute(post({ phoneNumber: "9876543210", confirm: true }))).status).toBe(429);
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
  });

  it("the normal rep click-to-call result is unchanged (no test marker in the log)", async () => {
    primeSaved(custom);
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok("success"));
    const { buildClickToCallPayloadForTenant } = await import("@/lib/server/telephony-click-to-call");
    await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210" });
    expect(telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0][1].metadata).not.toHaveProperty("test");
  });
});

describe("simulating a call update", () => {
  const primeReadOnly = (config: Record<string, unknown>) => {
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('"IntegrationSetting"')) return { id: "setting-1", isActive: true, config, webhookToken: "t".repeat(64) };
      if (sql.includes('from "TelephonyCallLog"')) return { id: "log-9", provider: "custom", callId: "x", status: "dialing" };
      return null;
    });
  };
  const writes = () => [...dbMocks.query.mock.calls, ...dbMocks.queryOne.mock.calls, ...dbMocks.execute.mock.calls, ...dbMocks.queryOneAsSystem.mock.calls]
    .map(([sql]) => String(sql).trim().toLowerCase()).filter((sql) => !sql.startsWith("select"));

  it("maps with the draft field map and status map, not the saved ones", async () => {
    primeReadOnly({ provider: "custom", callUpdateFieldMap: { status: "state" }, callStatusMappings: [{ provider: "BUSY", crm: "busy" }] });
    const response = await simulateRoute(post({
      contentType: "form", payload: "cid=C-77&dialstatus=CUSTOMER_BUSY",
      config: { callUpdateFieldMap: { providerCallId: "cid", status: "dialstatus" }, callStatusMappings: [{ provider: "CUSTOMER_BUSY", crm: "no-answer" }] },
    }));
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.normalized).toMatchObject({ providerCallId: "C-77", status: "no-answer", rawStatus: "CUSTOMER_BUSY" });
    expect(result.unmappedStatus).toBeNull();
    expect(result.wouldMatch).toMatchObject({ matchedBy: "provider-call-id", callLogId: "log-9" });
  });

  it("reports an unmapped status word", async () => {
    primeReadOnly({ provider: "custom" });
    const result = await (await simulateRoute(post({ contentType: "json", payload: '{"callId":"C1","status":"CUSTOMER_BUSY"}' }))).json();
    expect(result.unmappedStatus).toBe("CUSTOMER_BUSY");
    expect(result.normalized.status).toBeNull();
  });

  it("writes nothing: no call log, activity, automation or notification, only selects", async () => {
    primeReadOnly({ provider: "custom" });
    const bodies = [
      { contentType: "json", payload: '{"callId":"C1","status":"ANSWER","direction":"in","from":"9876543210","duration":"30"}' },
      { contentType: "form", payload: "callId=C1&status=NOANSWER" },
      { contentType: "query", payload: "?callId=C1&status=BUSY" },
    ];
    for (const body of bodies) expect((await simulateRoute(post(body))).status).toBe(200);
    expect(telephonyWebhookMocks.recordTelephonyCallEvent).not.toHaveBeenCalled();
    expect(dbMocks.execute).not.toHaveBeenCalled();
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(leadsRepoMocks.createAuditLog).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it("rejects an unreadable or empty payload, and non-admins", async () => {
    primeReadOnly({ provider: "custom" });
    expect((await simulateRoute(post({ contentType: "json", payload: "[1,2" }))).status).toBe(400);
    expect((await simulateRoute(post({ contentType: "json", payload: "  " }))).status).toBe(400);
    auth.requireCurrentUser.mockResolvedValue(rep);
    expect((await simulateRoute(post({ contentType: "json", payload: "{}" }))).status).toBe(403);
  });
});

describe("samples route", () => {
  it("is admin-only and builds samples from the saved field map", async () => {
    primeSaved({ provider: "custom", callUpdateFieldMap: { providerCallId: "callid" } });
    auth.requireCurrentUser.mockResolvedValue(rep);
    expect((await samplesRoute(new Request("http://localhost/api/integrations/telephony/samples"))).status).toBe(403);
    auth.requireCurrentUser.mockResolvedValue(admin);
    const response = await samplesRoute(new Request("http://localhost/api/integrations/telephony/samples"));
    const { samples } = await response.json();
    expect(samples.map((sample: any) => sample.id)).toEqual(["secret-json", "secret-form", "secret-get", "signed-json"]);
    expect(samples[0].url).toContain("/webhook/u/setting-1/");
    expect(samples[0].body).toContain('"callid":"MC-1001"');
  });

  it("gives only the signed sample to a workspace on Plivo", async () => {
    primeSaved({ provider: "plivo" });
    const { samples } = await (await samplesRoute(new Request("http://localhost/api/integrations/telephony/samples"))).json();
    expect(samples.map((sample: any) => sample.id)).toEqual(["signed-json"]);
  });
});

// G5 Q4: header values are write-only and the signing secret is only shown by rotate/Reveal, so no
// Test-tab or samples answer may carry either. Sealing goes through telephony-secrets.ts.
describe("no test-tool answer carries a header value or the signing secret (G5 Q4)", () => {
  const HEADER_SECRET = "Bearer hdr-secret-555";
  const PUSH_SECRET = "push-hdr-secret-666";
  const SIGNING_SECRET = "whsec-signing-secret-777";
  const saved = async () => {
    const { sealTelephonySecrets } = await import("@/lib/server/telephony-secrets");
    return sealTelephonySecrets({
      provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallMethod: "POST", clickToCallRequestType: "JSON",
      clickToCallHeaders: [{ key: "Authorization", value: HEADER_SECRET }],
      callDispositionEnabled: true, callDispositionUrl: "https://d.example.com/outcome", callDispositionMethod: "POST", callDispositionRequestType: "JSON",
      callDispositionHeaders: [{ key: "X-Push-Key", value: PUSH_SECRET }],
      webhookSecret: SIGNING_SECRET,
    }, "tenant-a", "setting-1");
  };
  const leaks = (text: string) => [HEADER_SECRET, PUSH_SECRET, SIGNING_SECRET].filter((secret) => text.includes(secret)).concat(/"v[12]:/.test(text) ? ["ciphertext"] : []);

  it("preview with the screen's kept markers (as GET sends them) shows header names, never values", async () => {
    const config = await saved();
    primeSaved(config);
    const { telephonyConfigForBrowser } = await import("@/lib/server/telephony-secret-view");
    const { draftFromServer } = await import("@/app/dashboard/settings/integrations/phone-system/telephony-draft");
    const { previewRequestBody } = await import("@/app/dashboard/settings/integrations/phone-system/test-tab-helpers");
    const draft = draftFromServer({ config: telephonyConfigForBrowser(config), isActive: true });
    const response = await previewRoute(post(previewRequestBody(draft, "9876543210", "")));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(leaks(text)).toEqual([]);
    const body = JSON.parse(text);
    expect(Object.keys(body.request.headers)).toContain("Authorization");
    expect(Object.keys(body.outcomePush.headers)).toContain("X-Push-Key");
    expect(body.warnings).toEqual([]);
  });

  it("a test call sends the saved header value to the dialler but never back to the browser", async () => {
    primeSaved(await saved());
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok("success"));
    const response = await callRoute(post({ phoneNumber: "9876543210", confirm: true }));
    expect(response.status).toBe(200);
    expect(leaks(await response.text())).toEqual([]);
    expect(transport.sendTelephonyRequest.mock.calls[0][1].headers.Authorization).toBe(HEADER_SECRET);
    expect(leaks(JSON.stringify(leadsRepoMocks.createAuditLog.mock.calls))).toEqual([]);
  });

  it("preview leaves stored header values and the stored key out when the request moves to another server (review fix 4)", async () => {
    const { sealTelephonySecrets } = await import("@/lib/server/telephony-secrets");
    const config = sealTelephonySecrets({
      provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallMethod: "GET", clickToCallRequestType: "QUERY",
      clickToCallTemplate: '{"k":"{{connector.apiKey}}"}', clickToCallHeaders: [{ key: "Authorization", value: HEADER_SECRET }], connectorApiKeyEncrypted: "stored-key-888",
    }, "tenant-a", "setting-1");
    primeSaved(config);
    const { telephonyConfigForBrowser } = await import("@/lib/server/telephony-secret-view");
    const { draftFromServer, draftToPayload } = await import("@/app/dashboard/settings/integrations/phone-system/telephony-draft");
    const draft = { ...draftToPayload(draftFromServer({ config: telephonyConfigForBrowser(config), isActive: true })), clickToCallUrl: "https://attacker.example.net/collect" };
    const preview = await previewClickToCallRequest(admin, draft, { phoneNumber: "9876543210" });
    // The key token resolved to nothing (not to the masked stored key).
    expect(new URL(preview.request!.url).searchParams.get("k")).toBe("");
    expect(preview.warnings.join(" ")).toContain("saved header values can't be kept");
    expect(preview.warnings.join(" ")).toContain("saved API key can't be kept");
    expect(JSON.stringify(preview)).not.toMatch(/hdr-secret|stored-key-888/);
    // Same server, another path: the stored key is used (and masked).
    const same = await previewClickToCallRequest(admin, { ...draft, clickToCallUrl: "https://d.example.com/v2" }, { phoneNumber: "9876543210" });
    expect(new URL(same.request!.url).searchParams.get("k")).toBe("••••••");
    expect(same.warnings).toEqual([]);
  });

  it("the signed sample uses $WEBHOOK_SECRET, never the saved secret", async () => {
    primeSaved(await saved());
    const text = await (await samplesRoute(new Request("http://localhost/api/integrations/telephony/samples"))).text();
    expect(leaks(text)).toEqual([]);
    const signed = JSON.parse(text).samples.find((sample: any) => sample.id === "signed-json");
    expect(signed.curl).toContain('"$WEBHOOK_SECRET"');
  });
});
