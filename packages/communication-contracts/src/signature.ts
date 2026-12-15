// Communications P1 (p1-1 Task P1-1.1, engineering choice E6): moved verbatim from
// src/lib/server/comm-service-signature.ts, which now re-exports this module, so the
// communications service can use it without importing the CRM. Signing behaviour is unchanged;
// the only addition is isUsableCommSigningKey (the same rule, exported for the service's key file).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";

// Group 2 (owner-approved, G2_SERVICE_PRINCIPAL_DESIGN.md §5): how the communications service
// proves a private request to the CRM is its own and fresh. Not mounted on any route yet; the
// internal routes and the durable nonce store arrive with the P1 migrations.
//
// Header: x-comm-signature: k=<keyId>,t=<unix seconds>,n=<nonce>,v1=<hex HMAC-SHA256>
// Signed string: "crm-internal-comm.<t>.<n>.<METHOD>.<path>.<sha256(body) hex>"
// The shape follows the voice-bot signing (timestamp.method.path.body) plus a key id for rotation,
// a nonce against replay, a body hash and a fixed audience. It uses its own dedicated key, never the
// voice-bot secret. A valid signature proves "the communications service" only, never a user or
// tenant: those always come from the claimed CRM row.
export const COMM_SIGNATURE_HEADER = "x-comm-signature";
export const COMM_SIGNATURE_AUDIENCE = "crm-internal-comm";
export const COMM_SIGNATURE_MAX_SKEW_SECONDS = 60;
export const COMM_NONCE_TTL_SECONDS = 5 * 60;
const MIN_SECRET_LENGTH = 32;
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;

export type CommSigningKey = { id: string; secret: string };
export type CommSignatureFailure =
  | "MISSING"
  | "MALFORMED"
  | "UNKNOWN_KEY"
  | "STALE"
  | "BAD_SIGNATURE"
  | "REPLAYED"
  | "NOT_CONFIGURED";

function bodyHash(body: string) {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

function digest(secret: string, timestamp: number, nonce: string, method: string, path: string, body: string) {
  return createHmac("sha256", secret)
    .update(`${COMM_SIGNATURE_AUDIENCE}.${timestamp}.${nonce}.${method.toUpperCase()}.${path}.${bodyHash(body)}`)
    .digest("hex");
}

function usableKey(key: CommSigningKey | null | undefined): key is CommSigningKey {
  return !!key && KEY_ID.test(key.id) && typeof key.secret === "string" && key.secret.length >= MIN_SECRET_LENGTH;
}

/** The same rule verifyCommRequest applies: key id `[A-Za-z0-9_-]{1,32}`, secret at least 32 characters. */
export function isUsableCommSigningKey(key: CommSigningKey | null | undefined): key is CommSigningKey {
  return usableKey(key);
}

export function signCommRequest(
  key: CommSigningKey,
  request: { method: string; path: string; body: string },
  options: { timestamp?: number; nonce?: string } = {},
) {
  if (!usableKey(key)) throw new Error("COMM_SIGNING_KEY_INVALID");
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const nonce = options.nonce ?? randomBytes(18).toString("base64url");
  if (!NONCE.test(nonce)) throw new Error("COMM_SIGNING_NONCE_INVALID");
  return `k=${key.id},t=${timestamp},n=${nonce},v1=${digest(key.secret, timestamp, nonce, request.method, request.path, request.body)}`;
}

/**
 * Verify a service request. `keys` holds the current key and, during rotation, the previous one.
 * `rememberNonce(keyId, nonce, expiresAt)` must atomically record the nonce and return false if it
 * was already seen (a durable store with a unique key; see design §8). It is called only after the
 * signature is valid, so unauthenticated traffic cannot fill the store.
 */
export async function verifyCommRequest(
  header: string | null | undefined,
  request: { method: string; path: string; body: string },
  keys: { current: CommSigningKey | null; previous?: CommSigningKey | null },
  rememberNonce: (keyId: string, nonce: string, expiresAt: Date) => Promise<boolean>,
  now = Math.floor(Date.now() / 1000),
): Promise<{ ok: true; keyId: string; nonce: string } | { ok: false; reason: CommSignatureFailure }> {
  const configured = [keys.current, keys.previous].filter(usableKey);
  if (!configured.length) return { ok: false, reason: "NOT_CONFIGURED" };
  if (!header) return { ok: false, reason: "MISSING" };
  if (header.length > 300) return { ok: false, reason: "MALFORMED" };
  const parts = new Map<string, string>();
  for (const piece of header.split(",")) {
    const index = piece.indexOf("=");
    if (index <= 0) return { ok: false, reason: "MALFORMED" };
    const name = piece.slice(0, index).trim();
    if (parts.has(name)) return { ok: false, reason: "MALFORMED" };
    parts.set(name, piece.slice(index + 1).trim());
  }
  const keyId = parts.get("k") ?? "";
  const nonce = parts.get("n") ?? "";
  const signature = parts.get("v1") ?? "";
  const timestampText = parts.get("t") ?? "";
  if (parts.size !== 4 || !KEY_ID.test(keyId) || !NONCE.test(nonce) || !/^[0-9]{1,12}$/.test(timestampText) || !/^[0-9a-f]{64}$/.test(signature)) {
    return { ok: false, reason: "MALFORMED" };
  }
  const key = configured.find(candidate => candidate.id === keyId);
  if (!key) return { ok: false, reason: "UNKNOWN_KEY" };
  const timestamp = Number(timestampText);
  if (Math.abs(now - timestamp) > COMM_SIGNATURE_MAX_SKEW_SECONDS) return { ok: false, reason: "STALE" };
  const expected = Buffer.from(digest(key.secret, timestamp, nonce, request.method, request.path, request.body), "hex");
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return { ok: false, reason: "BAD_SIGNATURE" };
  const fresh = await rememberNonce(keyId, nonce, new Date((now + COMM_NONCE_TTL_SECONDS) * 1000));
  if (!fresh) return { ok: false, reason: "REPLAYED" };
  return { ok: true, keyId, nonce };
}

export type CommClaimFenceFailure = "CLAIM_NOT_FOUND" | "CLAIM_SUPERSEDED" | "CLAIM_EXPIRED";

/**
 * Design §5 claim fence: every call after "claim" must present the claim id and generation that
 * the CRM row still holds, inside its lease. `row` is read under the row lock by the CRM operation.
 */
export function checkCommClaimFence(
  row: { claimId: string | null; generation: number | null; leaseExpiresAt: Date | string | null } | null,
  presented: { claimId: string; generation: number },
  now = new Date(),
): CommClaimFenceFailure | null {
  if (!row || !row.claimId || row.claimId !== presented.claimId) return "CLAIM_NOT_FOUND";
  if (row.generation !== presented.generation) return "CLAIM_SUPERSEDED";
  if (!row.leaseExpiresAt || new Date(row.leaseExpiresAt).getTime() <= now.getTime()) return "CLAIM_EXPIRED";
  return null;
}
