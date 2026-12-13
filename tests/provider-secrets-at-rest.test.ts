import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSealedSecretJson, openSecretJson, sealSecretJson } from "@/lib/server/secret-encryption";

// Provider and integration credentials are stored sealed and opened only to send.
const queryMock = vi.fn();
const queryOneMock = vi.fn();
const executeMock = vi.fn();
vi.mock("@/lib/db/query", () => ({
  query: queryMock, queryOne: queryOneMock, execute: executeMock,
  queryAsSystem: queryMock, queryOneAsSystem: queryOneMock, executeAsSystem: executeMock,
  jsonbParam: (value: unknown) => value,
}));
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined), assertModuleEnabled: vi.fn(async () => undefined) }));

vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  resolveSafeOutboundDestination: vi.fn(async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] })),
}));

const admin = { id: "admin-1", tenantId: "tenant-1" };

beforeEach(() => {
  queryMock.mockReset();
  queryOneMock.mockReset();
  executeMock.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe("communication providers", () => {
  it("upsert stores a sealed secretConfig", async () => {
    queryOneMock.mockImplementationOnce(async (_sql: string, params: unknown[]) => ({ id: "p-1", tenantId: "tenant-1", channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: {}, secretConfig: params[6], isActive: true }));
    const { upsertCommunicationProviderForTenant } = await import("@/lib/server/communications");
    const result = await upsertCommunicationProviderForTenant(admin, { channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: {}, secretConfig: { username: "u", password: "p" } } as any);
    const stored = queryOneMock.mock.calls[0][1][6];
    expect(isSealedSecretJson(stored)).toBe(true);
    expect(openSecretJson(stored)).toEqual({ username: "u", password: "p" });
    expect(result.secretConfig).toEqual({ username: "********", password: "********" });
  });

  it("an empty secretConfig still means 'keep the stored one'", async () => {
    queryOneMock.mockResolvedValueOnce({ id: "p-1", secretConfig: sealSecretJson({ password: "p" }) });
    const { upsertCommunicationProviderForTenant } = await import("@/lib/server/communications");
    await upsertCommunicationProviderForTenant(admin, { channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: {}, secretConfig: {} } as any);
    expect(queryOneMock.mock.calls[0][1][6]).toEqual({});
  });

  it("list masks the real key names of a sealed secretConfig", async () => {
    queryMock.mockResolvedValueOnce([{ id: "p-1", channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: {}, secretConfig: sealSecretJson({ username: "u", password: "p" }) }]);
    const { listCommunicationProvidersForTenant } = await import("@/lib/server/communications");
    const rows = await listCommunicationProvidersForTenant(admin);
    expect(rows[0].secretConfig).toEqual({ username: "********", password: "********" });
  });

  it("the sending path opens sealed and legacy secretConfig alike", async () => {
    const { withOpenProviderSecrets } = await import("@/lib/server/communications");
    expect(withOpenProviderSecrets({ id: "p-1", secretConfig: sealSecretJson({ headers: { Authorization: "Bearer t" } }) })?.secretConfig).toEqual({ headers: { Authorization: "Bearer t" } });
    expect(withOpenProviderSecrets({ id: "p-1", secretConfig: { password: "legacy" } })?.secretConfig).toEqual({ password: "legacy" });
    expect(withOpenProviderSecrets(null)).toBeNull();
  });
});

describe("external integrations", () => {
  it("create stores a sealed secretConfig", async () => {
    queryOneMock.mockResolvedValueOnce({ id: "i-1" });
    const { createExternalIntegrationForTenant } = await import("@/lib/repositories/external-integrations-postgres");
    await createExternalIntegrationForTenant(admin, { name: "ERP", endpointUrl: "https://erp.example/leads", authType: "BEARER", config: { payloadTemplate: "{}" }, secretConfig: { bearerToken: "real-token" } });
    const stored = queryOneMock.mock.calls[0][1][8];
    expect(isSealedSecretJson(stored)).toBe(true);
    expect(openSecretJson(stored)).toEqual({ bearerToken: "real-token" });
  });

  it("a push sends the opened token", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    queryOneMock
      .mockResolvedValueOnce({ id: "i-1", tenantId: "tenant-1", endpointUrl: "https://erp.example/leads", httpMethod: "POST", authType: "BEARER", config: { payloadTemplate: "{}" }, secretConfig: sealSecretJson({ bearerToken: "real-token" }), isActive: true })
      .mockResolvedValueOnce({ id: "attempt-1", status: "SUCCESS" });
    const { pushExternalIntegration } = await import("@/lib/repositories/external-integrations-postgres");
    await pushExternalIntegration(admin, "i-1", {});
    expect(fetchMock).toHaveBeenCalledWith("https://erp.example/leads", expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer real-token" }) }));
  });
});
