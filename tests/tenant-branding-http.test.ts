import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ user: vi.fn(), read: vi.fn(), save: vi.fn(), add: vi.fn(), remove: vi.fn(), verify: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requireTenantAdmin: m.user }));
vi.mock("@/lib/server/tenant-branding-write", () => ({ readWorkspaceBranding: m.read, saveWorkspaceBranding: m.save, setWorkspaceDomain: m.add, removeWorkspaceDomain: m.remove, verifyWorkspaceDomain: m.verify }));
import { GET, PATCH } from "@/app/api/settings/branding/route";
import { POST, DELETE } from "@/app/api/settings/branding/domain/route";
import { POST as VERIFY } from "@/app/api/settings/branding/domain/verify/route";
import { cappedBrandingBody } from "@/lib/server/tenant-branding-http";
beforeEach(() => { m.user.mockResolvedValue({ id: "admin-a", tenantId: "tenant-a" }); m.save.mockResolvedValue({ revision: 1 }); m.read.mockResolvedValue({ domain: null }); m.remove.mockResolvedValue({ domain: null }); m.verify.mockResolvedValue({ domain: null }); });
afterEach(() => vi.resetAllMocks());
const request = (body: BodyInit, headers = {}, method = "PATCH") => new Request("https://app.unnatify.com/api/settings/branding", { method, body, headers });
function form() { const body = new FormData(); body.set("displayName", "UNext"); body.set("revision", "0"); body.set("removeLogo", "false"); body.set("removeMark", "false"); return body; }
describe("branding HTTP boundary", () => {
  it("requires administrator authentication before reading or parsing uploads", async () => { m.user.mockRejectedValue(new Error("FORBIDDEN")); expect((await GET(new Request("https://app.unnatify.com"))).status).toBe(403); expect((await PATCH(request(form()))).status).toBe(403); expect(m.save).not.toHaveBeenCalled(); });
  it("accepts the multipart editor and passes the authenticated actor, never a body tenant", async () => { const body = form(); body.set("logo", new File([new Uint8Array([137, 80, 78, 71])], "logo.png", { type: "image/png" })); const response = await PATCH(request(body)); expect(response.status).toBe(200); expect(m.save).toHaveBeenCalledWith({ id: "admin-a", tenantId: "tenant-a" }, expect.objectContaining({ displayName: "UNext", revision: 0, logo: expect.any(Buffer) })); expect(response.headers.get("cache-control")).toBe("private, no-store"); });
  it("rejects a tenant override, duplicate fields and malformed revisions", async () => { const body = form(); body.set("tenantId", "tenant-b"); expect((await PATCH(request(body))).status).toBe(400); body.delete("tenantId"); body.append("displayName", "Other"); expect((await PATCH(request(body))).status).toBe(400); const invalid = form(); invalid.set("revision", "1x"); expect((await PATCH(request(invalid))).status).toBe(400); expect(m.save).not.toHaveBeenCalled(); });
  it("rejects JSON uploads and oversized declared bodies", async () => { expect((await PATCH(request("{}", { "Content-Type": "application/json" }))).status).toBe(400); expect((await PATCH(request("x", { "Content-Type": "multipart/form-data; boundary=test", "Content-Length": "99999999" }))).status).toBe(413); });
  it("caps streamed bytes even without Content-Length", async () => { await expect(cappedBrandingBody(request("too much data"), 4)).rejects.toMatchObject({ status: 413 }); });
  it("keeps the domain operation bound to the authenticated tenant", async () => { const body = () => request(JSON.stringify({ hostname: "crm.unext.com", tenantId: "tenant-b" }), { "Content-Type": "application/json" }, "POST"); m.add.mockResolvedValue({ domain: { state: "PENDING" } }); expect((await POST(body())).status).toBe(200); expect(m.add).toHaveBeenCalledWith({ id: "admin-a", tenantId: "tenant-a" }, "crm.unext.com"); expect((await DELETE(body())).status).toBe(200); expect(m.remove).toHaveBeenCalledWith({ id: "admin-a", tenantId: "tenant-a" }, "crm.unext.com"); await VERIFY(body()); expect(m.verify).toHaveBeenCalledWith({ id: "admin-a", tenantId: "tenant-a" }); });
});
