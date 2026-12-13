import { describe, expect, it } from "vitest";
import { loadPhoneParser, phoneEmitValue, phoneFieldState } from "@/lib/phone-client";

// PhoneInput has no DOM test environment here; its value rule lives in phoneEmitValue.
describe("phone input emitted value", () => {
  it("emits dial-digits until the parser has loaded", () => {
    expect(phoneEmitValue(null, "+91", "9876543210", "IN")).toBe("+91-9876543210");
  });
  it("emits E.164 once the parser has loaded", async () => {
    const lib = await loadPhoneParser();
    expect(phoneEmitValue(lib, "+91", "9876543210", "IN")).toBe("+919876543210");
    expect(phoneEmitValue(lib, "+44", "20 7946 0958", "GB")).toBe("+442079460958");
  });
  it("never refuses: unparseable text is passed through for the server to judge", async () => {
    const lib = await loadPhoneParser();
    expect(phoneEmitValue(lib, "+91", "abc", "IN")).toBe("+91-abc");
    expect(phoneEmitValue(lib, "+91", "12", "IN")).toMatch(/^\+91-?12$/);
    expect(phoneEmitValue(lib, "+91", "", "IN")).toBe("");
  });
});

describe("existing values before the parser loads", () => {
  it("shows a stored E.164 number immediately from the static table", () => {
    expect(phoneFieldState(null, "+919876543210", "IN")).toEqual({ country: "IN", internationalCode: null, number: "9876543210", normalized: null });
    expect(phoneFieldState(null, "+442079460958", "IN")).toMatchObject({ country: "GB", number: "2079460958" });
    expect(phoneFieldState(null, "+91-98765", "IN").number).toBe("98765");
  });
  it("normalises once the parser is there", async () => {
    const lib = await loadPhoneParser();
    expect(phoneFieldState(lib, "+91-9876543210", "IN")).toMatchObject({ number: "9876543210", normalized: "+919876543210" });
  });
  it("sends text with its own + or 00 as typed, with or without the parser", async () => {
    const lib = await loadPhoneParser();
    for (const l of [null, lib]) {
      expect(phoneEmitValue(l, "+91", "+44 20 7946 0958", "IN")).toBe("+44 20 7946 0958");
      expect(phoneEmitValue(l, "+91", "0044 20", "IN")).toBe("0044 20");
    }
  });
});
