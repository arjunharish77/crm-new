import { describe, expect, it } from "vitest";
import { lenientPhoneCheck, PHONE_ERROR } from "@/lib/phone-formats";
import { strictPhoneCheck } from "@/lib/server/phone";

// The two phone checks the shared form validator takes (browser lenient, server strict).
describe("phone answer checks", () => {
  it("the browser check passes a plausible answer as typed", () => {
    expect(lenientPhoneCheck("+91 98765 43210", "IN")).toEqual({ value: "+91 98765 43210" });
    expect(lenientPhoneCheck("12", "IN")).toEqual({ error: PHONE_ERROR });
  });
  it("the server check returns E.164 or the phone message", () => {
    expect(strictPhoneCheck("098765 43210", "IN")).toEqual({ value: "+919876543210" });
    expect(strictPhoneCheck("123456789012345", "IN")).toEqual({ error: PHONE_ERROR });
  });
});
