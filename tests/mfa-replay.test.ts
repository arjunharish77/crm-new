import { describe, expect, it } from "vitest";
import { matchTotpStep } from "@/lib/server/totp";

// A TOTP code is accepted once (its time step is claimed atomically), and a backup code is
// marked used only if it was still unused at that moment.
describe("matchTotpStep (RFC 6238 secret \"12345678901234567890\")", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // base32 of the RFC test key
  it("returns the time step the code belongs to", () => {
    expect(matchTotpStep(secret, "287082", 1, 59_000)).toBe(1); // T=59s -> step 1 -> 287082
  });
  it("still returns the code's own step one step later (drift window)", () => {
    expect(matchTotpStep(secret, "287082", 1, 89_000)).toBe(1);
  });
  it("returns null for a wrong or malformed code", () => {
    expect(matchTotpStep(secret, "000000", 1, 59_000)).toBeNull();
    expect(matchTotpStep(secret, "28708", 1, 59_000)).toBeNull();
  });
});
