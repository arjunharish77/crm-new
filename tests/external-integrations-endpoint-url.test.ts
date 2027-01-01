import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isEncryptedSecret, openSecretJson, readStoredSecret, sealSecret, sealSecretJson } from "@/lib/server/secret-encryption";

// Piece 1 (2026-12-16): the external-push endpoint URL is sealed at rest
// (external_integration.endpoint_url), legacy plain rows still work, every response a screen reads
// carries it masked, and the push itself still sends the real URL.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({
  query: db.query, queryOne: db.queryOne, execute: db.execute,
  queryAsSystem: db.query, queryOneAsSystem: db.queryOne, executeAsSystem: db.execute,
  jsonbParam: (value: unknown) => value,
}));
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined), assertModuleEnabled: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  resolveSafeOutboundDestination: vi.fn(async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] })),
}));
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: vi.fn(async () => ({ id: "admin-1", tenantId: "tenant-1" })) }));
vi.mock("@/lib/server/integrations-access", () => ({ hasIntegrationsAccess: () => true }));
// The push history asks whether the reader can open the record (tests/external-push-access.test.ts); here they can.
vi.mock("@/lib/server/crm", () => ({ assertRecordVisibleForUser: vi.fn(async () => undefined) }));

import {
  createExternalIntegrationForTenant, getExternalIntegrationForTenant, listExternalIntegrationsForTenant, listExternalPushAttemptsForRecord,
  previewExternalIntegrationPush, pushExternalIntegration, updateExternalIntegrationForTenant,
} from "@/lib/repositories/external-integrations-postgres";

const admin = { id: "admin-1", tenantId: "tenant-1" };
const KEY = "402809e9abcdef0123456789";
const REAL_URL = `https://lapps-in21.leadsquared.com/executebylapptoken?name=da_1&stage=Live&xapikey=${KEY}&excludemetainresponse=1`;
const MASKED_URL = "https://lapps-in21.leadsquared.com/executebylapptoken?name=da_1&stage=Live&xapikey=••••&excludemetainresponse=1";
const urlCtx = (id: string) => ({ purpose: "external_integration.endpoint_url" as const, tenantId: "tenant-1", ref: `credref:external_integration:${id}` });
const secretCtx = { purpose: "external_integration.secret_config" as const, tenantId: "tenant-1" };

function row(id: string, endpointUrl: string, extra: Record<string, unknown> = {}) {
  return { id, tenantId: "tenant-1", name: "LSQ", targetSystem: "LeadSquared", endpointUrl, httpMethod: "POST", authType: "NONE", config: { payloadTemplate: "{}" }, isActive: true, ...extra };
}

beforeEach(() => {
  db.query.mockReset();
  db.queryOne.mockReset();
  db.execute.mockReset();
  db.query.mockResolvedValue([]);
  db.execute.mockResolvedValue(0);
});
afterEach(() => vi.restoreAllMocks());

describe("create", () => {
  it("seals the URL in the endpointUrl column and returns it masked", async () => {
    db.queryOne.mockImplementationOnce(async (_sql: string, params: unknown[]) => row(String(params[0]), String(params[4])));
    const created = await createExternalIntegrationForTenant(admin, { name: "LSQ", endpointUrl: `  ${REAL_URL} `, config: { payloadTemplate: "{}" } });
    const stored = db.queryOne.mock.calls[0][1][4];
    expect(isEncryptedSecret(stored)).toBe(true);
    expect(String(stored)).not.toContain(KEY);
    expect(readStoredSecret(stored, urlCtx(created.id))).toBe(REAL_URL);
    expect(created.endpointUrl).toBe(MASKED_URL);
    expect(JSON.stringify(created)).not.toContain(KEY);
  });

  it("refuses a masked, missing or non-http URL before writing anything", async () => {
    await expect(createExternalIntegrationForTenant(admin, { name: "x", endpointUrl: MASKED_URL })).rejects.toThrow("ENDPOINT_URL_MASKED");
    await expect(createExternalIntegrationForTenant(admin, { name: "x", endpointUrl: "  " })).rejects.toThrow("ENDPOINT_URL_REQUIRED");
    await expect(createExternalIntegrationForTenant(admin, { name: "x", endpointUrl: "ftp://h.example/x" })).rejects.toThrow("ENDPOINT_URL_INVALID");
    await expect(createExternalIntegrationForTenant(admin, { name: "x", endpointUrl: "not a url" })).rejects.toThrow("ENDPOINT_URL_INVALID");
    expect(db.queryOne).not.toHaveBeenCalled();
  });
});

describe("list and get", () => {
  it("masks sealed and legacy plain rows alike", async () => {
    db.query.mockResolvedValueOnce([row("i-1", sealSecret(REAL_URL, urlCtx("i-1"))), row("i-2", REAL_URL), row("i-3", "https://erp.example/leads")]);
    const rows = await listExternalIntegrationsForTenant(admin);
    expect(rows.map((r: any) => r.endpointUrl)).toEqual([MASKED_URL, MASKED_URL, "https://erp.example/leads"]);
    expect(rows.every((r: any) => r.endpointUrlUnreadable === false)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(KEY);
  });

  it("an unreadable sealed URL is flagged, not thrown and not shown", async () => {
    const otherWorkspace = sealSecret(REAL_URL, { purpose: "external_integration.endpoint_url", tenantId: "tenant-2" });
    db.queryOne.mockResolvedValueOnce(row("i-1", `${otherWorkspace.slice(0, -4)}AAAA`));
    const got = await getExternalIntegrationForTenant(admin, "i-1");
    expect(got.endpointUrl).toBe("");
    expect(got.endpointUrlUnreadable).toBe(true);
  });
});

describe("update (kept-value protocol)", () => {
  const updateSql = () => db.queryOne.mock.calls.find(([sql]) => String(sql).startsWith('update "ExternalIntegration"'))!;

  it("a blank, absent or ******** URL keeps the stored one (no endpointUrl column written)", async () => {
    for (const endpointUrl of [undefined, "", "   ", "********"]) {
      db.queryOne.mockReset();
      db.queryOne.mockImplementation(async (sql: string) => (String(sql).startsWith("update") ? row("i-1", REAL_URL) : null));
      const updated = await updateExternalIntegrationForTenant(admin, "i-1", { name: "LSQ 2", endpointUrl });
      expect(String(updateSql()[0])).not.toContain('"endpointUrl" =');
      expect(updated.endpointUrl).toBe(MASKED_URL);
    }
  });

  it("a typed URL is sealed and audited by name only", async () => {
    db.queryOne.mockImplementation(async (sql: string, params: unknown[]) => (String(sql).startsWith("update") ? row("i-1", String(params[2])) : null));
    const updated = await updateExternalIntegrationForTenant(admin, "i-1", { endpointUrl: "https://new.example/hook?token=t0k" });
    const [sql, params] = updateSql();
    expect(String(sql)).toContain('"endpointUrl" = $3');
    expect(isEncryptedSecret(params[2])).toBe(true);
    expect(readStoredSecret(params[2] as string, urlCtx("i-1"))).toBe("https://new.example/hook?token=t0k");
    expect(updated.endpointUrl).toBe("https://new.example/hook?token=••••");
    const { writeAuditRow } = await import("@/lib/server/audit-write");
    expect(writeAuditRow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "CREDENTIAL_CHANGED", extraMetadata: { purpose: "external_integration.endpoint_url", fields: ["endpointUrl"] } }), undefined);
    expect(JSON.stringify(vi.mocked(writeAuditRow).mock.calls)).not.toContain("t0k");
  });

  it("the masked URL sent back unchanged keeps the stored one; an edited masked URL is refused", async () => {
    db.queryOne.mockImplementation(async (sql: string) => {
      if (String(sql).startsWith('select "endpointUrl"')) return { endpointUrl: sealSecret(REAL_URL, urlCtx("i-1")), secretConfig: {} };
      return row("i-1", REAL_URL);
    });
    await updateExternalIntegrationForTenant(admin, "i-1", { endpointUrl: MASKED_URL });
    expect(String(updateSql()[0])).not.toContain('"endpointUrl" =');
    await expect(updateExternalIntegrationForTenant(admin, "i-1", { endpointUrl: MASKED_URL.replace("Live", "Test") })).rejects.toThrow("ENDPOINT_URL_MASKED");
  });

  it("blank secret fields keep the stored secretConfig; a typed one is merged into it", async () => {
    const storedBag = sealSecretJson({ apiKey: "old-key", bearerToken: "old-bearer" }, secretCtx);
    db.queryOne.mockImplementation(async (sql: string) => {
      if (String(sql).startsWith('select "endpointUrl"')) return { endpointUrl: REAL_URL, secretConfig: storedBag };
      return row("i-1", REAL_URL);
    });
    await updateExternalIntegrationForTenant(admin, "i-1", { secretConfig: {} });
    expect(String(updateSql()[0])).not.toContain('"secretConfig" =');
    db.queryOne.mockClear();
    await updateExternalIntegrationForTenant(admin, "i-1", { secretConfig: { apiKey: "", bearerToken: "new-bearer" } });
    const [sql, params] = updateSql();
    expect(String(sql)).toContain('"secretConfig" = $3');
    expect(openSecretJson(params[2], secretCtx)).toEqual({ apiKey: "old-key", bearerToken: "new-bearer" });
  });
});

describe("push and history", () => {
  for (const [label, stored] of [["sealed", () => sealSecret(REAL_URL, urlCtx("i-1"))], ["legacy plain", () => REAL_URL]] as const) {
    it(`a push sends the real URL (${label} row) and keeps only the masked URL`, async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
      const storedUrl = stored();
      db.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
        if (String(sql).includes('from "ExternalIntegration"')) return { ...row("i-1", storedUrl), secretConfig: {} };
        if (String(sql).includes('insert into "ExternalPushAttempt"')) return { id: "attempt-1", requestPayload: params[5], status: "SUCCESS" };
        return null;
      });
      const attempt = await pushExternalIntegration(admin, "i-1", {});
      expect(fetchMock).toHaveBeenCalledWith(REAL_URL, expect.anything());
      expect(attempt.requestPayload.url).toBe(MASKED_URL);
      expect(JSON.stringify(attempt)).not.toContain(KEY);
    });
  }

  it("the preview shows the masked URL, with the API_KEY_QUERY key still redacted", async () => {
    db.queryOne.mockResolvedValueOnce({ ...row("i-1", sealSecret(REAL_URL, urlCtx("i-1")), { authType: "API_KEY_QUERY", config: { payloadTemplate: "{}", apiKeyQueryParamName: "code" } }), secretConfig: sealSecretJson({ apiKey: "query-key" }, secretCtx) });
    const preview = await previewExternalIntegrationPush(admin, "i-1", { leadId: null, opportunityId: null });
    expect(preview.url).toContain("xapikey=••••");
    expect(preview.url).toContain("code=%5BREDACTED%5D");
    expect(JSON.stringify(preview)).not.toContain(KEY);
    expect(JSON.stringify(preview)).not.toContain("query-key");
  });

  it("history saved before masking is masked on read", async () => {
    db.query.mockResolvedValueOnce([{ id: "a-1", status: "SUCCESS", requestPayload: { method: "POST", url: REAL_URL, body: {} } }, { id: "a-2", status: "FAILED", requestPayload: null }]);
    const attempts = await listExternalPushAttemptsForRecord(admin, { leadId: "l-1" });
    expect(attempts[0].requestPayload.url).toBe(MASKED_URL);
    expect(attempts[1].requestPayload).toBeNull();
  });
});

describe("routes never return the raw query secret", () => {
  const req = (url: string, init?: RequestInit) => new Request(`http://localhost${url}`, init);

  it("GET list and GET one", async () => {
    db.query.mockResolvedValueOnce([row("i-1", REAL_URL), row("i-2", sealSecret(REAL_URL, urlCtx("i-2")))]);
    const { GET } = await import("@/app/api/settings/integrations/external/route");
    const list = await (await GET(req("/api/settings/integrations/external"))).text();
    expect(list).not.toContain(KEY);
    expect(list).toContain("xapikey=••••");

    db.queryOne.mockResolvedValueOnce(row("i-1", REAL_URL));
    const one = await import("@/app/api/settings/integrations/external/[id]/route");
    const body = await (await one.GET(req("/api/settings/integrations/external/i-1"), { params: Promise.resolve({ id: "i-1" }) })).text();
    expect(body).not.toContain(KEY);
  });

  it("POST and PATCH answer masked; bad URLs are 400s with a readable message", async () => {
    db.queryOne.mockImplementationOnce(async (_sql: string, params: unknown[]) => row(String(params[0]), String(params[4])));
    const { POST } = await import("@/app/api/settings/integrations/external/route");
    const created = await POST(req("/api/settings/integrations/external", { method: "POST", body: JSON.stringify({ name: "LSQ", endpointUrl: REAL_URL }) }));
    expect(created.status).toBe(200);
    expect(await created.text()).not.toContain(KEY);

    const masked = await POST(req("/api/settings/integrations/external", { method: "POST", body: JSON.stringify({ name: "LSQ", endpointUrl: MASKED_URL }) }));
    expect(masked.status).toBe(400);
    expect((await masked.json()).message).toMatch(/masked/i);

    db.queryOne.mockImplementation(async (sql: string, params: unknown[]) => (String(sql).startsWith("update") ? row("i-1", String(params[2])) : null));
    const { PATCH } = await import("@/app/api/settings/integrations/external/[id]/route");
    const patched = await PATCH(req("/api/settings/integrations/external/i-1", { method: "PATCH", body: JSON.stringify({ endpointUrl: REAL_URL }) }), { params: Promise.resolve({ id: "i-1" }) });
    expect(patched.status).toBe(200);
    expect(await patched.text()).not.toContain(KEY);
  });

  it("the attempts route masks history", async () => {
    db.query.mockResolvedValueOnce([{ id: "a-1", requestPayload: { url: REAL_URL } }]);
    const { GET } = await import("@/app/api/external-integrations/attempts/route");
    const body = await (await GET(req("/api/external-integrations/attempts?leadId=l-1"))).text();
    expect(body).not.toContain(KEY);
  });
});
