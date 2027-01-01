import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ query: vi.fn(), write: vi.fn(), dns: vi.fn(), https: vi.fn(), audit: vi.fn(), row: {} as Record<string, unknown> }));
vi.mock("@/lib/db/query", () => ({ queryOne: m.query, queryOneAsSystem: vi.fn() }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_context: unknown, work: (tx: unknown) => unknown) => work({ query: m.write }) }));
vi.mock("@/lib/server/user-management-context", () => ({ withUserManagementContext: (_id: string, actor: unknown, work: (context: unknown) => unknown) => work(actor) }));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: m.audit }));
vi.mock("@/lib/server/tenant-branding-dns", () => ({ checkBrandingDns: m.dns }));
vi.mock("@/lib/server/safe-fetch", () => ({ safeOutboundFetch: m.https }));
import { verifyWorkspaceDomain } from "@/lib/server/tenant-branding-write";
const actor = { id: "admin", tenantId: "tenant-a" };
beforeEach(() => {
  vi.stubEnv("APP_URL", "https://app.unnatify.com"); vi.stubEnv("TENANT_CUSTOM_DOMAINS_ENABLED", "true");
  m.row = { tenantId: "tenant-a", publicKey: "public-a", displayName: "UNext", logoFileId: null, markFileId: null, revision: 1, domainHostname: "crm.unext.com", domainToken: "a".repeat(64), domainState: "PENDING", domainCheckedAt: null, domainError: null };
  m.query.mockImplementation(async (sql: string) => sql.includes("select name,status") ? { name: "UNext", status: "ACTIVE" } : sql.includes("select r.permissions") ? { permissions: { modules: { admin: "full" } } } : { ...m.row });
  m.write.mockResolvedValue({ rowCount: 1 }); m.dns.mockResolvedValue(true); m.https.mockResolvedValue({ ok: true, truncated: false, text: JSON.stringify({ publicKey: "public-a", hostname: "crm.unext.com" }) });
});
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); });
const updates = () => m.write.mock.calls.filter(call => call[0].startsWith('update "TenantBranding"'));
describe("domain activation proof", () => {
  it("marks ACTIVE only after exact DNS and an HTTPS health response for the same saved identity", async () => { await verifyWorkspaceDomain(actor); expect(updates().map(call => call[1][0])).toEqual(["DNS_VERIFIED", "ACTIVE"]); expect(m.https).toHaveBeenCalledWith("https://crm.unext.com/api/public/branding/health", {}, { timeoutMs: 20_000, maxResponseBytes: 2048 }); });
  it("lets the CRM forget its list of known addresses before it opens the new one", async () => {
    const shared = globalThis as { __crmClientHostnames?: unknown };
    shared.__crmClientHostnames = { names: new Set(), until: Date.now() + 60_000, loading: null };
    let known: unknown = "not called";
    m.https.mockImplementation(async () => { known = shared.__crmClientHostnames; return { ok: true, truncated: false, text: "{}" }; });
    await verifyWorkspaceDomain(actor);
    expect(known).toBeUndefined();
  });
  it("never calls HTTPS or activates a failed DNS check", async () => { m.dns.mockResolvedValue(false); await verifyWorkspaceDomain(actor); expect(updates().map(call => call[1][0])).toEqual(["PENDING"]); expect(m.https).not.toHaveBeenCalled(); });
  it("keeps verified DNS pending when platform infrastructure is disabled", async () => { vi.stubEnv("TENANT_CUSTOM_DOMAINS_ENABLED", "false"); await verifyWorkspaceDomain(actor); expect(updates().at(-1)?.[1].slice(0, 2)).toEqual(["DNS_VERIFIED", "PLATFORM_SETUP_REQUIRED"]); expect(m.https).not.toHaveBeenCalled(); });
  it.each([
    { ok: false, truncated: false, text: "{}" },
    { ok: true, truncated: true, text: JSON.stringify({ publicKey: "public-a", hostname: "crm.unext.com" }) },
    { ok: true, truncated: false, text: JSON.stringify({ publicKey: "public-b", hostname: "crm.unext.com" }) },
    { ok: true, truncated: false, text: JSON.stringify({ publicKey: "public-a", hostname: "other.unext.com" }) },
  ])("does not activate an incomplete or foreign HTTPS response", async response => { m.https.mockResolvedValue(response); await verifyWorkspaceDomain(actor); expect(updates().at(-1)?.[1].slice(0, 2)).toEqual(["DNS_VERIFIED", "HTTPS_NOT_READY"]); });
  it("rejects a stale HTTPS result after the branding revision or domain was replaced", async () => { m.write.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 0 }); await expect(verifyWorkspaceDomain(actor)).rejects.toMatchObject({ status: 409 }); expect(updates().at(-1)?.[1].at(-1)).toBe(2); });
});
