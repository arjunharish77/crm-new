import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ queryOneAsSystem: vi.fn(), queryOne: vi.fn(), query: vi.fn() }));
const rate = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));
const modules = vi.hoisted(() => ({ isModuleEnabledForTenant: vi.fn() }));
const ingest = vi.hoisted(() => ({ ingestCallUpdate: vi.fn() })); // the write at the end of the pipeline

vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/rate-limit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/rate-limit")>()), ...rate }));
vi.mock("crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("crypto")>();
  return { ...actual, default: actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});
vi.mock("@/lib/server/module-entitlements", () => modules);
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneCountry: async () => "IN" }));
vi.mock("@/lib/server/date-format", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/date-format")>()),
  getTenantTimeZone: async () => "Asia/Kolkata",
}));
vi.mock("@/lib/server/telephony-webhook", () => ({ recordTelephonyCallEvent: ingest.ingestCallUpdate }));

import { GET, POST } from "@/app/api/integrations/telephony/webhook/u/[settingId]/[token]/route";

const TOKEN = "a".repeat(64);
const setting = { id: "0b7c9d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e", tenantId: "tenant-1", isActive: true, webhookToken: TOKEN, config: { provider: "custom", callUpdateFieldMap: { providerCallId: "callid", status: "dialstatus" } } };
const params = (token = TOKEN) => ({ params: Promise.resolve({ settingId: "0b7c9d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e", token }) });

beforeEach(() => {
  vi.clearAllMocks();
  modules.isModuleEnabledForTenant.mockResolvedValue(true);
  rate.checkRateLimit.mockResolvedValue({ allowed: true });
  ingest.ingestCallUpdate.mockResolvedValue({ id: "log-1", status: "ringing", leadId: null, deduped: false });
});

it("accepts a form post and maps it", async () => {
  db.queryOneAsSystem.mockResolvedValueOnce(setting);
  const response = await POST(new Request(`http://localhost/api/integrations/telephony/webhook/u/setting-1/${TOKEN}`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "callid=C1&dialstatus=NOANSWER",
  }), params());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, callLogId: "log-1" });
  expect(ingest.ingestCallUpdate).toHaveBeenCalledWith("tenant-1", expect.objectContaining({ providerCallId: "C1", status: "no-answer", metadata: expect.objectContaining({ source: "call-update-url" }) }), undefined);
});

it("accepts GET with query fields", async () => {
  db.queryOneAsSystem.mockResolvedValueOnce(setting);
  const response = await GET(new Request(`http://localhost/x?callid=C2&dialstatus=busy`), params());
  expect(response.status).toBe(200);
  expect(ingest.ingestCallUpdate).toHaveBeenCalledWith("tenant-1", expect.objectContaining({ providerCallId: "C2", status: "busy" }), undefined);
});

it("answers 400 for a body that is not JSON or a form", async () => {
  db.queryOneAsSystem.mockResolvedValueOnce(setting);
  const response = await POST(new Request("http://localhost/x", { method: "POST", body: "{nope" }), params());
  expect(response.status).toBe(400);
  expect(ingest.ingestCallUpdate).not.toHaveBeenCalled();
});

it.each([
  ["wrong token", { ...setting }, "b".repeat(64)],
  ["short token", { ...setting }, "a"],
  ["unknown setting", null, TOKEN],
  ["inactive", { ...setting, isActive: false }, TOKEN],
  ["Plivo workspace", { ...setting, config: { provider: "plivo" } }, TOKEN],
  ["setting without a token", { ...setting, webhookToken: null }, TOKEN],
])("answers 404 for %s, without ingesting", async (_label, row, token) => {
  db.queryOneAsSystem.mockResolvedValueOnce(row);
  const response = await POST(new Request("http://localhost/x", { method: "POST", body: "{}" }), params(token as string));
  expect(response.status).toBe(404);
  expect(ingest.ingestCallUpdate).not.toHaveBeenCalled();
});

it("answers 404 when the phone module is off", async () => {
  db.queryOneAsSystem.mockResolvedValueOnce(setting);
  modules.isModuleEnabledForTenant.mockResolvedValueOnce(false);
  const response = await POST(new Request("http://localhost/x", { method: "POST", body: "{}" }), params());
  expect(response.status).toBe(404);
  expect(ingest.ingestCallUpdate).not.toHaveBeenCalled();
});

it("refuses bodies over 64 KB with 413", async () => {
  const response = await POST(new Request("http://localhost/x", { method: "POST", body: "x".repeat(65 * 1024) }), params());
  expect(response.status).toBe(413);
  expect(db.queryOneAsSystem).not.toHaveBeenCalled();
});

it("answers 429 past the per-workspace limit", async () => {
  db.queryOneAsSystem.mockResolvedValueOnce(setting);
  rate.checkRateLimit.mockResolvedValueOnce({ allowed: false });
  const response = await POST(new Request("http://localhost/x", { method: "POST", body: "{}" }), params());
  expect(response.status).toBe(429);
  expect(rate.checkRateLimit).toHaveBeenCalledWith(expect.objectContaining({ key: "telephony-call-update:0b7c9d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e", limit: 600 }));
});

it("compares the token in constant time", async () => {
  const { timingSafeEqual: spy } = await import("crypto");
  db.queryOneAsSystem.mockResolvedValueOnce(setting);
  await POST(new Request("http://localhost/x", { method: "POST", body: "{}" }), params());
  expect(spy).toHaveBeenCalled();
});

it("keeps the token out of the error log", async () => {
  db.queryOneAsSystem.mockRejectedValueOnce(new Error("db down"));
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const response = await POST(new Request(`http://localhost/x/${TOKEN}`, { method: "POST", body: "{}" }), params());
  expect(response.status).toBe(500);
  expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  log.mockRestore();
});

// G5 review fix 7: the token is stored sealed; the URL opens it for the row's workspace and compares
// in constant time. A legacy plain-text token (above) keeps working until the rewrap seals it.
describe("sealed call-update token", () => {
  it("accepts the right token against a sealed stored value and refuses others", async () => {
    const { sealSecret } = await import("@/lib/server/secret-encryption");
    const sealed = sealSecret(TOKEN, { purpose: "telephony.call_update_token", tenantId: "tenant-1" });
    expect(sealed).not.toContain(TOKEN);
    db.queryOneAsSystem.mockResolvedValueOnce({ ...setting, webhookToken: sealed });
    const ok = await POST(new Request("http://localhost/x", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "callid=C9&dialstatus=busy" }), params());
    expect(ok.status).toBe(200);
    for (const token of ["b".repeat(64), sealed, "a"]) {
      db.queryOneAsSystem.mockResolvedValueOnce({ ...setting, webhookToken: sealed });
      expect((await POST(new Request("http://localhost/x", { method: "POST", body: "{}" }), params(token))).status).toBe(404);
    }
  });
});
