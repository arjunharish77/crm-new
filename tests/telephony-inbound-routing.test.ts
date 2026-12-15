import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ queryOneAsSystem: vi.fn(), queryOne: vi.fn(), query: vi.fn() }));
const rate = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));
const modules = vi.hoisted(() => ({ isModuleEnabledForTenant: vi.fn() }));

vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/rate-limit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/rate-limit")>()), ...rate }));
vi.mock("@/lib/server/module-entitlements", () => modules);
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneCountry: async () => "IN" }));

import { GET, POST } from "@/app/api/integrations/telephony/routing/u/[settingId]/[token]/route";

const TOKEN = "c".repeat(64);
const SETTING_ID = "0b7c9d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
const OWNER = "8c1d2b7a-0000-4000-8000-000000000001";
const OTHER = "8c1d2b7a-0000-4000-8000-000000000002";
const config = {
  provider: "custom",
  defaultAgentNumber: "+919000000000",
  userAgentMappings: [{ userId: OWNER, phoneNumber: "+919876543210", agentId: "201" }],
  callUpdateFieldMap: { from: "custnumber" },
};
const setting = { id: SETTING_ID, tenantId: "tenant-1", isActive: true, webhookToken: TOKEN, config };
const params = (token = TOKEN) => ({ params: Promise.resolve({ settingId: SETTING_ID, token }) });
const lead = (over: Record<string, unknown> = {}) => ({ leadId: "lead-1", ownerId: OWNER, ownerActive: true, ownerName: "Ravi Kumar", ownerPhone: null, ...over });
const get = (qs: string, token = TOKEN) => GET(new Request(`http://localhost/api/integrations/telephony/routing/u/${SETTING_ID}/${token}?${qs}`), params(token));

beforeEach(() => {
  vi.clearAllMocks();
  modules.isModuleEnabledForTenant.mockResolvedValue(true);
  rate.checkRateLimit.mockResolvedValue({ allowed: true });
  db.queryOneAsSystem.mockResolvedValue(setting);
  db.query.mockResolvedValue([lead()]);
});

describe("inbound routing lookup: the lead's owner only", () => {
  it("answers the owner's Agents-table phone in three formats, their agent id and the lead", async () => {
    const response = await get("caller=9123456780&landing=8045000000");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      found: true, routedBy: "lead-owner", agentPhone: "9876543210", agentPhoneE164: "+919876543210", agentPhoneDigits: "919876543210",
      agentId: "201", agentName: "Ravi Kumar", leadId: "lead-1",
    });
    // Matched by the caller's digits in this workspace only.
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('"deletedAt" is null'), ["tenant-1", "919123456780"]);
    expect(rate.checkRateLimit).toHaveBeenCalledWith(expect.objectContaining({ key: `telephony-routing:${SETTING_ID}`, limit: 600 }));
  });

  it("uses the owner's profile phone when they have no Agents row, and never the workspace default agent phone", async () => {
    db.query.mockResolvedValueOnce([lead({ ownerId: OTHER, ownerPhone: "+91 99887 76655" })]);
    const body = await (await get("caller=9123456780")).json();
    expect(body).toMatchObject({ found: true, agentPhone: "9988776655", agentPhoneE164: "+919988776655", agentId: "" });

    db.query.mockResolvedValueOnce([lead({ ownerId: OTHER, ownerPhone: null })]);
    expect(await (await get("caller=9123456780")).json()).toEqual({ found: false, reason: "OWNER_HAS_NO_PHONE" });
  });

  it("routes to the shared owner when several leads have the number, and refuses to guess between owners", async () => {
    db.query.mockResolvedValueOnce([lead({ leadId: "lead-new" }), lead({ leadId: "lead-old" }), lead({ leadId: "lead-x", ownerId: null })]);
    expect(await (await get("caller=9123456780")).json()).toMatchObject({ found: true, leadId: "lead-new", agentId: "201" });

    db.query.mockResolvedValueOnce([lead(), lead({ leadId: "lead-2", ownerId: OTHER })]);
    expect(await (await get("caller=9123456780")).json()).toEqual({ found: false, reason: "MULTIPLE_OWNERS" });
  });

  it.each([
    ["no lead has the number", [], "LEAD_NOT_FOUND"],
    ["the lead has no owner", [lead({ ownerId: null })], "NO_OWNER"],
    ["the owner is deactivated or deleted", [lead({ ownerActive: false })], "OWNER_INACTIVE"],
  ])("answers found: false when %s", async (_label, rows, reason) => {
    db.query.mockResolvedValueOnce(rows);
    const response = await get("caller=9123456780");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ found: false, reason });
  });

  it("reads the caller from a JSON or form body, any accepted name, or the dialler's mapped From field", async () => {
    for (const init of [
      { headers: { "content-type": "application/json" }, body: JSON.stringify({ phoneNumber: "+91-9123456780" }) },
      { headers: { "content-type": "application/x-www-form-urlencoded" }, body: "from=09123456780" },
      { headers: { "content-type": "application/json" }, body: JSON.stringify({ custnumber: "919123456780" }) },
    ]) {
      db.query.mockResolvedValueOnce([lead()]);
      const response = await POST(new Request("http://localhost/x", { method: "POST", ...init }), params());
      expect(await response.json()).toMatchObject({ found: true, agentPhone: "9876543210" });
    }
    expect(db.query).toHaveBeenCalledTimes(3);
    for (const call of db.query.mock.calls) expect(call[1]).toEqual(["tenant-1", "919123456780"]);
  });

  it("answers plain text with only the 10-digit number when format=text (empty when not found)", async () => {
    const found = await get("caller=9123456780&format=text");
    expect(found.headers.get("content-type")).toContain("text/plain");
    expect(await found.text()).toBe("9876543210");
    db.query.mockResolvedValueOnce([]);
    expect(await (await get("caller=9123456780&format=text")).text()).toBe("");
  });

  it("answers 400 without a readable caller number, and for a body that is not JSON or a form", async () => {
    for (const qs of ["", "caller=", "caller=abc", "landing=8045000000"]) {
      const response = await get(qs);
      expect(response.status).toBe(400);
    }
    const bad = await POST(new Request("http://localhost/x", { method: "POST", body: "{nope" }), params());
    expect(bad.status).toBe(400);
    expect(db.query).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong token", setting, "d".repeat(64)],
    ["unknown setting", null, TOKEN],
    ["inactive connector", { ...setting, isActive: false }, TOKEN],
    ["Plivo workspace", { ...setting, config: { provider: "plivo" } }, TOKEN],
    ["setting without a token", { ...setting, webhookToken: null }, TOKEN],
  ])("answers the uniform 404 for %s, without reading leads", async (_label, row, token) => {
    db.queryOneAsSystem.mockResolvedValueOnce(row);
    const response = await get("caller=9123456780", token as string);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "Not found" });
    expect(db.query).not.toHaveBeenCalled();
  });

  it("answers 404 when the phone module is off and 429 over the rate limit", async () => {
    modules.isModuleEnabledForTenant.mockResolvedValueOnce(false);
    expect((await get("caller=9123456780")).status).toBe(404);
    rate.checkRateLimit.mockResolvedValueOnce({ allowed: false });
    expect((await get("caller=9123456780")).status).toBe(429);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("refuses a body over 16 KB", async () => {
    const response = await POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ caller: "9123456780", pad: "x".repeat(17 * 1024) }) }), params());
    expect(response.status).toBe(413);
  });
});

describe("inbound routing lookup with a sealed token (G5 review fix 7)", () => {
  it("opens the sealed token and still refuses a wrong one", async () => {
    const { sealSecret } = await import("@/lib/server/secret-encryption");
    db.queryOneAsSystem.mockResolvedValue({ ...setting, webhookToken: sealSecret(TOKEN, { purpose: "telephony.call_update_token", tenantId: "tenant-1" }) });
    expect((await get("caller=9123456780")).status).toBe(200);
    expect((await get("caller=9123456780", "d".repeat(64))).status).toBe(404);
  });
});
