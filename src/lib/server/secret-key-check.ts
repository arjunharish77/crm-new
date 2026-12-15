import { redactForLog } from "@/lib/log-redaction";
import {
  encryptSecretWith, LEGACY_V1_PREFIX, openSecretWithoutRecord, sealedKeyIdOf, unwrapsWithKeyring, v2PrefixFor, type SecretContext,
} from "@/lib/server/secret-encryption";
import { describeSecretKeyring, getSecretKeyring, LEGACY_V1_KEY_ID, secretWriteFormat, type SecretKeyring } from "@/lib/server/secret-keyring";
import { SECRET_LOCATIONS } from "@/lib/server/secret-locations";

// G5 §3.3: the key-check canary ("SecretKeyCheck", migration 0170). One sealed copy of a fixed,
// public constant per master-key id. In production a key that no longer opens its row (mistyped,
// regenerated, or the wrong keyring for this database) stops the process before anything is
// written under it. Errors name key ids only.
//
// Review fix round (G5_CORE_REPORT.md):
// - A keyring whose `current` key has no row while the table holds rows for key ids the keyring
//   doesn't have is the wrong keyring for this database (for example a fresh keyring-init on a new
//   host restored from a backup): it is refused, and nothing is created (SECRET_KEYRING_FOREIGN).
// - The legacy key's row ("legacyv1") is created only after a sampled stored v1 value opens with
//   it, so a mistyped legacyV1 can never be locked in. If v1 values exist and none opens, the check
//   fails (SECRET_LEGACY_KEY_MISMATCH).
// - A wrong or stale canary row is fixed with scripts/secrets-keycheck.ts (replace / retire), which
//   first proves the key against stored data. No manual DELETE.

export const KEY_CHECK_PLAINTEXT = "crm-secret-key-check:v2";
const CONTEXT: SecretContext = { purpose: "key_check", tenantId: null, ref: null };
const SAMPLE_PER_LOCATION = 5;

type Client = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> };
type Run = (text: string, values?: unknown[]) => Promise<any[]>;
export type KeyCheckRow = { keyId: string; ciphertext: string };
export type KeyCheckFailure = { keyId: string; code: string };
export type KeyCheckResult = {
  checked: string[];
  created: string[];
  missing: string[];
  failed: KeyCheckFailure[];
  /** Canary rows for key ids the keyring doesn't have (retired keys, or the wrong keyring). */
  foreign: string[];
  /** Legacy key: row checked, row created after a sampled v1 value opened, no v1 data, or not checked. */
  legacy: "checked" | "created" | "no-v1-data" | "none";
};

function v2KeyIds(keyring: SecretKeyring) {
  return [...keyring.keys.keys()].sort();
}

function keyIdsOf(keyring: SecretKeyring) {
  return [...v2KeyIds(keyring), ...(keyring.legacyV1 ? [LEGACY_V1_KEY_ID] : [])];
}

function sealFor(keyId: string, keyring: SecretKeyring) {
  if (keyId === LEGACY_V1_KEY_ID) return encryptSecretWith(KEY_CHECK_PLAINTEXT, CONTEXT, keyring, "v1");
  return encryptSecretWith(KEY_CHECK_PLAINTEXT, CONTEXT, { ...keyring, current: keyId }, "v2");
}

function runner(client?: Client): Run {
  return client
    ? (text, values = []) => client.query(text, values).then(result => result.rows)
    : async (text, values = []) => (await import("@/lib/db/query")).queryAsSystem(text, values);
}

const quote = (name: string) => `"${name.replace(/"/g, "")}"`;

/**
 * Up to `perLocation` stored values per registered scalar / json-field / json-envelope location that
 * start with `prefix` (values only, kept in memory; never printed). Used to prove a key against data.
 */
export async function sampleStoredSealedValues(prefix: string, options: { client?: Client; perLocation?: number } = {}): Promise<string[]> {
  const run = runner(options.client);
  const limit = Math.min(Math.max(options.perLocation ?? SAMPLE_PER_LOCATION, 1), 100);
  const values: string[] = [];
  for (const location of SECRET_LOCATIONS) {
    if (location.rewrap === false) continue;
    const where = location.where ? ` and ${location.where}` : "";
    const expressions: string[] = [];
    for (const column of location.columns) {
      if (location.shape.kind === "scalar") expressions.push(quote(column));
      else if (location.shape.kind === "json-envelope") expressions.push(`${quote(column)}->>'__enc'`);
      else if (location.shape.kind === "json-field") for (const field of location.shape.fields) expressions.push(`${quote(column)}->>'${field.replace(/'/g, "")}'`);
    }
    for (const expression of expressions) {
      const rows = await run(`select ${expression} as value from ${quote(location.table)} where ${expression} like $1${where} limit ${limit}`, [`${prefix}%`]);
      for (const row of rows) if (typeof row.value === "string") values.push(row.value);
    }
  }
  return values;
}

/** Pure check of canary rows against a keyring (the restore test uses this on a restored database). */
export function verifyKeyCheckRows(rows: KeyCheckRow[], keyring: SecretKeyring): KeyCheckResult {
  const byId = new Map(rows.map(row => [row.keyId, row.ciphertext]));
  const known = new Set(keyIdsOf(keyring));
  const result: KeyCheckResult = {
    checked: [], created: [], missing: [], failed: [],
    foreign: [...new Set(rows.map(row => row.keyId).filter(id => !known.has(id) && id !== LEGACY_V1_KEY_ID))].sort(),
    legacy: "none",
  };
  for (const keyId of keyIdsOf(keyring)) {
    const ciphertext = byId.get(keyId);
    if (!ciphertext) { result.missing.push(keyId); continue; }
    const expectedId = keyId === LEGACY_V1_KEY_ID ? "v1" : keyId;
    try {
      if (sealedKeyIdOf(ciphertext) !== expectedId) throw new Error("SECRET_KEY_CHECK_MISMATCH");
      if (openSecretWithoutRecord(ciphertext, CONTEXT, keyring) !== KEY_CHECK_PLAINTEXT) throw new Error("SECRET_KEY_CHECK_MISMATCH");
      result.checked.push(keyId);
      if (keyId === LEGACY_V1_KEY_ID) result.legacy = "checked";
    } catch (error) {
      result.failed.push({ keyId, code: (error as { code?: string }).code ?? "SECRET_KEY_CHECK_MISMATCH" });
    }
  }
  return result;
}

/** True when the keyring's `current` key has no canary row but rows exist for keys it doesn't have. */
export function isForeignKeyring(rows: KeyCheckRow[], keyring: SecretKeyring) {
  const ids = new Set(rows.map(row => row.keyId));
  const known = new Set(v2KeyIds(keyring));
  return !ids.has(keyring.current) && [...ids].some(id => id !== LEGACY_V1_KEY_ID && !known.has(id));
}

/** Proves the legacy key against stored v1 data: "opens", "fails" (v1 data, none opens) or "no-data". */
export async function proveLegacyKey(keyring: SecretKeyring, client?: Client): Promise<"opens" | "fails" | "no-data"> {
  if (!keyring.legacyV1) return "no-data";
  const samples = await sampleStoredSealedValues(LEGACY_V1_PREFIX, { client });
  if (!samples.length) return "no-data";
  for (const value of samples) {
    try {
      openSecretWithoutRecord(value, CONTEXT, keyring); // v1 has no AAD: any registered context opens it
      return "opens";
    } catch {
      // try the next sample
    }
  }
  return "fails";
}

/**
 * Creates the canary for keyring keys that have none (refusing a foreign keyring, and creating the
 * legacy row only after stored v1 data proves the legacy key), then verifies every key.
 * `client` defaults to the owner pool. Never throws for a mismatch: the caller decides.
 */
export async function ensureSecretKeyChecks(options: { client?: Client; keyring?: SecretKeyring; create?: boolean } = {}): Promise<KeyCheckResult> {
  const keyring = options.keyring ?? getSecretKeyring();
  const run = runner(options.client);
  const read = async () => (await run(`select "keyId", ciphertext from "SecretKeyCheck" order by "keyId"`)) as KeyCheckRow[];
  let rows = await read();
  if (isForeignKeyring(rows, keyring)) {
    const verdict = verifyKeyCheckRows(rows, keyring);
    return { ...verdict, failed: [...verdict.failed, { keyId: keyring.current, code: "SECRET_KEYRING_FOREIGN" }] };
  }
  const created: string[] = [];
  let legacyNote: KeyCheckResult["legacy"] | null = null;
  const legacyFailure: KeyCheckFailure[] = [];
  if (options.create !== false) {
    const present = new Set(rows.map(row => row.keyId));
    const toCreate = v2KeyIds(keyring).filter(id => !present.has(id));
    if (keyring.legacyV1 && !present.has(LEGACY_V1_KEY_ID)) {
      const proof = await proveLegacyKey(keyring, options.client);
      if (proof === "opens") toCreate.push(LEGACY_V1_KEY_ID);
      else if (proof === "fails") legacyFailure.push({ keyId: LEGACY_V1_KEY_ID, code: "SECRET_LEGACY_KEY_MISMATCH" });
      else legacyNote = "no-v1-data";
    }
    for (const keyId of toCreate) {
      const inserted = await run(`insert into "SecretKeyCheck" ("keyId", ciphertext) values ($1, $2) on conflict ("keyId") do nothing returning "keyId"`, [keyId, sealFor(keyId, keyring)]);
      if (inserted.length) created.push(keyId);
    }
    if (created.length) rows = await read();
  }
  const verdict = verifyKeyCheckRows(rows, keyring);
  // A legacy key with no row and no v1 data to prove it is not a failure: there is nothing to read.
  const missing = legacyNote ? verdict.missing.filter(id => id !== LEGACY_V1_KEY_ID) : verdict.missing;
  return {
    ...verdict, missing, created, failed: [...verdict.failed, ...legacyFailure],
    legacy: created.includes(LEGACY_V1_KEY_ID) ? "created" : legacyNote ?? verdict.legacy,
  };
}

/**
 * Replaces the canary row of a key that stored data proves correct (scripts/secrets-keycheck.ts).
 * v2 key: at least one stored value names it and every sampled one unwraps with it. Legacy key:
 * a sampled stored v1 value opens. Otherwise refuses with SECRET_KEY_NOT_PROVEN.
 */
export async function replaceKeyCheckRow(keyId: string, options: { client: Client; keyring?: SecretKeyring }) {
  const keyring = options.keyring ?? getSecretKeyring();
  if (keyId === LEGACY_V1_KEY_ID) {
    if ((await proveLegacyKey(keyring, options.client)) !== "opens") throw new Error("SECRET_KEY_NOT_PROVEN");
  } else {
    if (!keyring.keys.has(keyId)) throw new Error("SECRET_KEY_NOT_IN_KEYRING");
    const samples = await sampleStoredSealedValues(v2PrefixFor(keyId), { client: options.client });
    if (!samples.length || !samples.every(value => unwrapsWithKeyring(value, keyring))) throw new Error("SECRET_KEY_NOT_PROVEN");
  }
  await options.client.query(`delete from "SecretKeyCheck" where "keyId" = $1`, [keyId]);
  await options.client.query(`insert into "SecretKeyCheck" ("keyId", ciphertext) values ($1, $2)`, [keyId, sealFor(keyId, keyring)]);
}

async function platformAudit(action: string, metadata: Record<string, unknown>) {
  const { recordPlatformAuditBestEffort } = await import("@/lib/server/platform-audit");
  await recordPlatformAuditBestEffort({
    actor: { kind: "SYSTEM", job: "secret-keyring" }, action, channel: "JOB", outcome: action === "SECRET_KEY_CHECK_FAILED" ? "FAILED" : "SUCCEEDED",
    target: { type: "SECRET_KEYRING", id: null }, metadata,
  });
}

const log = (level: "info" | "warn" | "error" | "fatal", msg: string, fields: Record<string, unknown>) =>
  (level === "info" ? console.log : level === "warn" ? console.warn : console.error)(JSON.stringify(redactForLog({ ts: new Date().toISOString(), level, msg, ...fields })));

/**
 * Start-up check for web and worker (§3.3).
 * - Production: a keyring error, a canary a key can't open, a foreign keyring or a legacy key that
 *   no stored v1 value opens stops the process. Start-up WAITS for the first successful check: a
 *   database that isn't reachable or migrated yet is retried every `retryMs` (default 5 s) for up
 *   to SECRET_KEY_CHECK_STARTUP_TIMEOUT_MS (default 120 s), then the process exits (review M5).
 *   Nothing is served before the keyring is proven.
 * - Outside production problems only warn, and an unreachable database is retried in the background.
 */
export async function enforceSecretKeyringAtStartup(processName: "web" | "worker", options: { exit?: (code: number) => void; retryMs?: number; timeoutMs?: number } = {}): Promise<void> {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const production = process.env.NODE_ENV === "production";
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let keyring: SecretKeyring;
  try {
    keyring = getSecretKeyring();
    secretWriteFormat();
  } catch (error) {
    const code = (error as { code?: string }).code ?? "SECRET_KEYRING_INVALID";
    log(production ? "fatal" : "warn", "SECRET_KEYRING_INVALID", { process: processName, code, detail: error instanceof Error ? redactForLog(error.message).slice(0, 200) : null });
    if (production) exit(1);
    return;
  }
  if (production && secretWriteFormat() === "v1" && !keyring.legacyV1) {
    log("fatal", "SECRET_KEYRING_INVALID", { process: processName, code: "SECRET_WRITE_FORMAT_NEEDS_LEGACY", detail: "SECRET_WRITE_FORMAT=v1 needs legacyV1 in the keyring; set SECRET_WRITE_FORMAT=v2" });
    exit(1);
    return;
  }
  if (production && keyring.source === "file" && process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY) {
    log("warn", "SECRET_KEYRING_ENV_KEY_PRESENT", { process: processName, detail: "MARKETPLACE_SECRET_ENCRYPTION_KEY is ignored when the keyring file is used; remove it from the env file after the rewrap (G5 rollout step 4)" });
  }
  const summary = { process: processName, ...describeSecretKeyring(keyring), writeFormat: secretWriteFormat() };
  const attempt = async (): Promise<"done" | "failed" | "retry"> => {
    let result: KeyCheckResult;
    try {
      result = await ensureSecretKeyChecks({ keyring });
    } catch (error) {
      log(production ? "error" : "warn", "SECRET_KEY_CHECK_DEFERRED", { process: processName, error: error instanceof Error ? redactForLog(error.message).slice(0, 160) : "unknown" });
      return "retry";
    }
    if (result.failed.length) {
      log(production ? "fatal" : "warn", "SECRET_KEY_CHECK_FAILED", { process: processName, failed: result.failed, foreign: result.foreign, help: "scripts/secrets-keycheck.ts status (docs/runbooks/SECRET_KEYS.md)" });
      await platformAudit("SECRET_KEY_CHECK_FAILED", { process: processName, failed: result.failed, foreign: result.foreign });
      if (production) exit(1);
      return "failed";
    }
    if (result.created.length) await platformAudit("SECRET_KEY_CHECK_CREATED", { process: processName, created: result.created });
    await platformAudit("SECRET_KEYRING_LOADED", { ...summary, legacy: result.legacy });
    log("info", "SECRET_KEYRING_LOADED", { ...summary, checked: result.checked, created: result.created, foreign: result.foreign, legacy: result.legacy });
    return "done";
  };
  const retryMs = options.retryMs ?? (production ? 5_000 : 30_000);
  if ((await attempt()) !== "retry") return;
  if (production) {
    const configured = Number(process.env.SECRET_KEY_CHECK_STARTUP_TIMEOUT_MS);
    const deadline = Date.now() + (options.timeoutMs ?? (configured > 0 ? configured : 120_000));
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, retryMs));
      const state = await attempt();
      if (state !== "retry") return;
    }
    log("fatal", "SECRET_KEY_CHECK_TIMEOUT", { process: processName, detail: "the key-check canary could not be verified before the start-up deadline" });
    exit(1);
    return;
  }
  const timer = setInterval(() => {
    void attempt().then(state => { if (state !== "retry") clearInterval(timer); }, () => undefined);
  }, retryMs);
  timer.unref?.();
}
