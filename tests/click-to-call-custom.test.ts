import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const leadsRepoMocks = vi.hoisted(() => ({ getLeadForTenant: vi.fn(), createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const opportunitiesRepoMocks = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn() }));
const telephonyWebhookMocks = vi.hoisted(() => ({ recordTelephonyCallEvent: vi.fn(), checkTelephonyComplianceForCall: vi.fn() }));
const transport = vi.hoisted(() => ({ sendTelephonyRequest: vi.fn() }));

vi.mock("@/lib/server/phone", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/server/phone")>(), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/repositories/leads-postgres", () => leadsRepoMocks);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunitiesRepoMocks);
vi.mock("@/lib/server/telephony-webhook", () => telephonyWebhookMocks);
vi.mock("@/lib/server/telephony-transport", () => transport);
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
}));

import { buildClickToCallPayloadForTenant } from "@/lib/server/crm";
import { sealSecret } from "@/lib/server/secret-encryption";

const rep = { id: "user-1", tenantId: "tenant-a" };
const admin = { ...rep, isTenantAdmin: true } as any;
const ok = (text: string, status = 200) => ({ status, ok: status < 400, headers: new Headers(), text, truncated: false });

// The settings row first, then the calling user's profile.
function primeSettings(config: Record<string, unknown>, row: Record<string, unknown> = {}) {
  dbMocks.queryOne.mockImplementation(async (sql: string) => {
    if (sql.includes('"IntegrationSetting"')) return { id: "setting-1", isActive: true, config, webhookToken: null, ...row };
    if (sql.includes('from "User"')) return { name: "Ravi", email: "ravi@example.com", phone: "" };
    return null;
  });
}

describe("click-to-call through the custom connector", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset();
    leadsRepoMocks.getLeadForTenant.mockReset().mockImplementation(async (_user: unknown, id: string) => ({ id }));
    opportunitiesRepoMocks.getOpportunityForTenant.mockReset();
    telephonyWebhookMocks.recordTelephonyCallEvent.mockReset().mockResolvedValue({ id: "log-1" });
    telephonyWebhookMocks.checkTelephonyComplianceForCall.mockReset().mockResolvedValue({ allowed: true });
    transport.sendTelephonyRequest.mockReset();
  });

  // TR-I1: the Enabled switch stops custom click-to-call, like Plivo; the attempt is logged as blocked.
  it("places no call while the connector is switched off", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallMethod: "POST" }, { isActive: false });
    const result: any = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210", leadId: "lead-1" });
    expect(result).toMatchObject({ blocked: true, blockReason: "TELEPHONY_NOT_ACTIVE", success: false });
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(telephonyWebhookMocks.checkTelephonyComplianceForCall).not.toHaveBeenCalled();
    expect(telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0][1]).toMatchObject({ status: "blocked" });
  });

  it("still previews the request (dry run) while switched off", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallMethod: "POST" }, { isActive: false });
    const result: any = await buildClickToCallPayloadForTenant(admin, { phoneNumber: "9876543210", execute: false });
    expect(result.blocked).toBe(false);
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
  });

  it("writes the call log before the request and puts its id and the callback URL in the request", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallMethod: "POST", clickToCallRequestType: "JSON",
      clickToCallTemplate: '{"ref":"{{call.id}}","cb":"{{callbackUrl}}","agent":"{{agent.extension}}","to":"{{lead.phone.national}}"}',
      clickToCallResponseCallIdPath: "callid", userAgentMappings: [{ userId: "user-1", phoneNumber: "", agentId: "201" }] }, { webhookToken: "t".repeat(64) });
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok('{"msg":"success","callid":"MC-9"}'));

    const result = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210", leadId: "lead-1" });

    const order = [telephonyWebhookMocks.recordTelephonyCallEvent.mock.invocationCallOrder[0], transport.sendTelephonyRequest.mock.invocationCallOrder[0]];
    expect(order[0]).toBeLessThan(order[1]);
    expect(telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0][1]).toMatchObject({ provider: "custom", direction: "OUTBOUND", status: "dialing", toNumber: "+919876543210", leadId: "lead-1" });
    const [, init] = transport.sendTelephonyRequest.mock.calls[0];
    expect(JSON.parse(String(init.body))).toEqual({ ref: "log-1", cb: expect.stringMatching(/\/api\/integrations\/telephony\/webhook\/u\/setting-1\/t{64}$/), agent: "201", to: "9876543210" });
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('set "providerCallId" = $1'), ["MC-9", "log-1", "tenant-a"]);
    expect(result).toMatchObject({ executed: true, success: true, callLogId: "log-1" });
  });

  it("shows the rep's team caller ID in the request and on the call log", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallMethod: "POST", clickToCallRequestType: "JSON", clickToCallTemplate: '{"cli":"{{callerId.e164}}"}',
      outboundCallerId: "+918045000000", enableTeamAssignment: true,
      teamTelephony: [{ teamId: "team-s", callerId: "+918045000001", inboundNumber: "", agentPanelUrl: "" }] });
    dbMocks.query.mockResolvedValue([{ teamId: "team-s" }]);
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok("success"));

    await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210", leadId: "lead-1" });

    expect(JSON.parse(String(transport.sendTelephonyRequest.mock.calls[0][1].body))).toEqual({ cli: "+918045000001" });
    expect(telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0][1]).toMatchObject({ fromNumber: "+918045000001", metadata: { callerId: "+918045000001" } });
  });

  it("marks the logged call failed when the provider refuses, and still returns its id", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call" });
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok("nope", 500));

    const result = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210", leadId: "lead-1" });

    const calls = telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][1]).toMatchObject({ callId: calls[0][1].callId, status: "failed", metadata: { outcomeReason: "PROVIDER_REQUEST_FAILED", httpStatus: 500 } });
    expect(result).toMatchObject({ success: false, executed: true, callLogId: "log-1" });
  });

  it("marks the logged call failed when the request itself errors", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call" });
    transport.sendTelephonyRequest.mockRejectedValueOnce(new Error("This destination is not allowed"));

    const result = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210" });

    expect(telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[1][1]).toMatchObject({ status: "failed" });
    expect(result).toMatchObject({ success: false, callLogId: "log-1", providerResponse: { error: "This destination is not allowed" } });
  });

  it("does not dial when the call can't be logged", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call" });
    telephonyWebhookMocks.recordTelephonyCallEvent.mockRejectedValueOnce(new Error("db down"));

    const result = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210" });

    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(telephonyWebhookMocks.recordTelephonyCallEvent).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ executed: true, success: false, callLogId: null, providerResponse: { error: "CALL_LOG_FAILED" } });
  });

  it("fills lead.id from the opportunity's lead", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallTemplate: '{"lead":"{{lead.id}}","opp":"{{opportunity.title}}"}' });
    opportunitiesRepoMocks.getOpportunityForTenant.mockResolvedValueOnce({ id: "opp-1", title: "MBA Jan", stageName: "Counselling", amount: 1, lead: { id: "lead-7", name: "Asha", phone: "+919876543210" } });
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok("success"));

    await buildClickToCallPayloadForTenant(rep, { phoneNumber: "+919876543210", opportunityId: "opp-1" });

    expect(JSON.parse(String(transport.sendTelephonyRequest.mock.calls[0][1].body))).toEqual({ lead: "lead-7", opp: "MBA Jan" });
    expect(telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0][1]).toMatchObject({ leadId: "lead-7", opportunityId: "opp-1" });
  });

  it("uses the mapped agent phone, falling back to the profile phone then the default", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallRequestType: "JSON", agentPhoneFormat: "E164",
      clickToCallTemplate: '{"agent":"{{agent.phone}}"}', defaultAgentNumber: "+919000000009",
      userAgentMappings: [{ userId: "user-1", phoneNumber: "+919000000001", agentId: "" }] });
    transport.sendTelephonyRequest.mockResolvedValue(ok("success"));
    await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210" });
    expect(JSON.parse(String(transport.sendTelephonyRequest.mock.calls[0][1].body))).toEqual({ agent: "+919000000001" });

    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallRequestType: "JSON", agentPhoneFormat: "E164",
      clickToCallTemplate: '{"agent":"{{agent.phone}}"}', defaultAgentNumber: "+919000000009",
      userAgentMappings: [{ userId: "user-1", phoneNumber: "", agentId: "201" }] });
    await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210" });
    expect(JSON.parse(String(transport.sendTelephonyRequest.mock.calls[1][1].body))).toEqual({ agent: "+919000000009" });
  });

  it("keeps the default body when no template is set", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call" });
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok("success"));
    await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210", leadId: "lead-1" });
    expect(JSON.parse(String(transport.sendTelephonyRequest.mock.calls[0][1].body))).toMatchObject({ callId: "log-1", agentId: "user-1" });
  });

  it("never shows a rep the URL, request, raw answer or API key", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call?key=url-key", connectorApiKeyEncrypted: sealSecret("api-secret-key", { purpose: "telephony.connector_api_key", tenantId: "tenant-1" }),
      clickToCallTemplate: '{"k":"{{connector.apiKey}}"}', clickToCallResponseCallIdPath: "callid" });
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok('{"msg":"success","callid":"C1","detail":"internal-detail"}'));

    const result = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210" });

    expect(JSON.parse(String(transport.sendTelephonyRequest.mock.calls[0][1].body))).toEqual({ k: "api-secret-key" });
    expect(result).toMatchObject({ executed: true, success: true, blocked: false, blockReason: null, callLogId: "log-1", clickToCallUrl: "", request: null, providerResponse: { status: 200, ok: true, providerCallId: "C1" } });
    const text = JSON.stringify(result);
    for (const secret of ["api-secret-key", "url-key", "internal-detail"]) expect(text).not.toContain(secret);
  });

  it("masks the API key in what an admin sees", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", connectorApiKeyEncrypted: sealSecret("api-secret-key", { purpose: "telephony.connector_api_key", tenantId: "tenant-1" }), clickToCallTemplate: '{"k":"{{connector.apiKey}}"}' });
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok("success"));
    const result = await buildClickToCallPayloadForTenant(admin, { phoneNumber: "9876543210" });
    expect(JSON.stringify(result)).not.toContain("api-secret-key");
    expect((result.request as any).body).toContain("••••••");
  });

  it("still blocks before logging or dialling when compliance says no", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call" });
    telephonyWebhookMocks.checkTelephonyComplianceForCall.mockResolvedValueOnce({ allowed: false, reason: "QUIET_HOURS" });

    const result = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210" });

    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(telephonyWebhookMocks.recordTelephonyCallEvent).toHaveBeenCalledTimes(1);
    expect(telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0][1]).toMatchObject({ status: "blocked" });
    expect(result).toMatchObject({ blocked: true, blockReason: "QUIET_HOURS", executed: false });
  });

  it("a dry run (execute:false) neither logs nor dials and shows call.id as a placeholder", async () => {
    primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallTemplate: '{"ref":"{{call.id}}"}' });

    const result = await buildClickToCallPayloadForTenant(admin, { phoneNumber: "9876543210", execute: false });

    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(telephonyWebhookMocks.recordTelephonyCallEvent).not.toHaveBeenCalled();
    expect((result.request as any).body).toContain("(assigned when the call is placed)");
    expect(result).toMatchObject({ executed: false, callLogId: null });
  });
});
