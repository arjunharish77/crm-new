import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ saved: vi.fn(), byKey: vi.fn(), form: vi.fn(), dns: vi.fn(), jwt: vi.fn(), user: vi.fn() }));
vi.mock("@/lib/server/tenant-branding-read", () => ({ findBrandingByHostname: mocks.saved, findPublicBrandingByKey: mocks.byKey, findPublicFormTenant: mocks.form }));
vi.mock("@/lib/server/tenant-branding-dns", () => ({ checkBrandingDns: mocks.dns }));
vi.mock("@/lib/server/auth", () => ({ verifyAuthToken: mocks.jwt }));
vi.mock("@/lib/db/query", () => ({ queryOneAsSystem: mocks.user }));
// Whether an address is a portal's has its own checks (scripts/portals-smoke.ts).
vi.mock("@/lib/server/portals/hosts", () => ({ portalForHostname: vi.fn(async () => null) }));
import { guardTenantHostname, publicBrandingForRequest } from "@/lib/server/tenant-domain-host";
import { proxy } from "@/proxy";
const binding = { tenantId: "tenant-a", publicKey: "public-a", domainHostname: "crm.unext.com", domainToken: "proof", domainState: "ACTIVE" };
const req = (path: string, cookie = "") => new NextRequest(`https://crm.unext.com${path}`, { headers: cookie ? { cookie: `token=${cookie}` } : {} });
beforeEach(() => {
  vi.stubEnv("APP_URL", "https://app.unnatify.com"); vi.stubEnv("TENANT_CUSTOM_DOMAINS_ENABLED", "true");
  mocks.saved.mockResolvedValue(binding); mocks.dns.mockResolvedValue(true); mocks.jwt.mockResolvedValue({ sub: "user-a", tenantId: "misleading-claim" }); mocks.user.mockResolvedValue({ tenantId: "tenant-a" }); mocks.form.mockResolvedValue({ tenantId: "tenant-a" });
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

describe("custom hostname boundaries", () => {
  it("keeps canonical traffic independent of custom-domain lookups", async () => { expect(await guardTenantHostname(new NextRequest("https://app.unnatify.com/api/leads"))).toBeNull(); expect(mocks.saved).not.toHaveBeenCalled(); });
  it("fails closed for unknown or unverified hosts", async () => { mocks.saved.mockResolvedValue(null); expect((await guardTenantHostname(req("/login")))?.status).toBe(421); mocks.saved.mockResolvedValue(binding); mocks.dns.mockResolvedValue(false); expect((await guardTenantHostname(req("/login")))?.status).toBe(421); });
  it("uses saved membership rather than a JWT tenant claim", async () => { expect(await guardTenantHostname(req("/api/leads", "valid"))).toBeNull(); mocks.user.mockResolvedValue({ tenantId: "tenant-b" }); expect((await guardTenantHostname(req("/api/leads", "valid")))?.status).toBe(403); });
  it.each([["matching", "foreign"], ["foreign", "matching"], ["invalid", "foreign"]])("checks both a bearer %s and cookie %s so credential precedence cannot hide another tenant", async (bearer, cookie) => {
    mocks.jwt.mockImplementation(async token => token === "invalid" ? null : { sub: token });
    mocks.user.mockImplementation(async (_sql, values) => ({ tenantId: values[0] === "matching" ? "tenant-a" : "tenant-b" }));
    const request = new NextRequest("https://crm.unext.com/api/leads", { headers: { authorization: `Bearer ${bearer}`, cookie: `token=${cookie}` } });
    expect((await guardTenantHostname(request))?.status).toBe(403);
  });
  it("redirects the wrong workspace's page session to an explanatory sign-in", async () => { mocks.user.mockResolvedValue({ tenantId: "tenant-b" }); expect((await guardTenantHostname(req("/dashboard", "valid")))?.headers.get("location")).toContain("workspaceMismatch=1"); });
  it("leaves missing/invalid session handling to the existing auth guards", async () => { expect(await guardTenantHostname(req("/api/leads"))).toBeNull(); mocks.jwt.mockResolvedValue(null); expect(await guardTenantHostname(req("/api/leads", "expired"))).toBeNull(); });
  it("prevents foreign public forms and logo identifiers", async () => { mocks.form.mockResolvedValue({ tenantId: "tenant-b" }); expect((await guardTenantHostname(req("/api/public/forms/form-b/submit")))?.status).toBe(404); expect((await guardTenantHostname(req("/api/public/branding/public-b/assets/file-b")))?.status).toBe(404); expect(await guardTenantHostname(req("/api/public/branding/public-a/assets/file-a"))).toBeNull(); });
  it("lets the form page shell show its unavailable state while rejecting foreign form data", async () => { mocks.form.mockResolvedValue({ tenantId: "tenant-b" }); expect(await guardTenantHostname(req("/f/form-b"))).toBeNull(); expect((await guardTenantHostname(req("/api/public/forms/form-b")))?.status).toBe(404); });
  it.each(["/api/v1/leads", "/api/scim/v2/Users", "/api/internal/tenant-domains/allow", "/api/integrations/telephony/plivo/tenant-a/answer", "/api/public/files/file-b", "/platform-admin/tenants"])("retains the canonical origin for %s", async path => expect((await guardTenantHostname(req(path)))?.status).toBe(404));
  it("ignores a conflicting workspace hint on a custom domain", async () => { expect(await publicBrandingForRequest(req("/api/public/branding?workspace=public-b"))).toEqual(binding); expect(mocks.byKey).not.toHaveBeenCalled(); });
  it("blocks a foreign tenant through the actual proxy and preserves CSRF on the matching tenant", async () => { mocks.user.mockResolvedValue({ tenantId: "tenant-b" }); expect((await proxy(req("/api/leads", "valid"))).status).toBe(403); mocks.user.mockResolvedValue({ tenantId: "tenant-a" }); expect((await proxy(new NextRequest("https://crm.unext.com/api/leads", { method: "POST", headers: { "sec-fetch-site": "cross-site", cookie: "token=valid" } }))).status).toBe(403); });
  it("turns the host feature off without opening its database path", async () => { vi.stubEnv("TENANT_CUSTOM_DOMAINS_ENABLED", "false"); expect((await proxy(new NextRequest("https://app.unnatify.com/api/health"))).status).toBe(200); expect(mocks.saved).not.toHaveBeenCalled(); });
  it("denies previously issued custom domains when the feature is disabled", async () => { vi.stubEnv("TENANT_CUSTOM_DOMAINS_ENABLED", "false"); expect((await proxy(req("/api/leads", "valid"))).status).toBe(421); expect(mocks.saved).not.toHaveBeenCalled(); });
});
