import { afterEach, beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ txt: vi.fn(), cname: vi.fn(), cancel: vi.fn() }));
vi.mock("node:dns/promises", () => ({ Resolver: class { resolveTxt = m.txt; resolveCname = m.cname; cancel = m.cancel; } }));
import { checkBrandingDns } from "@/lib/server/tenant-branding-dns";
beforeEach(() => { vi.stubEnv("APP_URL", "https://app.unnatify.com"); m.txt.mockResolvedValue([["unnatify-verification=", "proof"]]); m.cname.mockResolvedValue(["APP.UNNATIFY.COM."]); });
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });
it("requires both the exact ownership proof and the canonical CNAME", async () => { const row = { domainHostname: "crm.company.com", domainToken: "proof" }; expect(await checkBrandingDns(row)).toBe(true); m.txt.mockResolvedValue([["unnatify-verification=wrong"]]); expect(await checkBrandingDns(row)).toBe(false); m.txt.mockResolvedValue([["unnatify-verification=proof"]]); m.cname.mockResolvedValue(["attacker.com"]); expect(await checkBrandingDns(row)).toBe(false); });
it("denies DNS failures and cancels unfinished resolver work", async () => { m.txt.mockRejectedValue(new Error("DNS_TIMEOUT")); expect(await checkBrandingDns({ domainHostname: "crm.company.com", domainToken: "proof" })).toBe(false); expect(m.cancel).toHaveBeenCalled(); });
it("never caches an old owner's proof for a newly assigned domain", async () => { expect(await checkBrandingDns({ domainHostname: "cache.company.com", domainToken: "proof" })).toBe(true); m.txt.mockResolvedValue([["unnatify-verification=proof"]]); expect(await checkBrandingDns({ domainHostname: "cache.company.com", domainToken: "new-proof" }, true)).toBe(false); });
