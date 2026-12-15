import { createHash, createHmac } from "crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "fs";

// G5 (G5_CREDENTIAL_CONTRACT.md §3.3, owner decision Q1 = A): the master keys live in a protected
// keyring file, never in a backup set and, after rollout step 4, no longer in the env file.
//
//   {"current":"k202612","keys":{"k202612":{"key":"<base64 of 32 random bytes>","created":"2026-12-20"}},
//    "legacyV1":"<the old MARKETPLACE_SECRET_ENCRYPTION_KEY value, removed 31 days after the rewrap>"}
//
// SECRET_KEYRING_FILE names the file (/run/secrets/crm_secret_keyring in the containers).
// Production refuses to run without a valid file. Outside production, with no file, an in-memory
// keyring is derived from MARKETPLACE_SECRET_ENCRYPTION_KEY / JWT_SECRET (legacyV1 plus a derived
// test key), so development and CI keep working with no new setting.
//
// Errors name a key id or a rule, never file content or key material.

export const KEY_ID_PATTERN = /^[a-z0-9]{2,16}$/;
/** Reserved id for the legacy v1 key in the key-check canary; never a v2 key id. */
export const LEGACY_V1_KEY_ID = "legacyv1";
const DEV_KEY_ID = "devkey";

export type SecretKeyring = {
  current: string;
  keys: ReadonlyMap<string, Buffer>;
  /** SHA-256 of the old MARKETPLACE_SECRET_ENCRYPTION_KEY: reads v1 values while present. */
  legacyV1: Buffer | null;
  source: "file" | "development" | "explicit";
};

export class SecretKeyringError extends Error {
  readonly code: string;
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "SecretKeyringError";
    this.code = code;
  }
}

function legacyKey(value: string) {
  return createHash("sha256").update(value).digest();
}

function decodeKey(id: string, value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new SecretKeyringError("SECRET_KEYRING_KEY_INVALID", `key ${id} is not base64`);
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 32) throw new SecretKeyringError("SECRET_KEYRING_KEY_INVALID", `key ${id} must be exactly 32 bytes`);
  return bytes;
}

/** Validates keyring JSON text. Never echoes the text in an error. */
export function parseSecretKeyring(text: string, source: SecretKeyring["source"] = "file"): SecretKeyring {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SecretKeyringError("SECRET_KEYRING_INVALID_JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SecretKeyringError("SECRET_KEYRING_INVALID_JSON");
  const body = parsed as { current?: unknown; keys?: unknown; legacyV1?: unknown };
  if (!body.keys || typeof body.keys !== "object" || Array.isArray(body.keys)) throw new SecretKeyringError("SECRET_KEYRING_KEYS_MISSING");
  const keys = new Map<string, Buffer>();
  for (const [id, entry] of Object.entries(body.keys as Record<string, unknown>)) {
    if (!KEY_ID_PATTERN.test(id) || id === LEGACY_V1_KEY_ID) throw new SecretKeyringError("SECRET_KEYRING_KEY_ID_INVALID", "key ids are 2-16 lowercase letters or digits");
    const key = entry && typeof entry === "object" ? (entry as { key?: unknown }).key : undefined;
    keys.set(id, decodeKey(id, key));
  }
  if (typeof body.current !== "string" || !keys.has(body.current)) throw new SecretKeyringError("SECRET_KEYRING_CURRENT_MISSING", "current must name a key in keys");
  let legacyV1: Buffer | null = null;
  if (body.legacyV1 !== undefined && body.legacyV1 !== null) {
    if (typeof body.legacyV1 !== "string" || body.legacyV1.length < 32) throw new SecretKeyringError("SECRET_KEYRING_LEGACY_INVALID", "legacyV1 must be the old key text (at least 32 characters)");
    legacyV1 = legacyKey(body.legacyV1);
  }
  return { current: body.current, keys, legacyV1, source };
}

/** Reads and checks the file: present, readable, a regular file, not group/world readable. */
export function loadSecretKeyringFile(path: string): SecretKeyring {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    throw new SecretKeyringError("SECRET_KEYRING_UNREADABLE", "the keyring file is missing or unreadable");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new SecretKeyringError("SECRET_KEYRING_UNREADABLE", "the keyring path is not a file");
    if ((stat.mode & 0o077) !== 0) throw new SecretKeyringError("SECRET_KEYRING_MODE_UNSAFE", "the keyring file must not be readable by group or others (mode 0400)");
    return parseSecretKeyring(readFileSync(fd, "utf8"), "file");
  } finally {
    closeSync(fd);
  }
}

/** Development/CI only: legacyV1 from the env key, plus a key derived from it as `current`. */
export function developmentSecretKeyring(env: Record<string, string | undefined> = process.env): SecretKeyring {
  const source = env.MARKETPLACE_SECRET_ENCRYPTION_KEY || env.JWT_SECRET;
  if (!source) throw new SecretKeyringError("SECRET_KEYRING_MISSING", "set SECRET_KEYRING_FILE, or MARKETPLACE_SECRET_ENCRYPTION_KEY / JWT_SECRET outside production");
  const derived = createHmac("sha256", source).update("crm-secret.development-keyring.v2").digest();
  return { current: DEV_KEY_ID, keys: new Map([[DEV_KEY_ID, derived]]), legacyV1: legacyKey(source), source: "development" };
}

let override: SecretKeyring | null = null;
let cached: { signature: string; keyring: SecretKeyring } | null = null;

function signature(env: Record<string, string | undefined>) {
  const digest = (value: string | undefined) => (value ? createHash("sha256").update(value).digest("hex").slice(0, 16) : "-");
  return [env.NODE_ENV ?? "", env.SECRET_KEYRING_FILE ?? "", digest(env.MARKETPLACE_SECRET_ENCRYPTION_KEY), digest(env.JWT_SECRET)].join("|");
}

/**
 * The process keyring. The file is read once per path (a key change needs a restart, which is
 * what the rotation runbook does). Production without SECRET_KEYRING_FILE refuses.
 */
export function getSecretKeyring(): SecretKeyring {
  if (override) return override;
  const env = process.env;
  const sig = signature(env);
  if (cached?.signature === sig) return cached.keyring;
  let keyring: SecretKeyring;
  if (env.SECRET_KEYRING_FILE) keyring = loadSecretKeyringFile(env.SECRET_KEYRING_FILE);
  else if (env.NODE_ENV === "production") throw new SecretKeyringError("SECRET_KEYRING_MISSING", "SECRET_KEYRING_FILE is required in production");
  else keyring = developmentSecretKeyring(env);
  cached = { signature: sig, keyring };
  return keyring;
}

/** Runs `work` with an explicit keyring (ops checks, the native harness, tests). Synchronous only. */
export function withSecretKeyring<T>(keyring: SecretKeyring, work: () => T): T {
  const previous = override;
  override = keyring;
  try {
    const result = work();
    if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("withSecretKeyring takes synchronous work only");
    return result;
  } finally {
    override = previous;
  }
}

/** Sets (or clears with null) a process-wide keyring. For harnesses and tests only. */
export function setSecretKeyringForProcess(keyring: SecretKeyring | null) {
  override = keyring;
  cached = null;
}

/** A keyring from explicit parts (tests, the native harness, the ops restore check). */
export function explicitSecretKeyring(input: { current: string; keys: Record<string, Buffer>; legacyV1?: string | null }): SecretKeyring {
  const keys = new Map<string, Buffer>();
  for (const [id, key] of Object.entries(input.keys)) {
    if (!KEY_ID_PATTERN.test(id) || id === LEGACY_V1_KEY_ID) throw new SecretKeyringError("SECRET_KEYRING_KEY_ID_INVALID");
    if (key.length !== 32) throw new SecretKeyringError("SECRET_KEYRING_KEY_INVALID", `key ${id} must be exactly 32 bytes`);
    keys.set(id, key);
  }
  if (!keys.has(input.current)) throw new SecretKeyringError("SECRET_KEYRING_CURRENT_MISSING");
  return { current: input.current, keys, legacyV1: input.legacyV1 ? legacyKey(input.legacyV1) : null, source: "explicit" };
}

/** Key ids and flags only, for logs and audit rows. Never key material. */
export function describeSecretKeyring(keyring: SecretKeyring) {
  return { current: keyring.current, keyIds: [...keyring.keys.keys()].sort(), legacyV1: !!keyring.legacyV1, source: keyring.source };
}

export type SecretWriteFormat = "v1" | "v2";

/** SECRET_WRITE_FORMAT: v1 (default, rollout step 1) or v2 (step 2 onwards). Anything else refuses. */
export function secretWriteFormat(env: Record<string, string | undefined> = process.env): SecretWriteFormat {
  const value = (env.SECRET_WRITE_FORMAT ?? "").trim().toLowerCase();
  if (!value || value === "v1") return "v1";
  if (value === "v2") return "v2";
  throw new SecretKeyringError("SECRET_WRITE_FORMAT_INVALID", "SECRET_WRITE_FORMAT must be v1 or v2");
}
