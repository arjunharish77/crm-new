import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const leadsRepoMocks = vi.hoisted(() => ({ getLeadForTenant: vi.fn(), createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const opportunitiesRepoMocks = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn() }));
const telephonyWebhookMocks = vi.hoisted(() => ({ recordTelephonyCallEvent: vi.fn(), checkTelephonyComplianceForCall: vi.fn() }));
const plivoMocks = vi.hoisted(() => ({ startPlivoCall: vi.fn() }));

vi.mock("@/lib/server/phone", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/server/phone")>(), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/repositories/leads-postgres", () => leadsRepoMocks);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunitiesRepoMocks);
vi.mock("@/lib/server/telephony-webhook", () => telephonyWebhookMocks);
vi.mock("@/lib/server/plivo", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/plivo")>()), ...plivoMocks }));

const guardMocks = vi.hoisted(() => ({ resolveSafeOutboundDestination: vi.fn() }));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  resolveSafeOutboundDestination: guardMocks.resolveSafeOutboundDestination,
}));

import { buildClickToCallPayloadForTenant } from "@/lib/server/crm";
import { sealSecret } from "@/lib/server/secret-encryption";

// Telephony business logic under test; the TELEPHONY module gate itself is covered by
// tests/telephony-module-gate.test.ts.
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
}));


const user = { id: "user-1", tenantId: "tenant-a" };

describe("buildClickToCallPayloadForTenant", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset();
    leadsRepoMocks.getLeadForTenant.mockReset();
    leadsRepoMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
    opportunitiesRepoMocks.getOpportunityForTenant.mockReset();
    telephonyWebhookMocks.recordTelephonyCallEvent.mockReset().mockResolvedValue({ id: "log-1" });
    telephonyWebhookMocks.checkTelephonyComplianceForCall.mockReset().mockResolvedValue({ allowed: true });
    plivoMocks.startPlivoCall.mockReset();
    guardMocks.resolveSafeOutboundDestination.mockReset().mockImplementation(async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] }));
  });

  it("throws when no phone number is supplied", async () => {
    await expect(buildClickToCallPayloadForTenant(user, {})).rejects.toThrow("PHONE_NUMBER_REQUIRED");
  });

  it("looks up the lead via the record-access-scoped getLeadForTenant, not a raw tenant-only query", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null); // getTelephonySettingsForTenant: no row -> default config
    leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane", phone: "+91-9876543210" });

    await buildClickToCallPayloadForTenant(user, { phoneNumber: "+91-9876543210", leadId: "lead-1" });

    expect(leadsRepoMocks.getLeadForTenant).toHaveBeenCalledWith(user, "lead-1");
  });

  it("falls back to the opportunity's linked lead when only opportunityId is supplied", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    opportunitiesRepoMocks.getOpportunityForTenant.mockResolvedValueOnce({
      id: "opp-1",
      lead: { id: "lead-1", name: "Jane", phone: "+91-9876543210" },
    });

    await buildClickToCallPayloadForTenant(user, { phoneNumber: "+91-9876543210", opportunityId: "opp-1" });

    expect(opportunitiesRepoMocks.getOpportunityForTenant).toHaveBeenCalledWith(user, "opp-1");
    expect(leadsRepoMocks.getLeadForTenant).not.toHaveBeenCalled();
  });

  it("records a call-attempt audit log attributed directly to the calling user, not the agent-mapping heuristic", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane", phone: "+91-9876543210" });

    const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "+91-9876543210", leadId: "lead-1" });

    expect(telephonyWebhookMocks.recordTelephonyCallEvent).toHaveBeenCalledTimes(1);
    const [tenantId, input, actorOverride] = telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0];
    expect(tenantId).toBe("tenant-a");
    expect(input.leadId).toBe("lead-1");
    expect(input.callId).toMatch(/^manual-/);
    expect(actorOverride).toBe(user);
    expect(result.callLogId).toBe("log-1");
  });

  it("still returns a payload even when the call-attempt log write itself fails", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane", phone: "+91-9876543210" });
    telephonyWebhookMocks.recordTelephonyCallEvent.mockRejectedValueOnce(new Error("db down"));

    const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "+91-9876543210", leadId: "lead-1" });

    expect(result.callLogId).toBeNull();
    expect(result.payload.phoneNumber).toBe("+919876543210");
  });

  it("logs status=not-attempted when no clickToCallUrl is configured (never reached the provider)", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane", phone: "+91-9876543210" });

    await buildClickToCallPayloadForTenant(user, { phoneNumber: "+91-9876543210", leadId: "lead-1" });

    const [, input] = telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0];
    expect(input.status).toBe("not-attempted");
  });

  it("logs a native Plivo call under the CRM's own call ID before asking Plivo to dial", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ isActive: true, config: { provider: "plivo", defaultAgentNumber: "+919999999999", outboundCallerId: "7777777777" } });
    leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane", phone: "8888888888" });
    telephonyWebhookMocks.recordTelephonyCallEvent.mockResolvedValueOnce({ id: "log-1" });
    plivoMocks.startPlivoCall.mockImplementationOnce(async () => {
      // The call log already exists when Plivo is asked to dial.
      expect(telephonyWebhookMocks.recordTelephonyCallEvent).toHaveBeenCalledTimes(1);
      return { requestUuid: "request-uuid", fromNumber: "+917777777777" };
    });

    const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "8888888888", leadId: "lead-1", execute: true });

    const [, input] = telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0];
    expect(input).toEqual(expect.objectContaining({ provider: "plivo", status: "dialing", leadId: "lead-1", toNumber: "+918888888888", fromNumber: "+917777777777" }));
    expect(input.callId).toMatch(/^[0-9a-f-]{36}$/);
    expect(plivoMocks.startPlivoCall).toHaveBeenCalledWith("tenant-a", expect.objectContaining({ provider: "plivo" }), "+919999999999", "+918888888888", input.callId, "7777777777");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining(`update "TelephonyCallLog" set metadata`), [{ requestUuid: "request-uuid" }, "log-1", "tenant-a"]);
    expect(telephonyWebhookMocks.recordTelephonyCallEvent).toHaveBeenCalledTimes(1);
    expect(result).toEqual(expect.objectContaining({ success: true, callLogId: "log-1" }));
  });

  // TR-M13: a Plivo call started from an opportunity is logged with the opportunity's lead.
  it("logs a Plivo call from an opportunity with that opportunity's lead", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ isActive: true, config: { provider: "plivo", defaultAgentNumber: "+919999999999", outboundCallerId: "7777777777" } });
    opportunitiesRepoMocks.getOpportunityForTenant.mockResolvedValueOnce({ id: "opp-1", ownerId: "owner-1", lead: { id: "lead-7", name: "Jane", phone: "8888888888" } });
    telephonyWebhookMocks.recordTelephonyCallEvent.mockResolvedValueOnce({ id: "log-1" });
    plivoMocks.startPlivoCall.mockResolvedValueOnce({ requestUuid: "request-uuid", fromNumber: "+917777777777" });

    await buildClickToCallPayloadForTenant(user, { phoneNumber: "8888888888", opportunityId: "opp-1", execute: true });

    expect(telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0][1]).toEqual(expect.objectContaining({ provider: "plivo", leadId: "lead-7", opportunityId: "opp-1" }));
  });

  it("marks the logged Plivo call failed when Plivo refuses it", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ isActive: true, config: { provider: "plivo", defaultAgentNumber: "+919999999999", outboundCallerId: "+917777777777" } });
    leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane", phone: "8888888888" });
    telephonyWebhookMocks.recordTelephonyCallEvent.mockResolvedValue({ id: "log-1" });
    plivoMocks.startPlivoCall.mockRejectedValueOnce(new Error("PLIVO_CALL_FAILED:401"));

    const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "8888888888", leadId: "lead-1", execute: true });

    const calls = telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][1]).toEqual(expect.objectContaining({ callId: calls[0][1].callId, status: "failed", metadata: expect.objectContaining({ outcomeReason: "PLIVO_REQUEST_FAILED" }) }));
    expect(result).toEqual(expect.objectContaining({ success: false, executed: true, providerResponse: { error: "PLIVO_CALL_FAILED:401" } }));
  });

  describe("compliance gate", () => {
    it("blocks the call and never reaches the provider when the number is suppressed", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ isActive: true, config: { clickToCallUrl: "https://provider.example/dial" } });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane", phone: "+91-9876543210" });
      telephonyWebhookMocks.checkTelephonyComplianceForCall.mockResolvedValueOnce({ allowed: false, reason: "SUPPRESSED" });
      const fetchSpy = vi.spyOn(global, "fetch");

      const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "+91-9876543210", leadId: "lead-1" });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(result.blocked).toBe(true);
      expect(result.blockReason).toBe("SUPPRESSED");
      expect(result.executed).toBe(false);
      fetchSpy.mockRestore();
    });

    it("logs status=blocked on the call-attempt row when compliance disallows the call", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ isActive: true, config: {} });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane", phone: "+91-9876543210" });
      telephonyWebhookMocks.checkTelephonyComplianceForCall.mockResolvedValueOnce({ allowed: false, reason: "QUIET_HOURS" });

      await buildClickToCallPayloadForTenant(user, { phoneNumber: "+91-9876543210", leadId: "lead-1" });

      const [, input] = telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0];
      expect(input.status).toBe("blocked");
    });

    it("passes the lead as the compliance-check entity context", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ isActive: true, config: {} });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane", phone: "+91-9876543210" });

      await buildClickToCallPayloadForTenant(user, { phoneNumber: "+91-9876543210", leadId: "lead-1" });

      expect(telephonyWebhookMocks.checkTelephonyComplianceForCall).toHaveBeenCalledWith(
        "tenant-a",
        "+919876543210",
        { entityType: "LEAD", entityId: "lead-1" },
      );
    });

    it("proceeds to the provider when compliance allows the call", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ isActive: true, config: { provider: "custom", clickToCallUrl: "https://provider.example/dial" } });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane", phone: "+91-9876543210" });
      const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(new Response("success", { status: 200 }));

      const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "+91-9876543210", leadId: "lead-1" });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(result.blocked).toBe(false);
      fetchSpy.mockRestore();
    });
  });

  describe("token rendering (A9-11)", () => {
    // Second lookup: the calling user's profile (name, email, phone).
    const mockTelephonyConfig = (config: Record<string, unknown>, profile: Record<string, unknown> = {}) => dbMocks.queryOne.mockResolvedValueOnce({ isActive: true, config }).mockResolvedValueOnce(profile);
    const mockLead = (lead: Record<string, unknown>) => leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce(lead);
    beforeEach(() => { dbMocks.query.mockResolvedValue([]); });

    it("renders {{…}} and @ tokens with per-part escaping (A9-11)", async () => {
      mockTelephonyConfig({
        provider: "custom", phoneFormat: "DIGITS", agentPhoneFormat: "E164", clickToCallRequestType: "JSON",
        clickToCallUrl: "https://dial.example/call?to={{lead.phone.e164}}&agent=@agentPhone&name={{lead.name}}",
        clickToCallHeaders: [{ key: "X-Agent", value: "{{agent.phone.national}}\r\nX-Evil: 1" }],
        clickToCallTemplate: '{"to":"@leadPhone","cc":"{{lead.phone.countryCodeDigits}}","name":"{{lead.name}}"}',
      }, { phone: "+919000000001" });
      mockLead({ id: "lead-1", name: 'Asha "A" & Co', phone: "+919876543210" });
      const result = await buildClickToCallPayloadForTenant({ ...user, isTenantAdmin: true, phone: "+919000000001" } as any, { phoneNumber: "9876543210", leadId: "lead-1", execute: false });
      expect(result.clickToCallUrl).toBe("https://dial.example/call?to=%2B919876543210&agent=%2B919000000001&name=Asha%20%22A%22%20%26%20Co");
      expect(JSON.parse((result.request as any).body)).toEqual({ to: "919876543210", cc: "91", name: 'Asha "A" & Co' });
      // Header values are masked in results (TR-M1); line-break stripping is checked in telephony-request.test.ts.
      expect((result.request as any).headers["X-Agent"]).toBe("••••••");
    });

    it("keeps @LeadName, @LeadId and @AgentEmail working, and never resolves inherited names", async () => {
      mockTelephonyConfig({
        provider: "custom", clickToCallRequestType: "JSON",
        clickToCallUrl: "https://dial.example/c",
        clickToCallTemplate: '{"n":"@LeadName","i":"@leadId","e":"@AgentEmail","x":"{{constructor}}"}',
      }, { email: "a@x.io" });
      mockLead({ id: "lead-1", name: "Jane", phone: "+919876543210" });
      const result = await buildClickToCallPayloadForTenant({ ...user, isTenantAdmin: true, email: "a@x.io" } as any, { phoneNumber: "9876543210", leadId: "lead-1", execute: false });
      expect(JSON.parse((result.request as any).body)).toEqual({ n: "Jane", i: "lead-1", e: "a@x.io", x: "" });
    });
  });
  describe("custom header values", () => {
    const sealedConfig = () => ({ isActive: true, config: { provider: "custom", clickToCallUrl: "https://dialer.example.com/call?key=url-key", clickToCallHeaders: [{ key: "X-Api-Key", value: sealSecret("dialer-key", { purpose: "telephony.click_to_call_header", tenantId: "tenant-1" }) }] } });

    it("sends the real header value to the dialler", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(sealedConfig());
      const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(new Response("success", { status: 200 }));
      await buildClickToCallPayloadForTenant(user, { phoneNumber: "9876543210" });
      expect((fetchSpy.mock.calls[0][1] as RequestInit).headers).toMatchObject({ "X-Api-Key": "dialer-key" });
      fetchSpy.mockRestore();
    });

    it("a rep gets the outcome only: no header values, dialler URL or raw provider answer", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(sealedConfig());
      const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(new Response("success: internal-detail", { status: 200 }));
      const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "9876543210" });
      expect(result).toMatchObject({ executed: true, success: true, blocked: false, blockReason: null, callLogId: "log-1", clickToCallUrl: "", request: null, providerResponse: { status: 200, ok: true } });
      expect(JSON.stringify(result)).not.toContain("dialer-key");
      expect(JSON.stringify(result)).not.toContain("url-key");
      expect(JSON.stringify(result)).not.toContain("internal-detail");
      fetchSpy.mockRestore();
    });

    it("an admin's test tool gets the request with header values masked (TR-M1)", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(sealedConfig());
      const result = await buildClickToCallPayloadForTenant({ ...user, isTenantAdmin: true } as any, { phoneNumber: "9876543210", execute: false });
      expect(result.clickToCallUrl).toBe("https://dialer.example.com/call?key=url-key");
      expect(result.request).toMatchObject({ headers: { "X-Api-Key": "••••••" } });
      expect(JSON.stringify(result)).not.toContain("dialer-key");
    });

    it("masks header values in a real call's result too, while the dialler gets the real value (TR-M1)", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(sealedConfig());
      const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(new Response("success", { status: 200 }));
      const result = await buildClickToCallPayloadForTenant({ ...user, isTenantAdmin: true } as any, { phoneNumber: "9876543210" });
      expect((fetchSpy.mock.calls[0][1] as RequestInit).headers).toMatchObject({ "X-Api-Key": "dialer-key" });
      expect(result.request).toMatchObject({ headers: { "X-Api-Key": "••••••" } });
      expect(JSON.stringify(result)).not.toContain("dialer-key");
      fetchSpy.mockRestore();
    });
  });
  describe("custom provider call (SEC-11)", () => {
    it("refuses an internal address without calling it", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ isActive: true, config: { provider: "custom", clickToCallUrl: "http://169.254.169.254/latest/meta-data/" } });
      const { UnsafeDestinationError } = await import("@/lib/server/outbound-request-guard");
      guardMocks.resolveSafeOutboundDestination.mockRejectedValueOnce(new UnsafeDestinationError("This destination is not allowed"));
      const fetchSpy = vi.spyOn(global, "fetch");
      const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "9876543210" });
      expect(result).toMatchObject({ executed: true, success: false, providerResponse: { error: "This destination is not allowed" } });
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it("calls with redirect manual and a timeout, and does not treat a redirect as success", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ isActive: true, config: { provider: "custom", clickToCallUrl: "https://dialer.example.com/call" } });
      const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(new Response("success", { status: 302, headers: { location: "http://10.0.0.1/" } }));
      const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "9876543210" });
      expect(result.success).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const init = fetchSpy.mock.calls[0][1] as RequestInit;
      expect(init.redirect).toBe("manual");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      fetchSpy.mockRestore();
    });
  });
});
