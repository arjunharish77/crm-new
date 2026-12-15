import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { normalizeTenantSubdomain, requestHostname, dnsInstructions } from "@/lib/server/tenant-branding-rules";
import { sanitizeBrandImage } from "@/lib/server/tenant-branding-write";

beforeEach(() => vi.stubEnv("APP_URL", "https://app.unnatify.com"));
afterEach(() => vi.unstubAllEnvs());

describe("tenant domain input", () => {
  it.each(["crm.unext.com", "customdomain.unext.com", "app.department.example.co.in"])("accepts the tenant-owned subdomain %s", input => expect(normalizeTenantSubdomain(input)).toBe(input));
  it("normalises case and a trailing DNS dot", () => expect(normalizeTenantSubdomain(" CRM.Unext.com. ")).toBe("crm.unext.com"));
  it.each(["unext.com", "example.co.in", "co.in", "https://crm.unext.com", "crm.unext.com:443", "crm.unext.com/path", "*.unext.com", "127.0.0.1", "localhost", "crm.localhost", "-crm.unext.com", "crm..unext.com", "crm.unnatify.com", "customer.app.unnatify.com", "a.github.io", "crm.unext.com\nmalicious"])("rejects invalid, apex, shared-host and reserved input %s", input => expect(() => normalizeTenantSubdomain(input)).toThrow());
  it("does not trust a forwarded host hint", () => expect(requestHostname(new Request("https://app.unnatify.com/login", { headers: { "x-forwarded-host": "crm.unext.com" } }))).toBe("app.unnatify.com"));
  it("rejects a malformed Host header", () => expect(requestHostname(new Request("https://app.unnatify.com", { headers: { host: "attacker.com,crm.unext.com" } }))).toBe(""));
  it("shows exact CNAME and TXT records", () => expect(dnsInstructions("crm.unext.com", "abc")).toEqual([{ type: "CNAME", name: "crm.unext.com", value: "app.unnatify.com" }, { type: "TXT", name: "_unnatify-verification.crm.unext.com", value: "unnatify-verification=abc" }]));
  it("requires a public HTTPS platform address", () => { vi.stubEnv("APP_URL", "http://localhost:3000"); expect(() => dnsInstructions("crm.unext.com", "abc")).toThrow(); });
});

describe("published branding raster sanitisation", () => {
  it("decodes and re-encodes a large JPEG into a bounded, metadata-free PNG", async () => {
    const input = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: "red" } }).jpeg().withExif({ IFD0: { Artist: "Private creator" } }).toBuffer();
    const result = await sanitizeBrandImage(input, "logo");
    const meta = await sharp(result).metadata();
    expect(meta.format).toBe("png"); expect(meta.width).toBeLessThanOrEqual(1200); expect(meta.height).toBeLessThanOrEqual(400); expect(meta.exif).toBeUndefined();
  });
  it("keeps an icon inside 256 pixels without cropping", async () => {
    const image = await sharp({ create: { width: 600, height: 300, channels: 4, background: "transparent" } }).png().toBuffer();
    expect(await sharp(await sanitizeBrandImage(image, "mark")).metadata()).toMatchObject({ width: 256, height: 128, hasAlpha: true });
  });
  it.each([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>alert(1)</script></svg>'), Buffer.from("not an image"), Buffer.alloc(2 * 1024 * 1024 + 1)])("rejects active formats, disguised and oversized files", async bytes => { await expect(sanitizeBrandImage(bytes, "logo")).rejects.toThrow(); });
});
