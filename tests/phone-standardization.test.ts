import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatPhone, phoneForStorage, phoneKey, phoneVariants, formatPhonePayload, PhoneValidationError, PHONE_COUNTRIES } from "@/lib/phone";
const db = vi.hoisted(() => ({ queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
import { tenantPhoneForStorage } from "@/lib/server/phone";
import { forgetWorkspaceSetup } from "@/lib/server/workspace-setup-cache";

describe("international phone standardization", () => {
  it.each(["9876543210", "09876543210", "+919876543210", "+91-9876543210", "+91 - 98765 43210", "0091 98765 43210", "919876543210", "'+91-9876543210"])("stores %s as E.164", input => {
    expect(phoneForStorage(input)).toBe("+919876543210");
    expect(phoneKey(input)).toBe("+919876543210");
  });
  it("uses regional rules, including significant Italian zeros and UK trunk prefixes", () => {
    expect(phoneForStorage("020 7946 0958", "GB")).toBe("+442079460958");
    expect(phoneForStorage("06 6982", "IT")).toBe("+39066982");
    expect(phoneForStorage("2025550123", "US")).toBe("+12025550123");
    expect(formatPhone("+44-2079460958", "NATIONAL_DIAL")).toBe("02079460958");
  });
  it.each(["12", "+999-9876543210", "+91-0123456789", "call 9876543210", "+919876543210 ext 22", 9876543210, "+91-9876543210;DROP TABLE"])("rejects invalid or non-text input %s", input => {
    expect(() => phoneForStorage(input)).toThrow(PhoneValidationError);
  });
  it("allows optional blank numbers and never equates countries by their last ten digits", () => {
    expect(phoneForStorage(" ")).toBeNull();
    expect(phoneKey("+1-2025550123")).not.toBe(phoneKey("+91-2025550123"));
    expect(PHONE_COUNTRIES.find(item => item.code === "CA")?.dialCode).toBe("+1");
    expect(PHONE_COUNTRIES.find(item => item.code === "US")?.dialCode).toBe("+1");
  });
  it("supplies independent variants for connector fields", () => {
    expect(phoneVariants("+91-9876543210")).toEqual({ phone: "+91-9876543210", phoneE164: "+919876543210", phoneDigits: "919876543210", phoneNational: "9876543210", phoneCountryCode: "+91", phoneCountryCodeDigits: "91", phoneNationalDial: "09876543210" });
  });
  it("formats phone fields in nested webhook records, without changing notes or IDs", () => {
    expect(formatPhonePayload({ id: "9876543210", lead: { phone: "+91-9876543210", notes: "+91-9876543210" } }, "DIGITS"))
      .toEqual({ id: "9876543210", lead: { phone: "919876543210", notes: "+91-9876543210" } });
  });
  beforeEach(() => db.queryOne.mockReset());
  it("uses each tenant's current default for local numbers, each on its own", async () => {
    db.queryOne.mockResolvedValueOnce({ country: "US" }).mockResolvedValueOnce({ country: "IN" }).mockResolvedValueOnce({ country: "GB" });
    expect(await tenantPhoneForStorage("tenant-US", "2025550123")).toBe("+12025550123");
    expect(await tenantPhoneForStorage("tenant-IN", "9876543210")).toBe("+919876543210");
    expect(await tenantPhoneForStorage("tenant-US", "2025550124")).toBe("+12025550124"); // kept for a moment (workspace-setup-cache.ts)
    forgetWorkspaceSetup("tenant-US"); // what a save does
    expect(await tenantPhoneForStorage("tenant-US", "02079460958")).toBe("+442079460958");
  });
  it("does not query the default for explicit international numbers", async () => {
    expect(await tenantPhoneForStorage("tenant-US", "+91-9876543210")).toBe("+919876543210");
    expect(db.queryOne).not.toHaveBeenCalled();
  });
});
