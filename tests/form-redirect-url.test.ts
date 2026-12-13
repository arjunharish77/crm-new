import { describe, expect, it } from "vitest";
import { normalizeFormRedirectUrl, safeFormRedirectUrl } from "@/lib/forms/redirect-url";

describe("form redirect address", () => {
  it.each([
    "javascript:alert(document.cookie)",
    "  JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "http://example.com/thanks",
    "//evil.example/x",
    "/dashboard/users",
    "https://user:pass@example.com/",
    "https://",
  ])("refuses %j", (value) => {
    expect(() => normalizeFormRedirectUrl(value)).toThrow("FORM_REDIRECT_URL_INVALID");
    expect(safeFormRedirectUrl(value)).toBeNull();
  });

  it("refuses a non-string", () => {
    expect(() => normalizeFormRedirectUrl(42)).toThrow("FORM_REDIRECT_URL_INVALID");
  });

  it("treats empty as no redirect", () => {
    for (const value of [undefined, null, "", "   "]) expect(normalizeFormRedirectUrl(value)).toBeNull();
  });

  it("accepts and normalises an https address", () => {
    expect(normalizeFormRedirectUrl("  https://Apply.Example.edu/thanks?x=1 ")).toBe("https://apply.example.edu/thanks?x=1");
    expect(safeFormRedirectUrl("https://apply.example.edu/thanks")).toBe("https://apply.example.edu/thanks");
  });
});
