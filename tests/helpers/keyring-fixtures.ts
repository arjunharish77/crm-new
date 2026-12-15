import { randomBytes } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { encryptSecretWith } from "../../src/lib/server/secret-encryption";
import { KEY_CHECK_PLAINTEXT } from "../../src/lib/server/secret-key-check";
import { explicitSecretKeyring, LEGACY_V1_KEY_ID, type SecretKeyring } from "../../src/lib/server/secret-keyring";

// G5 test fixtures (B1 restore-test canary switch): a keyring file in the contract's §3.3 shape and
// sealed values made by the app's own seal function. Every key is generated here; nothing is printed.

export type KeyringFixture = {
  current: string;
  keys: Record<string, string>; // key id -> base64 of 32 bytes
  legacyV1?: string | null;
};

export const newKey = () => randomBytes(32).toString("base64");

export function keyringJson(fixture: KeyringFixture) {
  const keys: Record<string, { key: string; created: string }> = {};
  for (const [id, key] of Object.entries(fixture.keys)) keys[id] = { key, created: "2026-12-01" };
  return JSON.stringify({ current: fixture.current, keys, ...(fixture.legacyV1 ? { legacyV1: fixture.legacyV1 } : {}) });
}

/** Writes the keyring as the image user would see it: a regular file, mode 0400. */
export function writeKeyringFile(path: string, fixture: KeyringFixture) {
  writeFileSync(path, `${keyringJson(fixture)}\n`, { mode: 0o600 });
  chmodSync(path, 0o400);
  return path;
}

export function keyringOf(fixture: KeyringFixture): SecretKeyring {
  const keys: Record<string, Buffer> = {};
  for (const [id, key] of Object.entries(fixture.keys)) keys[id] = Buffer.from(key, "base64");
  return explicitSecretKeyring({ current: fixture.current, keys, legacyV1: fixture.legacyV1 ?? null });
}

/** The canary row the app creates for `keyId` (G5 §3.3): v2 under that key, or v1 for legacyv1. */
export function canaryCiphertext(fixture: KeyringFixture, keyId: string) {
  const keyring = keyringOf(fixture);
  const ctx = { purpose: "key_check" as const, tenantId: null, ref: null };
  if (keyId === LEGACY_V1_KEY_ID) return encryptSecretWith(KEY_CHECK_PLAINTEXT, ctx, keyring, "v1");
  return encryptSecretWith(KEY_CHECK_PLAINTEXT, ctx, { ...keyring, current: keyId }, "v2");
}

/** A sealed tenant value, as a writer would store it: v2 under `keyId`, or v1 under legacyV1. */
export function sealedValue(fixture: KeyringFixture, keyId: string | "v1", tenantId = "tenant-1") {
  const keyring = keyringOf(fixture);
  const ctx = { purpose: "key_check" as const, tenantId, ref: null };
  if (keyId === "v1") return encryptSecretWith("tenant-secret-PLAINTEXT", ctx, keyring, "v1");
  return encryptSecretWith("tenant-secret-PLAINTEXT", ctx, { ...keyring, current: keyId }, "v2");
}
