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
} from "@/lib/server/secret-encryption";

// Writers always store ciphertext; readers also accept the plain text written before encryption,
// so a deploy never breaks a secret that has not been backfilled yet.
describe("single secrets", () => {
  it("recognises ciphertext and nothing else", () => {
    expect(isEncryptedSecret(encryptSecretAtRest("x"))).toBe(true);
    expect(isEncryptedSecret("4f1c0a9b")).toBe(false);
    expect(isEncryptedSecret("v1:only-two")).toBe(false);
    expect(isEncryptedSecret(null)).toBe(false);
  });

  it("seals a typed value that only looks like ciphertext, and reads it back", () => {
    const lookalike = "v1:aaaa:bbbb:cccc";
    const sealed = sealSecret(lookalike);
    expect(sealed).not.toBe(lookalike);
    expect(readStoredSecret(sealed)).toBe(lookalike);
  });

  it("sealSecret encrypts plain text and leaves ciphertext alone", () => {
    const sealed = sealSecret("api-secret");
    expect(isEncryptedSecret(sealed)).toBe(true);
    expect(sealSecret(sealed)).toBe(sealed);
  });

  it("readStoredSecret reads ciphertext and legacy plain text", () => {
    expect(readStoredSecret(sealSecret("api-secret"))).toBe("api-secret");
    expect(readStoredSecret("legacy-plain")).toBe("legacy-plain");
    expect(readStoredSecret(null)).toBeNull();
    expect(readStoredSecret("")).toBeNull();
  });
});

describe("JSON secret bags", () => {
  it("seals into one envelope that hides the key names", () => {
    const sealed = sealSecretJson({ username: "u", password: "p" });
    expect(Object.keys(sealed)).toEqual(["__enc"]);
    expect(JSON.stringify(sealed)).not.toContain("password");
    expect(isSealedSecretJson(sealed)).toBe(true);
    expect(openSecretJson(sealed)).toEqual({ username: "u", password: "p" });
  });

  it("keeps {} as {} (the upsert's 'keep what is stored' signal)", () => {
    expect(sealSecretJson({})).toEqual({});
    expect(sealSecretJson({ apiKey: undefined })).toEqual({});
    expect(sealSecretJson(null)).toEqual({});
    expect(sealSecretJson(["x"])).toEqual({});
  });

  it("does not double-seal", () => {
    const sealed = sealSecretJson({ apiKey: "k" });
    expect(sealSecretJson(sealed)).toBe(sealed);
  });

  it("opens legacy plain JSON as it is", () => {
    expect(openSecretJson({ headers: { Authorization: "Bearer t" } })).toEqual({ headers: { Authorization: "Bearer t" } });
    expect(openSecretJson(null)).toEqual({});
  });

  it("lists key names for masking, even when sealed", () => {
    expect(secretJsonKeys(sealSecretJson({ username: "u", password: "p" }))).toEqual(["username", "password"]);
    expect(secretJsonKeys({ token: "t" })).toEqual(["token"]);
    expect(secretJsonKeys({ __enc: "v1:bad:bad:bad" })).toEqual([]);
  });
});
