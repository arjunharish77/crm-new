import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
vi.mock("@/lib/server/auth", async (original) => ({ ...(await original<any>()), ...auth }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/phone", async (original) => ({ ...(await original<any>()), getPhoneInputCountry: vi.fn(async () => "IN") }));
import { PATCH } from "@/app/api/auth/me/route";

// My account phone writes E.164 and its parts together.
describe("My account phone", () => {
  beforeEach(() => {
    db.queryOne.mockReset().mockImplementation(async (sql: string) => sql.includes('update "User"') ? { id: "u-1", name: "Asha", phone: "+919876543210" } : { name: "Asha", phone: null, phoneCountryCode: null, phoneNational: null });
    auth.requireCurrentUser.mockReset().mockResolvedValue({ id: "u-1", tenantId: "t-1", name: "Asha" });
  });
  const patch = (body: unknown) => PATCH(new Request("http://localhost/api/auth/me", { method: "PATCH", body: JSON.stringify(body) }));

  it("stores +91 9876543210 as E.164 with parts", async () => {
    const response = await patch({ name: "Asha", phone: "98765 43210" });
    expect(response.status).toBe(200);
    const update = db.queryOne.mock.calls.find(([sql]) => String(sql).includes('update "User"'))!;
    expect(String(update[0])).toContain('"phoneCountryCode" = $3, "phoneNational" = $4');
    expect(update[1]).toEqual(["Asha", "+919876543210", "91", "9876543210", "u-1"]);
    expect(await response.json()).not.toHaveProperty("phoneCountryCode");
  });

  it("clears all three columns when the phone is emptied", async () => {
    await patch({ name: "Asha", phone: "" });
    const update = db.queryOne.mock.calls.find(([sql]) => String(sql).includes('update "User"'))!;
    expect(update[1]).toEqual(["Asha", null, null, null, "u-1"]);
  });

  it("keeps the stored parts when only the name changes", async () => {
    db.queryOne.mockReset().mockImplementation(async (sql: string) => sql.includes('update "User"') ? { id: "u-1", name: "Asha K", phone: "+919876543210" } : { name: "Asha", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" });
    await patch({ name: "Asha K" });
    const update = db.queryOne.mock.calls.find(([sql]) => String(sql).includes('update "User"'))!;
    expect(update[1]).toEqual(["Asha K", "+919876543210", "91", "9876543210", "u-1"]);
  });
});
