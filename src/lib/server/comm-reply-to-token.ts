import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "crypto";
import { getSecretKeyring, type SecretKeyring } from "@/lib/server/secret-keyring";

// Communications P2 WP-G: the signed, expiring Reply-To confirmation link (P2_PLAN §7.2, D05).
//
//   rt1.<keyId>.<tenant b64url>.<rowId>.<expires epoch s>.<nonce 32 B b64url>.<mac b64url>
//
// The MAC is HMAC-SHA256 under a purpose key derived (HKDF) from a G5 keyring key, named by its id
// so a key rotation keeps links already sent working while the old key stays in the keyring (the
// E10 preference-token pattern). The 32 random bytes make the token unguessable; the database keeps
// only its SHA-256 while the row is PENDING, never the token. The workspace id rides in the token so
// the confirmation runs fully tenant-scoped (row security, no cross-workspace owner read); it is
// integrity-protected and reveals nothing about the workspace.
//
// Never log a token or a link (tests/log-redaction-guard.test.ts).

const PREFIX = "rt1";
const PURPOSE = "comm.reply_to.confirm.v1";
const B64URL = /^[A-Za-z0-9_-]+$/;

function purposeKey(master: Buffer) {
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), Buffer.from(PURPOSE), 32));
}

function mac(key: Buffer, payload: string) {
  return createHmac("sha256", purposeKey(key)).update(payload).digest("base64url");
}

function payloadOf(parts: { keyId: string; tenant: string; rowId: string; expires: number; nonce: string }) {
  return [PREFIX, parts.keyId, parts.tenant, parts.rowId, String(parts.expires), parts.nonce].join(".");
}

export function hashReplyToToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function issueReplyToToken(input: { tenantId: string; rowId: string; expiresAt: Date; keyring?: SecretKeyring }) {
  const keyring = input.keyring ?? getSecretKeyring();
  const keyId = keyring.current;
  const key = keyring.keys.get(keyId);
  if (!key) throw new Error("SECRET_KEYRING_CURRENT_MISSING");
  const parts = {
    keyId,
    tenant: Buffer.from(input.tenantId, "utf8").toString("base64url"),
    rowId: input.rowId,
    expires: Math.floor(input.expiresAt.getTime() / 1000),
    nonce: randomBytes(32).toString("base64url"),
  };
  const payload = payloadOf(parts);
  const token = `${payload}.${mac(key, payload)}`;
  return { token, tokenHash: hashReplyToToken(token) };
}

export type ReplyToTokenCheck =
  | { ok: true; tenantId: string; rowId: string; expiresAt: Date; tokenHash: string }
  | { ok: false; code: "REPLY_TO_LINK_INVALID" | "REPLY_TO_LINK_EXPIRED" };

/** Verifies format, key, MAC (constant time) and expiry. The caller still matches the stored hash and state. */
export function verifyReplyToToken(token: unknown, options: { now?: Date; keyring?: SecretKeyring } = {}): ReplyToTokenCheck {
  const invalid = { ok: false as const, code: "REPLY_TO_LINK_INVALID" as const };
  if (typeof token !== "string" || token.length > 600) return invalid;
  const parts = token.split(".");
  if (parts.length !== 7 || parts[0] !== PREFIX) return invalid;
  const [, keyId, tenant, rowId, expiresRaw, nonce, signature] = parts;
  if (!/^[a-z0-9]{2,16}$/.test(keyId) || !B64URL.test(tenant) || !/^[A-Za-z0-9-]{8,64}$/.test(rowId) || !/^[0-9]{9,12}$/.test(expiresRaw)
    || !B64URL.test(nonce) || nonce.length < 40 || !B64URL.test(signature)) return invalid;
  const keyring = options.keyring ?? getSecretKeyring();
  const key = keyring.keys.get(keyId);
  if (!key) return invalid;
  const expires = Number(expiresRaw);
  const expected = Buffer.from(mac(key, payloadOf({ keyId, tenant, rowId, expires, nonce })));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return invalid;
  const tenantId = Buffer.from(tenant, "base64url").toString("utf8");
  if (!tenantId || tenantId.length > 64) return invalid;
  const now = options.now ?? new Date();
  if (expires * 1000 <= now.getTime()) return { ok: false, code: "REPLY_TO_LINK_EXPIRED" };
  return { ok: true, tenantId, rowId, expiresAt: new Date(expires * 1000), tokenHash: hashReplyToToken(token) };
}
