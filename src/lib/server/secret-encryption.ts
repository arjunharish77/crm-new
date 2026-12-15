import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { getSecretKeyring, KEY_ID_PATTERN, secretWriteFormat, type SecretKeyring, type SecretWriteFormat } from "@/lib/server/secret-keyring";
import { isRegisteredSecretPurpose, type SecretPurpose } from "@/lib/server/secret-locations";
import { noteSecretFailure, noteSecretUse } from "@/lib/server/secret-access";

// Every stored secret is sealed and opened here: Plivo tokens, voice/AI provider keys, marketplace
// app secrets, API key secrets, communication provider and external-integration secretConfig,
// inbound-webhook signing secrets, TOTP seeds, and the telephony secrets. The full list is the
// registry in secret-locations.ts.
//
// G5 (G5_CREDENTIAL_CONTRACT.md §3.2):
//   v2:<keyId>:<edk>:<iv>:<tag>:<ciphertext>     envelope encryption, a fresh 32-byte data key per
//     value. AAD = crm-secret.v2.<keyId>.<purpose>.<scope> (scope t:<tenantId> or p), so a value
//     moved to another workspace, another purpose or relabelled with another key id fails.
//     edk = wrapIv(12) || AES-256-GCM_KEK(dataKey)(32) || wrapTag(16), AAD crm-dek.v2.<keyId>.
//   v1:<iv>:<tag>:<data>                         legacy: AES-256-GCM under SHA-256 of the old env
//     key, no AAD. Read through the keyring's legacyV1 entry until it is removed (rollout step 6).
// SECRET_WRITE_FORMAT (v1 default, v2 after rollout step 2) picks what writers emit.
//
// Every seal and open takes a context {purpose, tenantId | null, ref}. Opening records the use
// (hourly counts) or the failure (one row each plus a platform alert) through secret-access.ts,
// so no caller can forget it. A failure is never silently "not set": it throws
// SECRET_DECRYPT_FAILED or SECRET_KEY_RETIRED (callers may still treat the credential as
// unavailable, and the failure is recorded either way).

export type SecretContext = {
  purpose: SecretPurpose;
  /** The owning workspace, or null for platform scope (a platform account's TOTP seed, the canary). */
  tenantId: string | null;
  /** credref:<location>:<rowId> (secret-locations.ts credentialRef), for the access log only. */
  ref?: string | null;
  /**
   * Optional extra AAD binding for values that must not move between rows of one workspace
   * (P2 WP-K: the message id of a sent snapshot). base64url only, so it can never be confused with
   * the scope part; appended as `.b:<binding>`. Values sealed without it are unchanged.
   */
  binding?: string | null;
};

export type SecretErrorCode = "SECRET_DECRYPT_FAILED" | "SECRET_KEY_RETIRED";

export class SecretDecryptError extends Error {
  readonly code: SecretErrorCode;
  readonly keyId: string | null;
  constructor(code: SecretErrorCode, keyId: string | null) {
    super(code);
    this.name = "SecretDecryptError";
    this.code = code;
    this.keyId = keyId;
  }
}

export function isSecretDecryptError(error: unknown): error is SecretDecryptError {
  return error instanceof SecretDecryptError;
}

const V1 = "v1";
const V2 = "v2";
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
const BINDING = /^[A-Za-z0-9_-]{1,400}$/;

function assertContext(ctx: SecretContext) {
  if (!ctx || !isRegisteredSecretPurpose(ctx.purpose)) throw new Error("SECRET_PURPOSE_UNREGISTERED");
  if (ctx.tenantId !== null && (typeof ctx.tenantId !== "string" || !ctx.tenantId)) throw new Error("SECRET_CONTEXT_INVALID");
  if (ctx.binding !== undefined && ctx.binding !== null && (typeof ctx.binding !== "string" || !BINDING.test(ctx.binding))) throw new Error("SECRET_CONTEXT_INVALID");
}

function scopeOf(ctx: SecretContext) {
  return ctx.tenantId ? `t:${ctx.tenantId}` : "p";
}

function payloadAad(keyId: string, ctx: SecretContext) {
  const binding = ctx.binding ? `.b:${ctx.binding}` : "";
  return Buffer.from(`crm-secret.v2.${keyId}.${ctx.purpose}.${scopeOf(ctx)}${binding}`, "utf8");
}

function wrapAad(keyId: string) {
  return Buffer.from(`crm-dek.v2.${keyId}`, "utf8");
}

/** Strict base64: canonical encoding only, optional exact byte length. */
function strictBase64(part: string, length?: number) {
  if (!B64.test(part) || part.length % 4 !== 0) throw new SecretDecryptError("SECRET_DECRYPT_FAILED", null);
  const bytes = Buffer.from(part, "base64");
  if (bytes.toString("base64") !== part || (length !== undefined && bytes.length !== length)) throw new SecretDecryptError("SECRET_DECRYPT_FAILED", null);
  return bytes;
}

type Parsed = { format: "v1"; parts: string[] } | { format: "v2"; keyId: string; parts: string[] };

function parse(value: string): Parsed | null {
  const parts = value.split(":");
  if (parts[0] === V1 && parts.length === 4) return { format: "v1", parts };
  if (parts[0] === V2 && parts.length === 6 && KEY_ID_PATTERN.test(parts[1])) return { format: "v2", keyId: parts[1], parts };
  return null;
}

/** True for the exact v1 (4-part) and v2 (6-part) shapes. Says nothing about whether it opens. */
export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === "string" && parse(value) !== null;
}

/**
 * True for anything that claims to be sealed (`v<digits>:` prefix), well-formed or not. Read paths
 * and the rewrap treat such a value as sealed: a malformed one is unreadable, never legacy plain
 * text (review M1). Only user input is sealed literally (sealSecret).
 */
export function looksSealedSecret(value: unknown): value is string {
  return typeof value === "string" && /^v\d+:/.test(value);
}

/**
 * SECRET_REJECT_PLAINTEXT=true (off by default): once the rollout's step-3 dry run is clean (no
 * plain or v1 values left), reads refuse a stored value that is not sealed instead of accepting it
 * as legacy plain text. See docs/runbooks/SECRET_KEYS.md.
 */
export function plaintextReadsRejected(env: Record<string, string | undefined> = process.env) {
  return (env.SECRET_REJECT_PLAINTEXT ?? "").trim().toLowerCase() === "true";
}

/** "v1", the v2 key id, or null for anything that is not a sealed value (plain text, empty). */
export function sealedKeyIdOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = parse(value);
  return parsed ? (parsed.format === "v1" ? V1 : parsed.keyId) : null;
}

function encryptV1(plaintext: string, keyring: SecretKeyring) {
  if (!keyring.legacyV1) throw new SecretDecryptError("SECRET_KEY_RETIRED", V1);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyring.legacyV1, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [V1, iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(":");
}

function encryptV2(plaintext: string, ctx: SecretContext, keyring: SecretKeyring) {
  const keyId = keyring.current;
  const kek = keyring.keys.get(keyId);
  if (!kek) throw new SecretDecryptError("SECRET_KEY_RETIRED", keyId);
  const dataKey = randomBytes(32);
  try {
    const wrapIv = randomBytes(12);
    const wrapper = createCipheriv("aes-256-gcm", kek, wrapIv);
    wrapper.setAAD(wrapAad(keyId));
    const wrapped = Buffer.concat([wrapper.update(dataKey), wrapper.final()]);
    const edk = Buffer.concat([wrapIv, wrapped, wrapper.getAuthTag()]);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", dataKey, iv);
    cipher.setAAD(payloadAad(keyId, ctx));
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return [V2, keyId, edk.toString("base64"), iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(":");
  } finally {
    dataKey.fill(0);
  }
}

function decryptParsed(parsed: Parsed, ctx: SecretContext, keyring: SecretKeyring): string {
  if (parsed.format === "v1") {
    if (!keyring.legacyV1) throw new SecretDecryptError("SECRET_KEY_RETIRED", V1);
    try {
      // Strict canonical base64 with exact IV and tag lengths, and a fixed 16-byte tag (review M2).
      const [, ivB64, tagB64, dataB64] = parsed.parts;
      const iv = strictBase64(ivB64, 12);
      const tag = strictBase64(tagB64, 16);
      const decipher = createDecipheriv("aes-256-gcm", keyring.legacyV1, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(strictBase64(dataB64)), decipher.final()]).toString("utf8");
    } catch {
      throw new SecretDecryptError("SECRET_DECRYPT_FAILED", V1);
    }
  }
  const { keyId } = parsed;
  const kek = keyring.keys.get(keyId);
  if (!kek) throw new SecretDecryptError("SECRET_KEY_RETIRED", keyId);
  let dataKey: Buffer | null = null;
  try {
    const [, , edkB64, ivB64, tagB64, dataB64] = parsed.parts;
    const edk = strictBase64(edkB64, 60);
    const iv = strictBase64(ivB64, 12);
    const tag = strictBase64(tagB64, 16);
    const data = strictBase64(dataB64);
    const unwrapper = createDecipheriv("aes-256-gcm", kek, edk.subarray(0, 12));
    unwrapper.setAAD(wrapAad(keyId));
    unwrapper.setAuthTag(edk.subarray(44, 60));
    dataKey = Buffer.concat([unwrapper.update(edk.subarray(12, 44)), unwrapper.final()]);
    const decipher = createDecipheriv("aes-256-gcm", dataKey, iv);
    decipher.setAAD(payloadAad(keyId, ctx));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    throw new SecretDecryptError("SECRET_DECRYPT_FAILED", keyId);
  } finally {
    dataKey?.fill(0);
  }
}

type OpenOptions = { record?: boolean; keyring?: SecretKeyring };

/** Opens one sealed value. Records the use or the failure unless `record: false`. */
function openSealed(value: string, ctx: SecretContext, options: OpenOptions = {}): string {
  assertContext(ctx);
  const record = options.record !== false;
  const parsed = typeof value === "string" ? parse(value) : null;
  try {
    if (!parsed) throw new SecretDecryptError("SECRET_DECRYPT_FAILED", null);
    const plaintext = decryptParsed(parsed, ctx, options.keyring ?? getSecretKeyring());
    if (record) noteSecretUse(ctx, parsed.format === "v1" ? V1 : parsed.keyId);
    return plaintext;
  } catch (error) {
    if (record && error instanceof SecretDecryptError) noteSecretFailure(ctx, error.keyId ?? (parsed?.format === "v2" ? parsed.keyId : parsed ? V1 : null), error.code);
    throw error;
  }
}

/** Seals under the write format (SECRET_WRITE_FORMAT) and the keyring's current key. */
export function encryptSecretAtRest(plaintext: string, ctx: SecretContext): string {
  assertContext(ctx);
  const keyring = getSecretKeyring();
  return secretWriteFormat() === "v2" ? encryptV2(plaintext, ctx, keyring) : encryptV1(plaintext, keyring);
}

/** Explicit format and keyring: the key-check canary and tests only. */
export function encryptSecretWith(plaintext: string, ctx: SecretContext, keyring: SecretKeyring, format: SecretWriteFormat): string {
  assertContext(ctx);
  return format === "v2" ? encryptV2(plaintext, ctx, keyring) : encryptV1(plaintext, keyring);
}

export function decryptSecretAtRest(ciphertext: string, ctx: SecretContext): string {
  return openSealed(ciphertext, ctx);
}

// Convenience for the common "decrypt if present, pass through null" shape.
export function decryptSecretAtRestOrNull(ciphertext: string | null | undefined, ctx: SecretContext): string | null {
  if (!ciphertext) return null;
  return openSealed(ciphertext, ctx);
}

/** Opens without writing an access record: the rewrap job and the canary, which report on their own. */
export function openSecretWithoutRecord(value: string, ctx: SecretContext, keyring?: SecretKeyring): string {
  return openSealed(value, ctx, { record: false, keyring });
}

/**
 * Always v2 under the keyring's current key, whatever SECRET_WRITE_FORMAT says. Only for purposes
 * that never had a v1-era reader (an older image never opens them, so the v1 rollout default does
 * not apply): P2 WP-K sent snapshots.
 */
export function sealSecretV2(plaintext: string, ctx: SecretContext): string {
  assertContext(ctx);
  return encryptV2(plaintext, ctx, getSecretKeyring());
}

/**
 * Opens a v2 value only: anything else (a v1 or malformed value) fails as SECRET_DECRYPT_FAILED,
 * recorded like any failure, so a v2-only purpose can't be downgraded. `record: false` for the rewrap.
 */
export function openSecretV2(value: string, ctx: SecretContext, options: { record?: boolean; keyring?: SecretKeyring } = {}): string {
  assertContext(ctx);
  const parsed = typeof value === "string" ? parse(value) : null;
  if (!parsed || parsed.format !== V2) {
    if (options.record !== false) noteSecretFailure(ctx, null, "SECRET_DECRYPT_FAILED");
    throw new SecretDecryptError("SECRET_DECRYPT_FAILED", null);
  }
  return openSealed(value, ctx, options);
}

/** The v2 key id of a sealed value, or null when it is not a well-formed v2 value. */
export function v2KeyIdOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = parse(value);
  return parsed?.format === V2 ? parsed.keyId : null;
}

/** The v1 prefix, for SQL `like` sampling outside this module (no literal elsewhere, G-9). */
export const LEGACY_V1_PREFIX = `${V1}:`;
/** The v2 prefix for one key id, for SQL `like` sampling. */
export function v2PrefixFor(keyId: string) {
  if (!KEY_ID_PATTERN.test(keyId)) throw new Error("SECRET_KEY_ID_INVALID");
  return `${V2}:${keyId}:`;
}

/**
 * True when the keyring's key for this v2 value's key id unwraps its data key. The wrap is bound
 * to the key id alone, so this proves the key without the value's purpose or workspace (canary
 * recovery, the restore test). The data key is zeroed and never returned.
 */
export function unwrapsWithKeyring(value: string, keyring: SecretKeyring): boolean {
  const parsed = parse(value);
  if (!parsed || parsed.format !== "v2") return false;
  const kek = keyring.keys.get(parsed.keyId);
  if (!kek) return false;
  let dataKey: Buffer | null = null;
  try {
    const edk = strictBase64(parsed.parts[2], 60);
    const unwrapper = createDecipheriv("aes-256-gcm", kek, edk.subarray(0, 12), { authTagLength: 16 });
    unwrapper.setAAD(wrapAad(parsed.keyId));
    unwrapper.setAuthTag(edk.subarray(44, 60));
    dataKey = Buffer.concat([unwrapper.update(edk.subarray(12, 44)), unwrapper.final()]);
    return dataKey.length === 32;
  } catch {
    return false;
  } finally {
    dataKey?.fill(0);
  }
}

/** True when `value` is sealed exactly as a write would seal it now (format and, for v2, key id). */
export function isSealedForCurrentWrite(value: unknown): boolean {
  const keyId = sealedKeyIdOf(value);
  if (!keyId) return false;
  return secretWriteFormat() === "v2" ? keyId === getSecretKeyring().current : keyId === V1;
}

// ---------------------------------------------------------------------------------------------
// Helpers for every secret column. Writers always store ciphertext. Readers also accept plain
// text written before encryption existed, so a deploy never breaks a live integration; the
// rewrap job (scripts/secrets-rewrap.ts) then seals what is left.
// ---------------------------------------------------------------------------------------------

// sealSecret is for values a person or the CRM supplies, and ALWAYS encrypts what it is given.
// A ciphertext typed or pasted into a field (from another workspace, purpose or the v1 era) is
// sealed as literal text, never passed through: passing an openable v1 value through made any v1
// ciphertext openable in any workspace (review item 1). Stored values are re-sealed only through
// resealStoredSecret, which opens them under their own context first.
export function sealSecret(value: string, ctx: SecretContext): string {
  return encryptSecretAtRest(value, ctx);
}

/**
 * Opens a stored value. Anything with a `v<n>:` prefix is treated as sealed (a malformed one fails
 * as SECRET_DECRYPT_FAILED); anything else is legacy plain text, accepted until
 * SECRET_REJECT_PLAINTEXT=true.
 */
export function readStoredSecret(value: string | null | undefined, ctx: SecretContext): string | null {
  if (!value) return null;
  if (looksSealedSecret(value)) return openSealed(value, ctx);
  if (plaintextReadsRejected()) rejectPlaintext(ctx);
  return value;
}

function rejectPlaintext(ctx: SecretContext): never {
  assertContext(ctx);
  noteSecretFailure(ctx, null, "SECRET_DECRYPT_FAILED");
  throw new SecretDecryptError("SECRET_DECRYPT_FAILED", null);
}

/**
 * Re-seals a stored value (sealed or legacy plain text) under the current write format, for
 * rotations that move the current value to "previous": they re-seal rather than copy ciphertext.
 */
export function resealStoredSecret(value: string | null | undefined, ctx: SecretContext): string | null {
  const plain = readStoredSecret(value, ctx);
  return plain ? encryptSecretAtRest(plain, ctx) : null;
}

/**
 * As resealStoredSecret, but a value that can't be opened (wrong or retired key, tampered) gives
 * null instead of throwing: a rotation must still be able to replace a broken secret. The failure
 * is recorded by the open.
 */
export function resealStoredSecretOrNull(value: string | null | undefined, ctx: SecretContext): string | null {
  try {
    return resealStoredSecret(value, ctx);
  } catch (error) {
    if (error instanceof SecretDecryptError) return null;
    throw error;
  }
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

/** A stored JSON bag that claims to be an envelope (one "__enc" key), well-formed or not. */
export function looksLikeSecretEnvelope(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === SECRET_JSON_ENVELOPE_KEY;
}

// Like sealSecret, always seals what it is given: an envelope submitted as input is sealed as
// literal JSON, never passed through (review item 1).
export function sealSecretJson(value: unknown, ctx: SecretContext): Record<string, unknown> {
  assertContext(ctx);
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const clean = JSON.parse(JSON.stringify(value)) as Record<string, unknown>; // drops undefined values
  if (Object.keys(clean).length === 0) return {};
  return { [SECRET_JSON_ENVELOPE_KEY]: encryptSecretAtRest(JSON.stringify(clean), ctx) };
}

export function openSecretJson<T extends Record<string, unknown> = Record<string, unknown>>(stored: unknown, ctx: SecretContext): T {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {} as T;
  if (looksLikeSecretEnvelope(stored)) {
    return JSON.parse(openSealed(String((stored as Record<string, unknown>)[SECRET_JSON_ENVELOPE_KEY]), ctx)) as T;
  }
  if (Object.keys(stored).length && plaintextReadsRejected()) rejectPlaintext(ctx);
  return stored as T;
}

/** Key names only, for masking. A value that fails to open lists nothing (the failure is recorded). */
export function secretJsonKeys(stored: unknown, ctx: SecretContext): string[] {
  try {
    return Object.keys(openSecretJson(stored, ctx));
  } catch {
    return [];
  }
}
