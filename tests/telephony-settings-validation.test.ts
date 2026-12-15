import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), queryAsSystem: vi.fn(), queryOneAsSystem: vi.fn(), executeAsSystem: vi.fn() }));
const guard = vi.hoisted(() => ({ assertSafeOutboundUrl: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/outbound-request-guard", async (orig) => ({ ...(await orig<typeof import("@/lib/server/outbound-request-guard")>()), assertSafeOutboundUrl: guard.assertSafeOutboundUrl }));
vi.mock("@/lib/server/phone", async (orig) => ({ ...(await orig<typeof import("@/lib/server/phone")>()), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/server/module-entitlements", async (orig) => ({ ...(await orig<typeof import("@/lib/server/module-entitlements")>()), assertTenantModule: vi.fn(async () => undefined) }));
vi.mock("@/lib/repositories/leads-postgres", async (orig) => ({ ...(await orig<typeof import("@/lib/repositories/leads-postgres")>()), createAuditLog: vi.fn(async () => undefined) }));

import { saveTelephonySettingsForTenant } from "@/lib/server/telephony-settings";
import { isEncryptedSecret, sealSecret } from "@/lib/server/secret-encryption";

const admin = { id: "user-1", tenantId: "tenant-1", isTenantAdmin: true } as any;
const base = {
  provider: "custom", isActive: true,
  clickToCallUrl: "https://dialer.example.com/api/outboundcall",
  clickToCallMethod: "POST", clickToCallRequestType: "JSON",
  clickToCallTemplate: '{"exenumber":"{{agent.phone.national}}","custnumber":"{{lead.phone.national}}","refid":"{{call.id}}"}',
};

function primeSave() {
  db.queryOne
    .mockResolvedValueOnce({ id: "setting-1", config: {}, isActive: false, webhookToken: "t".repeat(64) }) // existing row
    .mockImplementationOnce(async (_sql: string, params: unknown[]) => ({ id: "setting-1", type: "TELEPHONY", config: params[0], isActive: true, updatedAt: "now" }));
  db.query.mockResolvedValue([{ id: "u-1" }, { id: "u-2" }]); // users / teams of this workspace
}

describe("telephony settings save validation", () => {
  beforeEach(() => {
    for (const fn of Object.values(db)) fn.mockReset();
    guard.assertSafeOutboundUrl.mockReset().mockResolvedValue(undefined);
  });

  it("stores the custom connector with E.164 numbers and sealed secrets", async () => {
    primeSave();
    const saved = await saveTelephonySettingsForTenant(admin, {
      ...base,
      inboundNumber: "98765 43210", outboundCallerId: "080 2345 6789", defaultAgentNumber: "9123456780",
      clickToCallHeaders: [{ key: "HTTP_AUTHORIZATION", value: "secret-token" }],
      connectorApiKey: "api-key-1",
      userAgentMappings: [{ userId: "u-1", phoneNumber: "9000000001", agentId: "201" }],
      callStatusMappings: [{ provider: "ANSWER", crm: "completed" }],
    });
    const config = (saved as any).config;
    expect(config.provider).toBe("custom");
    expect(config.inboundNumber).toBe("+919876543210");
    expect(config.outboundCallerId).toBe("+918023456789");
    expect(config.defaultAgentNumber).toBe("+919123456780");
    expect(config.userAgentMappings).toEqual([{ userId: "u-1", phoneNumber: "+919000000001", agentId: "201" }]);
    expect(config.callStatusMappings).toEqual([{ provider: "answer", crm: "completed" }]);
    expect(isEncryptedSecret(config.clickToCallHeaders[0].value)).toBe(true);
    expect(isEncryptedSecret(config.connectorApiKeyEncrypted)).toBe(true);
    expect(config).not.toHaveProperty("connectorApiKey");
    expect(config).not.toHaveProperty("clickToCallMode");
  });

  it("keeps the saved API key when the client sends a blank one", async () => {
    const kept = sealSecret("saved-api-key", { purpose: "telephony.connector_api_key", tenantId: "tenant-1" });
    db.queryOne
      .mockResolvedValueOnce({ id: "setting-1", config: { clickToCallUrl: base.clickToCallUrl, connectorApiKeyEncrypted: kept }, webhookToken: "t".repeat(64) })
      .mockImplementationOnce(async (_sql: string, params: unknown[]) => ({ id: "setting-1", config: params[0], webhookToken: "t".repeat(64) }));
    const saved = await saveTelephonySettingsForTenant(admin, { ...base, connectorApiKey: "  " });
    // Sealed for the current write, so it is kept exactly as stored.
    expect((saved as any).config.connectorApiKeyEncrypted).toBe(kept);
  });

  it("moves an old free-text provider name to customProviderName", async () => {
    primeSave();
    const saved = await saveTelephonySettingsForTenant(admin, { ...base, provider: "exotel" });
    expect((saved as any).config).toMatchObject({ provider: "custom", customProviderName: "exotel" });
  });

  it.each([
    [{ clickToCallUrl: "http://dialer.example.com/x" }, "TELEPHONY_URL_HTTPS_REQUIRED"],
    [{ clickToCallTemplate: '{"a": "{{lead.phone}}",}' }, "TELEPHONY_TEMPLATE_INVALID_JSON"],
    [{ clickToCallMethod: "GET", clickToCallRequestType: "JSON" }, "TELEPHONY_GET_NEEDS_QUERY"],
    [{ clickToCallRequestType: "FORM", clickToCallTemplate: "not a form" }, "TELEPHONY_TEMPLATE_INVALID_FIELDS"],
    [{ clickToCallHeaders: [{ key: "Bad Header:", value: "x" }] }, "TELEPHONY_HEADER_NAME_INVALID"],
    [{ inboundNumber: "12" }, "TELEPHONY_PHONE_INVALID:Inbound number"],
    [{ agentPanelUrl: "http://panel.example.com" }, "TELEPHONY_URL_HTTPS_REQUIRED"],
    [{ agentPanelWidth: "100" }, "TELEPHONY_PANEL_SIZE_INVALID"],
    [{ provider: "", isActive: true }, "TELEPHONY_PROVIDER_INVALID"],
    [{ provider: "custom", clickToCallUrl: "" }, "TELEPHONY_CUSTOM_URL_MISSING"],
    [{ callDispositionEnabled: true, callDispositionUrl: "http://x.example.com/d" }, "TELEPHONY_URL_HTTPS_REQUIRED"],
  ])("refuses %o with %s", async (patch, code) => {
    primeSave();
    await expect(saveTelephonySettingsForTenant(admin, { ...base, ...patch })).rejects.toThrow(code);
  });

  it("refuses a dialler host that resolves to an internal address", async () => {
    primeSave();
    guard.assertSafeOutboundUrl.mockRejectedValueOnce(new Error("disallowed"));
    await expect(saveTelephonySettingsForTenant(admin, base)).rejects.toThrow("TELEPHONY_URL_UNSAFE");
  });

  it("accepts a GET query template with national numbers and the API key token", async () => {
    primeSave();
    await expect(saveTelephonySettingsForTenant(admin, {
      ...base, clickToCallMethod: "GET", clickToCallRequestType: "QUERY",
      clickToCallUrl: "https://mcube.vmc.in/api/outboundcall",
      clickToCallTemplate: '{"apikey":"{{connector.apiKey}}","exenumber":"{{agent.phone.national}}","custnumber":"{{lead.phone.national}}","url":"1","refid":"{{call.id}}"}',
    })).resolves.toBeTruthy();
  });

  it("refuses a mapping for a user who is not in this workspace", async () => {
    primeSave();
    db.query.mockReset().mockResolvedValue([{ id: "u-1" }]);
    await expect(saveTelephonySettingsForTenant(admin, { ...base, userAgentMappings: [{ userId: "u-9", phoneNumber: "", agentId: "1" }] }))
      .rejects.toThrow("TELEPHONY_MAPPING_USER_UNKNOWN");
  });

  it("refuses a team that is not in this workspace", async () => {
    primeSave();
    db.query.mockReset().mockResolvedValue([{ id: "u-1" }]);
    await expect(saveTelephonySettingsForTenant(admin, { ...base, teamTelephony: [{ teamId: "t-9", callerId: "", inboundNumber: "", agentPanelUrl: "" }] }))
      .rejects.toThrow("TELEPHONY_TEAM_UNKNOWN");
  });

  it("refuses the same number on two teams", async () => {
    primeSave();
    await expect(saveTelephonySettingsForTenant(admin, { ...base, enableTeamAssignment: true, teamTelephony: [
      { teamId: "u-1", callerId: "9000000011", inboundNumber: "", agentPanelUrl: "" },
      { teamId: "u-2", callerId: "", inboundNumber: "+919000000011", agentPanelUrl: "" },
    ] })).rejects.toThrow("TELEPHONY_TEAM_NUMBER_DUPLICATE");
  });

  it("lets a team caller ID equal the workspace caller ID", async () => {
    primeSave();
    await expect(saveTelephonySettingsForTenant(admin, { ...base, outboundCallerId: "9000000011", teamTelephony: [
      { teamId: "u-1", callerId: "9000000011", inboundNumber: "9000000012", agentPanelUrl: "" },
    ] })).resolves.toBeTruthy();
  });
});
