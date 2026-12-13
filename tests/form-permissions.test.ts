import { describe, expect, it } from "vitest";
import { canManageForms } from "@/lib/forms/form-permissions";

describe("canManageForms (admins only)", () => {
  it("is true for a workspace admin and a platform admin", () => {
    expect(canManageForms({ isTenantAdmin: true })).toBe(true);
    expect(canManageForms({ isPlatformAdmin: true })).toBe(true);
  });

  it("is false for everyone else, partners included", () => {
    expect(canManageForms(null)).toBe(false);
    expect(canManageForms(undefined)).toBe(false);
    expect(canManageForms({})).toBe(false);
    expect(canManageForms({ isTenantAdmin: false })).toBe(false);
    expect(canManageForms({ isTenantAdmin: true, isPartner: true })).toBe(false);
  });
});
