import { describe, expect, it } from "vitest";
import {
  encryptSecretAtRest,
  isEncryptedSecret,
  isSealedSecretJson,
  openSecretJson,
  readStoredSecret,
  sealSecret,
  sealSecretJson,
  secretJsonKeys,
  type SecretContext,
} from "@/lib/server/secret-encryption";

const C: SecretContext = { purpose: "comm_provider.secret_config", tenantId: "tenant-1" };

// Writers always store ciphertext; readers also accept the plain text written before encryption,
// so a deploy never breaks a secret that has not been backfilled yet.
describe("single secrets", () => {
  it("recognises ciphertext and nothing else", () => {
    expect(isEncryptedSecret(encryptSecretAtRest("x", C))).toBe(true);
    expect(isEncryptedSecret("4f1c0a9b")).toBe(false);
    expect(isEncryptedSecret("v1:only-two")).toBe(false);
    expect(isEncryptedSecret(null)).toBe(false);
  });

  it("seals a typed value that only looks like ciphertext, and reads it back", () => {
    const lookalike = "v1:aaaa:bbbb:cccc";
    const sealed = sealSecret(lookalike, C);
    expect(sealed).not.toBe(lookalike);
    expect(readStoredSecret(sealed, C)).toBe(lookalike);
  });

  it("sealSecret always encrypts, even a value that is already ciphertext (G5 review item 1)", () => {
    const sealed = sealSecret("api-secret", C);
    expect(isEncryptedSecret(sealed)).toBe(true);
    const again = sealSecret(sealed, C);
    expect(again).not.toBe(sealed);
    expect(readStoredSecret(again, C)).toBe(sealed);
  });

  it("readStoredSecret reads ciphertext and legacy plain text", () => {
    expect(readStoredSecret(sealSecret("api-secret", C), C)).toBe("api-secret");
    expect(readStoredSecret("legacy-plain", C)).toBe("legacy-plain");
    expect(readStoredSecret(null, C)).toBeNull();
    expect(readStoredSecret("", C)).toBeNull();
  });
});

describe("JSON secret bags", () => {
  it("seals into one envelope that hides the key names", () => {
    const sealed = sealSecretJson({ username: "u", password: "p" }, C);
    expect(Object.keys(sealed)).toEqual(["__enc"]);
    expect(JSON.stringify(sealed)).not.toContain("password");
    expect(isSealedSecretJson(sealed)).toBe(true);
    expect(openSecretJson(sealed, C)).toEqual({ username: "u", password: "p" });
  });

  it("keeps {} as {} (the upsert's 'keep what is stored' signal)", () => {
    expect(sealSecretJson({}, C)).toEqual({});
    expect(sealSecretJson({ apiKey: undefined }, C)).toEqual({});
    expect(sealSecretJson(null, C)).toEqual({});
    expect(sealSecretJson(["x"], C)).toEqual({});
  });

  it("seals a submitted envelope as literal JSON, never passing it through", () => {
    const sealed = sealSecretJson({ apiKey: "k" }, C);
    const again = sealSecretJson(sealed, C);
    expect(again).not.toBe(sealed);
    expect(openSecretJson(again, C)).toEqual(sealed);
  });

  it("opens legacy plain JSON as it is", () => {
    expect(openSecretJson({ headers: { Authorization: "Bearer t" } }, C)).toEqual({ headers: { Authorization: "Bearer t" } });
    expect(openSecretJson(null, C)).toEqual({});
  });

  it("lists key names for masking, even when sealed", () => {
    expect(secretJsonKeys(sealSecretJson({ username: "u", password: "p" }, C), C)).toEqual(["username", "password"]);
    expect(secretJsonKeys({ token: "t" }, C)).toEqual(["token"]);
    expect(secretJsonKeys({ __enc: "v1:bad:bad:bad" }, C)).toEqual([]);
    // A malformed envelope is unreadable, never legacy plain JSON (review M1).
    expect(secretJsonKeys({ __enc: "v2:K1:x" }, C)).toEqual([]);
  });
});
