import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "crypto";
import { getSecretKeyring, KEY_ID_PATTERN, type SecretKeyring } from "@/lib/server/secret-keyring";
import { isPreferenceChannel, PURPOSE_KEY_PATTERN, type PreferenceChannel } from "@/lib/communication-preferences/purposes";
import { PREFERENCE_TOKEN_PATTERN } from "@/lib/communication-preferences/list-unsubscribe";
import { isRegisteredDerivedKeyPurpose, type DerivedKeyPurpose } from "@/lib/server/secret-locations";

// Communications P2 WP-H (P2_PLAN E10; spec §6; G5 keyring): the opaque, signed, expiring and
// key-rotatable token in preference and one-click unsubscribe links.
//
//   pt1.<keyId>.<base64url(iv(12) || AES-256-GCM ciphertext || tag(16))>
//
// The payload {tenant, recipient, channel, purpose, issued, expires} is ENCRYPTED, not just signed, so
// no tenant id, record id or address is readable in the URL. GCM authenticates it: any change to the
// key id, iv, ciphertext or tag fails. The AES key is derived per keyring key with a purpose label of
// its own (HMAC-SHA256(kek, "crm-derived-key.v1.comm_preference_token")), so it is never the key
// that seals stored secrets, and the AAD binds the token format and key id.
//
// Rotation: tokens are minted under the keyring's current key and opened with whichever key their
// key id names, so a rotation keeps old links working while the previous key stays in the keyring
// file. Removing a key (rotation runbook step after the rewrap) makes the links minted under it
// invalid; keep a retired key in the file for the token lifetime if old links must keep working.
//
// Lifetime: valid for TOKEN_TTL_DAYS (one year, renewed whenever a page shows a fresh link). An
// expired but authentic token may still OPT OUT (never opt in, never show current choices) until
// TOKEN_HARD_MAX_DAYS after issue: unsubscribing must keep working for old mail (spec §6).
//
// G5 registration: the label is listed in secret-locations.ts DERIVED_KEY_PURPOSES (key derivation
// only; nothing is stored sealed under it, so it is not a stored-secret purpose and is never rewrapped).

export const PREFERENCE_TOKEN_PURPOSE: DerivedKeyPurpose = "comm_preference_token";
if (!isRegisteredDerivedKeyPurpose(PREFERENCE_TOKEN_PURPOSE)) throw new Error("SECRET_PURPOSE_UNREGISTERED");
export const TOKEN_TTL_DAYS = 365;
export const TOKEN_HARD_MAX_DAYS = 730;
const DAY = 86_400;
const PREFIX = "pt1";
const DERIVE_LABEL = `crm-derived-key.v1.${PREFERENCE_TOKEN_PURPOSE}`;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type PreferenceTokenPayload = {
  tenantId: string;
  recipientId: string;
  channel: PreferenceChannel;
  /** The message's purpose (one-click unsubscribes from it); null = the preference page only. */
  purposeKey: string | null;
  issuedAt: number;
  expiresAt: number;
};

export type DecodedPreferenceToken =
  | { status: "valid"; payload: PreferenceTokenPayload; keyId: string }
  | { status: "expired"; payload: PreferenceTokenPayload; keyId: string }
  | { status: "invalid"; reason: "FORMAT" | "KEY_UNKNOWN" | "AUTH" | "PAYLOAD" | "TOO_OLD" };

function derivedKey(kek: Buffer) {
  return createHmac("sha256", kek).update(DERIVE_LABEL).digest();
}

function aad(keyId: string) {
  return Buffer.from(`crm-comm-pref-token.v1.${keyId}`, "utf8");
}

export function mintPreferenceToken(
  input: { tenantId: string; recipientId: string; channel: PreferenceChannel; purposeKey?: string | null; now?: Date; ttlDays?: number },
  keyring: SecretKeyring = getSecretKeyring(),
): string {
  if (!ID_PATTERN.test(input.tenantId) || !ID_PATTERN.test(input.recipientId)) throw new Error("PREFERENCE_TOKEN_INPUT_INVALID");
  if (!isPreferenceChannel(input.channel)) throw new Error("PREFERENCE_TOKEN_INPUT_INVALID");
  const purposeKey = input.purposeKey ?? null;
  if (purposeKey !== null && !PURPOSE_KEY_PATTERN.test(purposeKey)) throw new Error("PREFERENCE_TOKEN_INPUT_INVALID");
  const keyId = keyring.current;
  const kek = keyring.keys.get(keyId);
  if (!kek || !KEY_ID_PATTERN.test(keyId)) throw new Error("PREFERENCE_TOKEN_KEY_MISSING");
  const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const ttl = Math.min(Math.max(Math.trunc(input.ttlDays ?? TOKEN_TTL_DAYS), 1), TOKEN_TTL_DAYS);
  const body = JSON.stringify({ v: 1, t: input.tenantId, r: input.recipientId, c: input.channel, p: purposeKey, i: issuedAt, e: issuedAt + ttl * DAY });
  const key = derivedKey(kek);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(keyId));
    const encrypted = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
    return `${PREFIX}.${keyId}.${Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString("base64url")}`;
  } finally {
    key.fill(0);
  }
}

function parsePayload(text: string): PreferenceTokenPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (v.v !== 1 || typeof v.t !== "string" || typeof v.r !== "string" || !ID_PATTERN.test(v.t) || !ID_PATTERN.test(v.r)) return null;
  if (!isPreferenceChannel(v.c)) return null;
  if (v.p !== null && (typeof v.p !== "string" || !PURPOSE_KEY_PATTERN.test(v.p))) return null;
  if (!Number.isInteger(v.i) || !Number.isInteger(v.e) || (v.e as number) <= (v.i as number)) return null;
  return { tenantId: v.t, recipientId: v.r, channel: v.c, purposeKey: v.p as string | null, issuedAt: v.i as number, expiresAt: v.e as number };
}

/** Opens a token. Never throws for bad input; the reason is for tests and metrics only, never shown. */
export function decodePreferenceToken(token: unknown, options: { now?: Date; keyring?: SecretKeyring } = {}): DecodedPreferenceToken {
  if (typeof token !== "string" || !PREFERENCE_TOKEN_PATTERN.test(token)) return { status: "invalid", reason: "FORMAT" };
  const [, keyId, blob] = token.split(".");
  const keyring = options.keyring ?? getSecretKeyring();
  const kek = keyring.keys.get(keyId);
  if (!kek) return { status: "invalid", reason: "KEY_UNKNOWN" };
  const bytes = Buffer.from(blob, "base64url");
  if (bytes.toString("base64url") !== blob || bytes.length < 12 + 16 + 2) return { status: "invalid", reason: "FORMAT" };
  const key = derivedKey(kek);
  let text: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(aad(keyId));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    text = Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    return { status: "invalid", reason: "AUTH" };
  } finally {
    key.fill(0);
  }
  const payload = parsePayload(text);
  if (!payload) return { status: "invalid", reason: "PAYLOAD" };
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (payload.issuedAt > now + 300) return { status: "invalid", reason: "PAYLOAD" };
  if (now >= payload.issuedAt + TOKEN_HARD_MAX_DAYS * DAY) return { status: "invalid", reason: "TOO_OLD" };
  if (now >= payload.expiresAt) return { status: "expired", payload, keyId };
  return { status: "valid", payload, keyId };
}
