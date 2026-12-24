import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { displayPhone, telHref, whatsAppHref } from "@/lib/phone-client";
import { getDisplaySettingsSnapshot, saveDisplaySettings } from "@/lib/date-format";
import { PhoneText } from "@/components/common/phone-text";

// The repo has no DOM test environment: PhoneText is rendered to static markup (server snapshot
// = default format), and the store is exercised with a minimal window stub.
describe("phone display (A9-15)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["+919876543210", "DASHED", "+91-9876543210"], ["+919876543210", "E164", "+919876543210"], ["+919876543210", "DIGITS", "919876543210"],
    ["+12025550123", "DASHED", "+1-2025550123"], ["+442079460958", "DASHED", "+44-2079460958"], ["+91-9876543210", "E164", "+919876543210"],
    ["12", "DASHED", "12"], ["", "DASHED", ""], [null, "DASHED", ""],
  ] as const)("%s as %s → %s", (value, format, expected) => expect(displayPhone(value, format)).toBe(expected));

  it("links use E.164", () => {
    expect(telHref("+919876543210")).toBe("tel:+919876543210");
    expect(telHref("+91-9876543210")).toBe("tel:+919876543210");
    expect(whatsAppHref("+919876543210")).toBe("https://wa.me/919876543210");
    expect(telHref("12")).toBeNull();
    expect(whatsAppHref("12")).toBeNull();
  });

  it("PhoneText renders the number left-to-right with tabular digits", () => {
    const html = renderToStaticMarkup(createElement(PhoneText, { value: "+919876543210", className: "x" }));
    // Spaced for reading; the gaps are margins, so copying gives +919876543210.
    expect(html).toContain('<span>+91</span><span class="ml-1">98765</span><span class="ml-1">43210</span>');
    expect(html.replace(/<[^>]+>/g, "")).toBe("+919876543210");
    expect(html).toContain('dir="ltr"');
    expect(html).toContain("tabular-nums");
  });

  it("the workspace setting is stored and read back", () => {
    const data = new Map<string, string>();
    const target = new EventTarget();
    vi.stubGlobal("window", Object.assign(target, {
      localStorage: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) },
    }));
    expect(getDisplaySettingsSnapshot().phoneDisplayFormat).toBe("DASHED");
    saveDisplaySettings({ phoneDisplayFormat: "E164" });
    expect(getDisplaySettingsSnapshot().phoneDisplayFormat).toBe("E164");
    saveDisplaySettings({ timezone: "Asia/Kolkata" });
    expect(getDisplaySettingsSnapshot().phoneDisplayFormat).toBe("E164");
  });

  it("the browser helpers import nothing from libphonenumber or the server", () => {
    for (const file of ["src/lib/phone-client.ts", "src/components/common/phone-text.tsx"]) {
      expect(readFileSync(file, "utf8")).not.toMatch(/^import (?!type\b).*(libphonenumber|@\/lib\/server\/|"@\/lib\/phone")/m);
    }
  });
});
