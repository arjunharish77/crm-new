import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// App actions, app report datasets and external-integration pushes go
// through safeOutboundFetch -- guard, no redirects, timeout, size cap.
const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute, jsonbParam: (value: unknown) => JSON.stringify(value ?? null) };
});
const guard = vi.hoisted(() => ({ resolveSafeOutboundDestination: vi.fn() }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/module-entitlements", () => ({
  assertModuleEnabled: vi.fn().mockResolvedValue(undefined),
  assertTenantModule: vi.fn().mockResolvedValue(undefined),
  isModuleEnabledForTenant: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  resolveSafeOutboundDestination: guard.resolveSafeOutboundDestination,
}));

import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { getAppReportData, invokeAppAction } from "@/lib/repositories/marketplace-postgres";
import { pushExternalIntegration } from "@/lib/repositories/external-integrations-postgres";

const user = { id: "user-1", tenantId: "tenant-1" };
const fetchMock = vi.fn();
const publicDestination = async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] });
const refused = () => guard.resolveSafeOutboundDestination.mockRejectedValueOnce(new UnsafeDestinationError("This destination resolves to a disallowed address"));

beforeEach(() => {
  dbMocks.query.mockReset();
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset().mockResolvedValue(1);
  guard.resolveSafeOutboundDestination.mockReset().mockImplementation(publicDestination);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("automation app action (invokeAppAction)", () => {
  const appRows = () => dbMocks.queryOne
    .mockResolvedValueOnce({ id: "install-1" })
    .mockResolvedValueOnce({ scope: "write" })
    .mockResolvedValueOnce({ webhookUrl: "http://10.0.0.5/hook", name: "App", isActive: true })
    .mockResolvedValueOnce({ inputSchema: [] })
    .mockResolvedValueOnce(null);
  const runRow = () => dbMocks.execute.mock.calls.at(-1)![1] as unknown[];

  it("refuses an internal webhook address without calling it, and records why", async () => {
    appRows();
    refused();
    const result = await invokeAppAction(user, "app-1", "push", {}, "automation-1");
    expect(result).toMatchObject({ status: "FAILED", errorMessage: "This destination resolves to a disallowed address" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(runRow()[6]).toBe("FAILED");
  });

  it("does not follow redirects", async () => {
    appRows();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }));
    const result = await invokeAppAction(user, "app-1", "push", {}, null);
    expect(result).toMatchObject({ status: "FAILED", httpStatus: 302, errorMessage: "HTTP 302" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });

  it("keeps 2,000 characters of a large answer", async () => {
    appRows();
    fetchMock.mockResolvedValueOnce(new Response("y".repeat(100_000), { status: 200 }));
    const result = await invokeAppAction(user, "app-1", "push", {}, null);
    expect(result.status).toBe("SUCCESS");
    expect((result as { responseBody: string }).responseBody).toHaveLength(2000);
  });
});

describe("app report dataset (getAppReportData)", () => {
  const reportRows = () => dbMocks.queryOne
    .mockResolvedValueOnce({ id: "install-1" })
    .mockResolvedValueOnce({ scope: "read" })
    .mockResolvedValueOnce({ webhookUrl: "https://app.example.com/hook", isActive: true, cacheTtlMinutes: 5, columnSchema: [] })
    .mockResolvedValueOnce(null);
  const cacheRow = () => dbMocks.execute.mock.calls.at(-1)![1] as unknown[];

  it("refuses an unsafe address and caches the error, not a response", async () => {
    reportRows();
    refused();
    const result = await getAppReportData(user, "app-1", "admissions", { forceRefresh: true });
    expect(result).toMatchObject({ status: "ERROR", errorMessage: "This destination resolves to a disallowed address", rows: [] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(cacheRow()[5]).toBe("ERROR");
  });

  it("rejects an answer over 2 MB", async () => {
    reportRows();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ rows: [{ note: "z".repeat(2 * 1024 * 1024) }] }), { status: 200 }));
    const result = await getAppReportData(user, "app-1", "admissions", { forceRefresh: true });
    expect(result).toMatchObject({ status: "ERROR", errorMessage: "App response is larger than 2 MB" });
  });

  it("still reads normal rows", async () => {
    reportRows();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ rows: [{ a: 1 }, { a: 2 }] }), { status: 200 }));
    const result = await getAppReportData(user, "app-1", "admissions", { forceRefresh: true });
    expect(result).toMatchObject({ status: "OK", rows: [{ a: 1 }, { a: 2 }] });
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });
});

describe("external-integration push", () => {
  // Dispatch by statement: the phone-token lookup also reads through queryOne.
  const integration = () => dbMocks.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('"ExternalIntegration"')) return { id: "int-1", endpointUrl: "https://erp.example.com/leads", authType: "NONE", httpMethod: "POST", config: { payloadTemplate: "{}" }, secretConfig: {} };
    if (sql.includes('"ExternalPushAttempt"')) return { id: "attempt-1", status: params[9], errorMessage: params[10], responseStatusCode: params[6] };
    return null;
  });

  it("refuses an internal address without calling it", async () => {
    integration();
    refused();
    const attempt = await pushExternalIntegration(user, "int-1", {});
    expect(attempt).toMatchObject({ status: "FAILED", errorMessage: "This destination resolves to a disallowed address" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not follow redirects", async () => {
    integration();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "http://172.17.0.1/" } }));
    const attempt = await pushExternalIntegration(user, "int-1", {});
    expect(attempt).toMatchObject({ status: "FAILED", responseStatusCode: 301, errorMessage: "Request failed with status 301" });
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });

  it("a timeout is recorded as 'Request timed out'", async () => {
    integration();
    fetchMock.mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    const attempt = await pushExternalIntegration(user, "int-1", {});
    expect(attempt).toMatchObject({ status: "FAILED", errorMessage: "Request timed out" });
  });
});
