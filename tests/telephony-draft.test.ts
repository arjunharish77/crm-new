import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), queryAsSystem: vi.fn(), queryOneAsSystem: vi.fn(), executeAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/outbound-request-guard", async (orig) => ({ ...(await orig<typeof import("@/lib/server/outbound-request-guard")>()), assertSafeOutboundUrl: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/phone", async (orig) => ({ ...(await orig<typeof import("@/lib/server/phone")>()), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/server/module-entitlements", async (orig) => ({ ...(await orig<typeof import("@/lib/server/module-entitlements")>()), assertTenantModule: vi.fn(async () => undefined) }));
vi.mock("@/lib/repositories/leads-postgres", async (orig) => ({ ...(await orig<typeof import("@/lib/repositories/leads-postgres")>()), createAuditLog: vi.fn(async () => undefined) }));

import { DEFAULT_DISPOSITION_TEMPLATE, draftFromServer, draftToPayload, phoneSystemTabs, validateTelephonyDraft, type TelephonyDraft } from "@/app/dashboard/settings/integrations/phone-system/telephony-draft";
import { saveTelephonySettingsForTenant } from "@/lib/server/telephony-settings";

describe("draftFromServer", () => {
  it("reads an old universal workspace as the custom connector and keeps its name", () => {
    const draft = draftFromServer({ config: { provider: "exotel", userAgentMappings: [{ userId: "u1", extension: "201" }], callStatusMappings: { answered: "Answered" } }, isActive: true });
    expect(draft).toMatchObject({ providerKind: "custom", customProviderName: "exotel", userAgentMappings: [{ userId: "u1", phoneNumber: "", agentId: "201" }], callStatusMappings: [{ provider: "answered", crm: "answered" }] });
  });
  it("pre-fills the outcome body with real merge fields, matching the server's default", () => {
    expect(draftFromServer({}).callDispositionTemplate).toBe(DEFAULT_DISPOSITION_TEMPLATE);
    expect(DEFAULT_DISPOSITION_TEMPLATE).toBe('{"callId":"{{call.providerId}}","disposition":"{{disposition.name}}","notes":"{{disposition.notes}}","reference":"{{call.id}}"}');
  });
  it("starts an unset workspace with no provider", () => {
    expect(draftFromServer({})).toMatchObject({ providerKind: null, isActive: false, customProviderName: "", userAgentMappings: [] });
  });
  it("reads the agent panel switch as on when a panel URL is saved, unless the API switched it off (TR-M3)", () => {
    expect(draftFromServer({}).agentPanelEnabled).toBe(false);
    expect(draftFromServer({ config: { agentPanelUrl: "https://soft.example.com/a" } }).agentPanelEnabled).toBe(true);
    expect(draftFromServer({ config: { agentPanelUrl: "https://soft.example.com/a", agentPanelEnabled: false } }).agentPanelEnabled).toBe(false);
    expect(draftFromServer({ config: { agentPanelUrl: "", agentPanelEnabled: true } }).agentPanelEnabled).toBe(false);
  });
});

describe("draftToPayload", () => {
  it("never sends server-managed or display-only fields back", () => {
    const payload = draftToPayload(draftFromServer({ config: { provider: "plivo", webhookSecret: { configured: true, lastChangedAt: "2026-12-01T00:00:00.000Z" }, previousWebhookSecret: { configured: true, expiresAt: null }, hasPlivoAuthToken: true }, isActive: true, callUpdateUrl: "https://x", routingLookupUrl: "https://y" }));
    for (const key of ["webhookSecret", "previousWebhookSecret", "hasWebhookSecret", "webhookSecretChangedAt", "hasPreviousWebhookSecret", "previousWebhookSecretExpiresAt", "hasPlivoAuthToken", "hasConnectorApiKey", "callUpdateUrl", "routingLookupUrl", "clickToCallMode"]) expect(payload).not.toHaveProperty(key);
    expect(payload.provider).toBe("plivo");
  });
  it("sends an empty provider when none is chosen", () => {
    expect(draftToPayload(draftFromServer({})).provider).toBe("");
  });
  it("drops empty mapping rows on save but keeps half-filled ones for the server to reject", () => {
    const draft: TelephonyDraft = { ...draftFromServer({}), userAgentMappings: [{ userId: "", phoneNumber: "", agentId: "" }, { userId: "", phoneNumber: "", agentId: "201" }] };
    expect(draftToPayload(draft).userAgentMappings).toEqual([{ userId: "", phoneNumber: "", agentId: "201" }]);
  });
  it("never sends the panel switch; a switched-off panel is sent with no URL, as the server reads it (TR-M3)", () => {
    const on: TelephonyDraft = { ...draftFromServer({}), agentPanelEnabled: true, agentPanelUrl: "https://soft.example.com/a" };
    expect(draftToPayload(on)).not.toHaveProperty("agentPanelEnabled");
    expect(draftToPayload(on).agentPanelUrl).toBe("https://soft.example.com/a");
    const off: TelephonyDraft = { ...on, agentPanelEnabled: false };
    expect(draftToPayload(off)).not.toHaveProperty("agentPanelEnabled");
    expect(draftToPayload(off).agentPanelUrl).toBe("");
    // The draft keeps the address, so turning the switch back on restores it.
    expect(off.agentPanelUrl).toBe("https://soft.example.com/a");
  });
});

describe("tabs", () => {
  it("shows Call updates only for the custom connector", () => {
    expect(phoneSystemTabs("plivo").map((tab) => tab.id)).toEqual(["numbers", "panel-popup", "teams", "compliance", "test"]);
    expect(phoneSystemTabs("custom").map((tab) => tab.id)).toEqual(["numbers", "call-updates", "panel-popup", "teams", "compliance", "test"]);
  });
  it("shows no tabs until a provider is chosen", () => {
    expect(phoneSystemTabs(null)).toEqual([]);
  });
});

describe("validateTelephonyDraft", () => {
  const base = draftFromServer({});
  it("asks for a provider before enabling", () => {
    expect(validateTelephonyDraft({ ...base, isActive: true })).toHaveLength(1);
    expect(validateTelephonyDraft(base)).toEqual([]);
  });
  it("names the Plivo fields that are missing", () => {
    const problems = validateTelephonyDraft({ ...base, providerKind: "plivo", isActive: true });
    expect(problems.join(" ")).toMatch(/Auth ID/);
    expect(problems.join(" ")).toMatch(/default agent phone/);
  });
  it("catches a looping default agent phone", () => {
    const draft: TelephonyDraft = { ...base, providerKind: "plivo", isActive: true, plivoAuthId: "A", hasPlivoAuthToken: true, outboundCallerId: "+919876543210", defaultAgentNumber: "9876543210" };
    expect(validateTelephonyDraft(draft).join(" ")).toMatch(/loop/);
  });
  it("flags a row with no user and two rows with the same user, ignoring blank rows", () => {
    const rows = [{ userId: "", phoneNumber: "", agentId: "" }, { userId: "", phoneNumber: "9", agentId: "" }, { userId: "u1", phoneNumber: "", agentId: "1" }, { userId: "u1", phoneNumber: "", agentId: "2" }];
    const problems = validateTelephonyDraft({ ...base, userAgentMappings: rows });
    expect(problems).toEqual(["Agent row 2: choose a user.", "Agent rows 3 and 4 use the same user."]);
  });
  it("blocks a panel or popup address that is not https, and lets an empty one through", () => {
    expect(validateTelephonyDraft({ ...base, agentPanelEnabled: true, agentPanelUrl: "http://softphone.example.com" })).toEqual(["Agent panel URL: Web addresses must start with https://."]);
    expect(validateTelephonyDraft({ ...base, agentPanelEnabled: true, agentPanelUrl: "https://{{agent.id}}.example.com" })[0]).toMatch(/host part/);
    expect(validateTelephonyDraft({ ...base, agentPopupUrl: "ftp://crm.example.com/{{phone}}" })).toEqual(["Incoming call popup address: Web addresses must start with https://."]);
    expect(validateTelephonyDraft({ ...base, agentPanelUrl: "https://softphone.example.com/agent?ext={{agent.extension}}", agentPopupUrl: "https://crm.example.com/caller?phone={{phone}}" })).toEqual([]);
    expect(validateTelephonyDraft({ ...base, agentPanelUrl: "", agentPopupUrl: "" })).toEqual([]);
  });
  it("blocks Save with the panel switch on and no URL, and ignores the URL while the switch is off (TR-M3)", () => {
    expect(validateTelephonyDraft({ ...base, agentPanelEnabled: true, agentPanelUrl: "" })).toEqual(["Agent panel: enter the Panel URL, or turn the panel off."]);
    expect(validateTelephonyDraft({ ...base, agentPanelEnabled: true, agentPanelUrl: "   " })).toEqual(["Agent panel: enter the Panel URL, or turn the panel off."]);
    expect(validateTelephonyDraft({ ...base, agentPanelEnabled: false, agentPanelUrl: "" })).toEqual([]);
    // Off sends no URL, so a bad one left in the field does not block Save.
    expect(validateTelephonyDraft({ ...base, agentPanelEnabled: false, agentPanelUrl: "http://softphone.example.com" })).toEqual([]);
  });
  it("blocks a panel size outside 240 to 1600 pixels", () => {
    expect(validateTelephonyDraft({ ...base, agentPanelWidth: "200" })).toEqual(["Agent panel: Panel width and height must be whole pixels from 240 to 1600."]);
    expect(validateTelephonyDraft({ ...base, agentPanelHeight: "620.5" })).toHaveLength(1);
    expect(validateTelephonyDraft({ ...base, agentPanelWidth: "240", agentPanelHeight: "1600" })).toEqual([]);
  });
  it("blocks a number used by two teams, or a team incoming number equal to the workspace number", () => {
    const team = (teamId: string, callerId: string, inboundNumber: string, agentPanelUrl = "") => ({ teamId, callerId, inboundNumber, agentPanelUrl });
    expect(validateTelephonyDraft({ ...base, enableTeamAssignment: true, teamTelephony: [team("t1", "+919000000001", "+919000000002"), team("t2", "09000000001", "")] }))
      .toEqual(["Teams, row 2: Each team needs its own numbers; the same number is on two teams."]);
    expect(validateTelephonyDraft({ ...base, inboundNumber: "+919876543210", teamTelephony: [team("t1", "", "9876543210")] }))
      .toEqual(["Teams, row 1: Each team needs its own numbers; the same number is on two teams."]);
    expect(validateTelephonyDraft({ ...base, teamTelephony: [team("t1", "", "", "http://panel.example.com")] })).toEqual(["Teams, row 1: Web addresses must start with https://."]);
    expect(validateTelephonyDraft({ ...base, teamTelephony: [team("t1", "+919000000001", "+919000000001"), team("t2", "+919000000003", "+919000000004")] })).toEqual([]);
  });
});

// What the screen sends must pass the server's own save validation.
describe("saving the draft through the real validator", () => {
  const admin = { id: "user-1", tenantId: "tenant-1", isTenantAdmin: true } as any;
  beforeEach(() => {
    for (const fn of Object.values(db)) fn.mockReset();
    process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY = process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY || "test-draft-encryption-key";
    db.queryOne
      .mockResolvedValueOnce({ id: "setting-1", config: {}, isActive: false, webhookToken: "t".repeat(64) })
      .mockImplementationOnce(async (_sql: string, params: unknown[]) => ({ id: "setting-1", type: "TELEPHONY", config: params[0], isActive: true, updatedAt: "now", webhookToken: "t".repeat(64) }));
    db.query.mockResolvedValue([{ id: "u-1" }, { id: "u-2" }]);
  });

  it("accepts a Plivo draft and returns the same shape the screen reads back", async () => {
    const draft: TelephonyDraft = {
      ...draftFromServer({}), providerKind: "plivo", isActive: true, plivoAuthId: "AUTH", plivoAuthToken: "tok",
      inboundNumber: "98765 43210", outboundCallerId: "9876543210", defaultAgentNumber: "9123456780",
      userAgentMappings: [{ userId: "u-1", phoneNumber: "9000000001", agentId: "" }, { userId: "", phoneNumber: "", agentId: "" }],
    };
    expect(validateTelephonyDraft(draft)).toEqual([]);
    const saved = await saveTelephonySettingsForTenant(admin, draftToPayload(draft));
    expect((saved as any).config).toMatchObject({ provider: "plivo", inboundNumber: "+919876543210", defaultAgentNumber: "+919123456780", userAgentMappings: [{ userId: "u-1", phoneNumber: "+919000000001", agentId: "" }] });
    expect(draftFromServer({ config: { ...(saved as any).config, hasPlivoAuthToken: true }, isActive: true })).toMatchObject({ providerKind: "plivo", inboundNumber: "+919876543210" });
  });

  it("accepts a custom draft with an agent table", async () => {
    const draft: TelephonyDraft = {
      ...draftFromServer({}), providerKind: "custom", isActive: true, customProviderName: "MCube",
      clickToCallUrl: "https://dialer.example.com/api/call", inboundNumber: "9876543210", defaultAgentNumber: "9123456780",
      clickToCallHeaders: [{ key: "Authorization", value: "Bearer x" }, { key: "", value: "" }],
      userAgentMappings: [{ userId: "u-1", phoneNumber: "9000000001", agentId: "201" }, { userId: "u-2", phoneNumber: "", agentId: "202" }],
    };
    expect(validateTelephonyDraft(draft)).toEqual([]);
    const saved = await saveTelephonySettingsForTenant(admin, draftToPayload(draft));
    const config = (saved as any).config;
    expect(config).toMatchObject({ provider: "custom", customProviderName: "MCube", inboundNumber: "+919876543210" });
    expect(config.userAgentMappings).toEqual([{ userId: "u-1", phoneNumber: "+919000000001", agentId: "201" }, { userId: "u-2", phoneNumber: "", agentId: "202" }]);
    expect(config.clickToCallHeaders).toHaveLength(1);
    expect(draftFromServer({ config, isActive: true })).toMatchObject({ providerKind: "custom", customProviderName: "MCube" });
  });

  it("saves a switched-off panel as off on the server, keeping the server's reading of no URL as off", async () => {
    const draft: TelephonyDraft = { ...draftFromServer({}), agentPanelEnabled: false, agentPanelUrl: "https://soft.example.com/a" };
    expect(validateTelephonyDraft(draft)).toEqual([]);
    const config = (await saveTelephonySettingsForTenant(admin, draftToPayload(draft)) as any).config;
    expect(config.agentPanelUrl).toBe("");
    expect(config).not.toHaveProperty("agentPanelEnabled");
    expect(draftFromServer({ config }).agentPanelEnabled).toBe(false);
  });

  it("accepts the untouched defaults for an unset workspace", async () => {
    const saved = await saveTelephonySettingsForTenant(admin, draftToPayload(draftFromServer({})));
    expect((saved as any).config.provider).toBe("");
  });
});
