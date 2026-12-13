import { describe, expect, it } from "vitest";
import { apiKeyInputErrorMessage, parseApiKeySettings } from "@/lib/server/api-key-input";

const now = Date.parse("2026-12-12T10:00:00.000Z");
const create = (body: unknown) => parseApiKeySettings(body, "create", now);
const update = (body: unknown) => parseApiKeySettings(body, "update", now);

describe("parseApiKeySettings (B15)", () => {
  it("fills create defaults and trims the name", () => {
    expect(create({ name: "  Zapier  " })).toEqual({ name: "Zapier", permissions: {}, ipAllowlist: null, rateLimitPerMinute: 60, expiresAt: null });
  });

  it("keeps only supplied fields on update", () => {
    expect(update({ rateLimitPerMinute: 120.4 })).toEqual({ rateLimitPerMinute: 120 });
    expect(update({})).toEqual({});
  });

  it("requires a name on create and a non-blank one on update", () => {
    expect(() => create({})).toThrow("API_KEY_NAME_REQUIRED");
    expect(() => update({ name: "   " })).toThrow("API_KEY_NAME_REQUIRED");
  });

  it.each([
    ["name", { name: { first: "x" } }],
    ["name", { name: "x".repeat(201) }],
    ["permissions", { name: "k", permissions: "full" }],
    ["permissions", { name: "k", permissions: ["leads"] }],
    ["permissions", { name: "k", permissions: { leads: { read: "yes" } } }],
    ["permissions", { name: "k", permissions: { "bad name": "full" } }],
    ["ipAllowlist", { name: "k", ipAllowlist: "203.0.113.5" }],
    ["ipAllowlist", { name: "k", ipAllowlist: ["10.0.0.0/8"] }],
    ["ipAllowlist", { name: "k", ipAllowlist: ["example.com"] }],
    ["ipAllowlist", { name: "k", ipAllowlist: [42] }],
    ["rateLimitPerMinute", { name: "k", rateLimitPerMinute: "60" }],
    ["rateLimitPerMinute", { name: "k", rateLimitPerMinute: 0 }],
    ["rateLimitPerMinute", { name: "k", rateLimitPerMinute: 1e12 }],
    ["rateLimitPerMinute", { name: "k", rateLimitPerMinute: Number.NaN }],
    ["expiresAt", { name: "k", expiresAt: "not-a-date" }],
    ["expiresAt", { name: "k", expiresAt: "2026-12-12T09:59:00.000Z" }],
    ["expiresAt", { name: "k", expiresAt: 1765533600000 }],
  ])("rejects an invalid %s", (field, body) => {
    expect(() => create(body)).toThrow(`API_KEY_INPUT_INVALID:${field}`);
  });

  it("accepts valid scopes, IPv4/IPv6 (trimmed, de-duplicated) and a future expiry", () => {
    const settings = create({
      name: "k",
      permissions: { leads: "full", opportunities: { read: true, create: false } },
      ipAllowlist: [" 203.0.113.7 ", "2001:db8::1", "203.0.113.7"],
      expiresAt: "2026-12-13T00:00:00Z",
    });
    expect(settings.permissions).toEqual({ leads: "full", opportunities: { read: true, create: false } });
    expect(settings.ipAllowlist).toEqual(["203.0.113.7", "2001:db8::1"]);
    expect(settings.expiresAt).toBe("2026-12-13T00:00:00.000Z");
  });

  it("treats an empty or null IP list as any IP and null expiry as none", () => {
    expect(update({ ipAllowlist: [] })).toEqual({ ipAllowlist: null });
    expect(update({ ipAllowlist: null, expiresAt: null })).toEqual({ ipAllowlist: null, expiresAt: null });
  });

  it("ignores a non-object body except for the create name requirement", () => {
    expect(update("text")).toEqual({});
    expect(() => create(null)).toThrow("API_KEY_NAME_REQUIRED");
  });

  it("maps field errors to user-facing text and ignores other errors", () => {
    expect(apiKeyInputErrorMessage(new Error("API_KEY_INPUT_INVALID:ipAllowlist"))).toMatch(/single IPv4 or IPv6/);
    expect(apiKeyInputErrorMessage(new Error("API_KEY_NOT_FOUND"))).toBeNull();
    expect(apiKeyInputErrorMessage("API_KEY_INPUT_INVALID:name")).toBeNull();
  });
});
