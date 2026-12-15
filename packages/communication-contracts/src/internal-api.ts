import { isUsableCommSigningKey, type CommSigningKey } from "./signature";

// Communications P1 WP-3 (p1-1 Task P1-1.6): the shared shape of the signed internal API between
// the communications service (caller) and the CRM (server). Both sides import these constants so
// they agree on the path prefix, the body limit and the key file format.

/** Every signed service -> CRM operation lives under this path (G2 §4.2). Caddy answers 404 publicly. */
export const COMM_INTERNAL_PATH_PREFIX = "/api/internal/communications/";

/** Largest request body the CRM reads before refusing (p1-1 Task P1-1.6: 256 KiB). */
export const COMM_INTERNAL_MAX_BODY_BYTES = 256 * 1024;

/** The ping operation (readiness of the sender; P1 release step 4). */
export const COMM_INTERNAL_PING_PATH = `${COMM_INTERNAL_PATH_PREFIX}ping`;

/**
 * Stable error codes in the CRM's JSON error replies: `{ "error": <code>, "requestId": <id> }`.
 * Every refusal before the signature is proven valid (flag off, not configured, bad/missing/old
 * signature, replay, wrong path, too large) is the same `NOT_FOUND`, so an unauthenticated caller
 * learns nothing; the reason goes only to the CRM log.
 */
export const COMM_INTERNAL_ERROR_CODES = [
  "NOT_FOUND",
  "INVALID_REQUEST",
  "CONTRACT_VERSION_UNSUPPORTED",
  "NONCE_STORE_UNAVAILABLE",
  "INTERNAL_ERROR",
] as const;
export type CommInternalErrorCode = (typeof COMM_INTERNAL_ERROR_CODES)[number];

export type CommSigningKeys = Readonly<{ current: CommSigningKey; previous: CommSigningKey | null }>;

/**
 * Parses the signing-key file shared by the service (`comm_signing_keys`) and the CRM
 * (`crm_comm_signing_keys`): `{"current":{"id","secret"},"previous"?:{"id","secret"}}`. Unknown
 * fields, a key shorter than 32 characters, a bad key id or `previous` equal to `current` give
 * null. Never echoes the text.
 */
export function parseCommSigningKeys(text: string): CommSigningKeys | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== "current" && key !== "previous")) return null;
  const shape = (value: unknown): CommSigningKey | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const entry = value as Record<string, unknown>;
    if (Object.keys(entry).length !== 2 || typeof entry.id !== "string" || typeof entry.secret !== "string") return null;
    const key = { id: entry.id, secret: entry.secret };
    return isUsableCommSigningKey(key) ? key : null;
  };
  const current = shape(record.current);
  if (!current) return null;
  const hasPrevious = record.previous !== undefined && record.previous !== null;
  const previous = hasPrevious ? shape(record.previous) : null;
  if (hasPrevious && !previous) return null;
  if (previous && previous.id === current.id) return null;
  return Object.freeze({ current, previous });
}
