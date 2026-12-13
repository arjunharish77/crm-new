import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

// Encrypted at rest with this module: Plivo tokens, voice/AI provider keys, marketplace app
// secrets, API key secrets, communication provider and external-integration secretConfig,
// inbound-webhook signing secrets, TOTP seeds, and the telephony webhook secrets and click-to-call
// header values in IntegrationSetting(TELEPHONY).config.
//
// AES-256-GCM with a server-held key, deliberately NOT a third-party KMS (no such service is
// reachable from this sandbox). The key falls back to a SHA-256 digest of JWT_SECRET when
// MARKETPLACE_SECRET_ENCRYPTION_KEY isn't set, mirroring FILE_DOWNLOAD_SIGNING_SECRET's own
// established "falls back to JWT_SECRET if unset" precedent (signed-urls.ts) -- so this works
// in every environment that already has working auth (including every existing test), while
// production can still set a distinct dedicated key.
//
// Round-2 plan O1: production no longer falls back to JWT_SECRET, so rotating JWT_SECRET (sign
// everyone out) can never make stored secrets unreadable. Set MARKETPLACE_SECRET_ENCRYPTION_KEY
// once, to the current JWT_SECRET value on an existing install, and never change it without a
// re-encrypt step.
function getEncryptionKey(): Buffer {
  const configured = process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY;
  if (!configured && process.env.NODE_ENV === "production") throw new Error("Missing env var: MARKETPLACE_SECRET_ENCRYPTION_KEY");
  const source = configured || process.env.JWT_SECRET;
  if (!source) throw new Error("Missing env var: MARKETPLACE_SECRET_ENCRYPTION_KEY (or JWT_SECRET fallback)");
  return createHash("sha256").update(source).digest();
}

const CIPHERTEXT_VERSION = "v1";

export function encryptSecretAtRest(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [CIPHERTEXT_VERSION, iv.toString("base64"), authTag.toString("base64"), encrypted.toString("base64")].join(":");
}

export function decryptSecretAtRest(ciphertext: string): string {
  const parts = ciphertext.split(":");
  if (parts.length !== 4 || parts[0] !== CIPHERTEXT_VERSION) throw new Error("Unsupported or corrupt secret ciphertext");
  const [, ivB64, tagB64, dataB64] = parts;
  const key = getEncryptionKey();
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

// Convenience for the common "decrypt if present, pass through null" shape every call site needs.
export function decryptSecretAtRestOrNull(ciphertext: string | null | undefined): string | null {
  if (!ciphertext) return null;
  return decryptSecretAtRest(ciphertext);
}

// ---------------------------------------------------------------------------------------------
// Helpers for every secret column. Writers always store ciphertext. Readers also accept plain
// text written before encryption existed, so a deploy never breaks a live integration; a
// backfill script then encrypts what is left.
// ---------------------------------------------------------------------------------------------

export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(`${CIPHERTEXT_VERSION}:`) && value.split(":").length === 4;
}

// Already-sealed only if it really decrypts: a typed value that merely looks like ciphertext is sealed.
function decryptsWithCurrentKey(value: string): boolean {
  if (!isEncryptedSecret(value)) return false;
  try {
    decryptSecretAtRest(value);
    return true;
  } catch {
    return false;
  }
}

export function sealSecret(value: string): string {
  return decryptsWithCurrentKey(value) ? value : encryptSecretAtRest(value);
}

export function readStoredSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  return isEncryptedSecret(value) ? decryptSecretAtRest(value) : value;
}

// JSON secret bags are stored as one sealed envelope, so key names (e.g. which header carries
// the token) aren't readable either. {} stays {}: the provider upsert reads {} as "keep what is
// stored" (communications.ts).
export const SECRET_JSON_ENVELOPE_KEY = "__enc";

export function isSealedSecretJson(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === SECRET_JSON_ENVELOPE_KEY && isEncryptedSecret((value as Record<string, unknown>)[SECRET_JSON_ENVELOPE_KEY]);
}

export function sealSecretJson(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  if (isSealedSecretJson(value)) return value as Record<string, unknown>;
  const clean = JSON.parse(JSON.stringify(value)) as Record<string, unknown>; // drops undefined values
  if (Object.keys(clean).length === 0) return {};
  return { [SECRET_JSON_ENVELOPE_KEY]: encryptSecretAtRest(JSON.stringify(clean)) };
}

export function openSecretJson<T extends Record<string, unknown> = Record<string, unknown>>(stored: unknown): T {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {} as T;
  if (isSealedSecretJson(stored)) {
    return JSON.parse(decryptSecretAtRest((stored as Record<string, string>)[SECRET_JSON_ENVELOPE_KEY])) as T;
  }
  return stored as T;
}

export function secretJsonKeys(stored: unknown): string[] {
  try {
    return Object.keys(openSecretJson(stored));
  } catch {
    return [];
  }
}
