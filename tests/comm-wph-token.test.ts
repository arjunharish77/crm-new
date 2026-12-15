import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { explicitSecretKeyring } from "@/lib/server/secret-keyring";
import { decodePreferenceToken, mintPreferenceToken, PREFERENCE_TOKEN_PURPOSE, TOKEN_HARD_MAX_DAYS, TOKEN_TTL_DAYS } from "@/lib/server/comm-preference-token";
import { DERIVED_KEY_PURPOSES, isRegisteredSecretPurpose, SECRET_LOCATIONS } from "@/lib/server/secret-locations";
import { buildPreferenceLinks, isOneClickBody, ONE_CLICK_POST_VALUE, PreferenceLinkError } from "@/lib/communication-preferences/list-unsubscribe";
import { normalizeEmailAddress, recipientHash } from "@comm/contracts/recipient-hash";
import { normalizeRecipientForHash } from "@/lib/server/comm-suppression";

// P2 WP-H: signed, expiring, key-rotatable preference tokens (G5 keyring), RFC 8058 headers, and
// parity with P1's one normalization and hash.
const k1 = randomBytes(32), k2 = randomBytes(32);
const ringA = explicitSecretKeyring({ current: "k202612", keys: { k202612: k1 } });
const ringB = explicitSecretKeyring({ current: "k202701", keys: { k202612: k1, k202701: k2 } }); // rotated, old key kept
const ringC = explicitSecretKeyring({ current: "k202701", keys: { k202701: k2 } }); // old key removed
const now = new Date("2026-12-14T10:00:00Z");
const DAY = 86_400_000;
const input = { tenantId: "tenant-a-1234", recipientId: "6f1f7b9e-1111-4c2a-9d1e-1234567890ab", channel: "EMAIL" as const, purposeKey: "newsletter", now };

describe("preference token", () => {
  it("its key-derivation label is registered with G5 as a derived key, not as a stored-secret purpose", () => {
    expect(DERIVED_KEY_PURPOSES).toContain(PREFERENCE_TOKEN_PURPOSE);
    expect(isRegisteredSecretPurpose(PREFERENCE_TOKEN_PURPOSE)).toBe(false);
    expect(SECRET_LOCATIONS.some(entry => (entry.purpose as string) === PREFERENCE_TOKEN_PURPOSE)).toBe(false);
  });

  it("round-trips and carries no tenant id, recipient id, purpose or address in clear", () => {
    const token = mintPreferenceToken(input, ringA);
    expect(token).toMatch(/^pt1\.k202612\.[A-Za-z0-9_-]+$/);
    for (const secret of [input.tenantId, input.recipientId, "newsletter", "EMAIL", Buffer.from(input.tenantId).toString("base64url")]) expect(token).not.toContain(secret);
    const decoded = decodePreferenceToken(token, { now, keyring: ringA });
    expect(decoded).toMatchObject({ status: "valid", keyId: "k202612", payload: { tenantId: input.tenantId, recipientId: input.recipientId, channel: "EMAIL", purposeKey: "newsletter" } });
  });

  it("two tokens for the same input differ (random IV)", () => {
    expect(mintPreferenceToken(input, ringA)).not.toBe(mintPreferenceToken(input, ringA));
  });

  it("any tampering is refused: one changed character anywhere, a swapped key id, truncation, junk", () => {
    const token = mintPreferenceToken(input, ringA);
    const blob = token.split(".")[2];
    for (let i = 0; i < blob.length; i += 7) {
      const swapped = blob[i] === "A" ? "B" : "A";
      const tampered = `pt1.k202612.${blob.slice(0, i)}${swapped}${blob.slice(i + 1)}`;
      expect(decodePreferenceToken(tampered, { now, keyring: ringA }).status).toBe("invalid");
    }
    expect(decodePreferenceToken(token.replace("k202612", "k202701"), { now, keyring: ringB })).toEqual({ status: "invalid", reason: "AUTH" });
    expect(decodePreferenceToken(token.slice(0, -10), { now, keyring: ringA }).status).toBe("invalid");
    for (const junk of ["", "pt1..x", "pt2.k202612." + "a".repeat(80), null, 42, "pt1.k202612.<script>"]) expect(decodePreferenceToken(junk, { now, keyring: ringA }).status).toBe("invalid");
  });

  it("a token minted with another keyring's key (same id) is refused", () => {
    const forged = mintPreferenceToken(input, explicitSecretKeyring({ current: "k202612", keys: { k202612: randomBytes(32) } }));
    expect(decodePreferenceToken(forged, { now, keyring: ringA })).toEqual({ status: "invalid", reason: "AUTH" });
  });

  it("expiry: valid for a year, then opt-out-only ('expired') until the hard maximum, then invalid", () => {
    const token = mintPreferenceToken(input, ringA);
    expect(decodePreferenceToken(token, { now: new Date(now.getTime() + (TOKEN_TTL_DAYS - 1) * DAY), keyring: ringA }).status).toBe("valid");
    expect(decodePreferenceToken(token, { now: new Date(now.getTime() + (TOKEN_TTL_DAYS + 1) * DAY), keyring: ringA }).status).toBe("expired");
    expect(decodePreferenceToken(token, { now: new Date(now.getTime() + (TOKEN_HARD_MAX_DAYS + 1) * DAY), keyring: ringA })).toEqual({ status: "invalid", reason: "TOO_OLD" });
    // A token "from the future" (clock skew beyond 5 minutes) is refused.
    expect(decodePreferenceToken(token, { now: new Date(now.getTime() - 3_600_000), keyring: ringA }).status).toBe("invalid");
  });

  it("rotation: new tokens use the new current key; old tokens work while the old key stays; removing it invalidates them", () => {
    const old = mintPreferenceToken(input, ringA);
    const fresh = mintPreferenceToken(input, ringB);
    expect(fresh.split(".")[1]).toBe("k202701");
    expect(decodePreferenceToken(old, { now, keyring: ringB }).status).toBe("valid");
    expect(decodePreferenceToken(fresh, { now, keyring: ringB }).status).toBe("valid");
    expect(decodePreferenceToken(old, { now, keyring: ringC })).toEqual({ status: "invalid", reason: "KEY_UNKNOWN" });
    expect(decodePreferenceToken(fresh, { now, keyring: ringC }).status).toBe("valid");
  });

  it("refuses bad inputs at mint time", () => {
    expect(() => mintPreferenceToken({ ...input, purposeKey: "Not A Key" }, ringA)).toThrow("PREFERENCE_TOKEN_INPUT_INVALID");
    expect(() => mintPreferenceToken({ ...input, tenantId: "a b" }, ringA)).toThrow("PREFERENCE_TOKEN_INPUT_INVALID");
    expect(() => mintPreferenceToken({ ...input, channel: "PHONE" as never }, ringA)).toThrow("PREFERENCE_TOKEN_INPUT_INVALID");
  });
});

describe("RFC 8058 List-Unsubscribe headers (pure)", () => {
  const token = mintPreferenceToken(input, ringA);
  it("builds the HTTPS one-click header pair and the preference page URL", () => {
    const links = buildPreferenceLinks({ baseUrl: "https://crm.example.com/", token });
    expect(links.headers).toEqual({ "List-Unsubscribe": `<https://crm.example.com/api/public/comm/unsubscribe/${token}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    expect(links.preferencePageUrl).toBe(`https://crm.example.com/preferences/${token}`);
    expect(links.headers["List-Unsubscribe"]).not.toMatch(/@|tenant-a/);
  });
  it("refuses a non-HTTPS base (except the explicit local-development switch), credentials in the base, and a bad token", () => {
    expect(() => buildPreferenceLinks({ baseUrl: "http://crm.example.com", token })).toThrow(PreferenceLinkError);
    expect(buildPreferenceLinks({ baseUrl: "http://localhost:3000", token, allowInsecureBase: true }).oneClickUrl).toMatch(/^http:\/\/localhost:3000\//);
    expect(() => buildPreferenceLinks({ baseUrl: "https://user:pw@crm.example.com", token })).toThrow(PreferenceLinkError);
    expect(() => buildPreferenceLinks({ baseUrl: "https://crm.example.com", token: "x" })).toThrow("PREFERENCE_TOKEN_INVALID");
  });
  it("recognizes the one-click body", () => {
    expect(isOneClickBody(ONE_CLICK_POST_VALUE)).toBe(true);
    expect(isOneClickBody(" List-Unsubscribe=One-Click\r\n")).toBe(true);
    expect(isOneClickBody("List-Unsubscribe=no")).toBe(false);
  });
});

describe("normalization parity with P1 (one normalization and hash everywhere)", () => {
  const cases = ["Parent@Example.COM", " parent@example.com ", "Ravi Kumar <Ravi.K+fees@School.Edu.>", "a@b@example.com", "user@пример.рф", "USER@XN--E1AFMKFD.XN--P1AI"];
  it("the WP-H path hashes exactly as the P1 contracts function", () => {
    for (const raw of cases) {
      const ours = normalizeRecipientForHash(raw);
      const p1 = normalizeEmailAddress(raw);
      expect(ours?.normalized).toBe(p1?.normalized);
      expect(ours?.hash).toBe(recipientHash(p1!.normalized));
    }
  });
  it("refuses what P1 refuses", () => {
    for (const raw of ["", "not-an-address", "a@b", "two words@example.com", "<>@example.com"]) {
      expect(normalizeRecipientForHash(raw)).toBeNull();
      expect(normalizeEmailAddress(raw)).toBeNull();
    }
  });
});
