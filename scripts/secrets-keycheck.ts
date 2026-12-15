/**
 * G5 key-check canary ("SecretKeyCheck") status and supported recovery (review fix round). Never
 * prints a key, a value or a ciphertext: key ids and codes only. Every change first proves the key
 * against stored data and writes a platform audit row. Use instead of any manual DELETE.
 *
 *   npx tsx scripts/secrets-keycheck.ts status
 *     The start-up verdict without creating anything: checked / missing / failed key ids, canary rows
 *     for key ids not in the keyring ("foreign"), and whether this keyring is foreign to the database.
 *   npx tsx scripts/secrets-keycheck.ts replace <keyId> [--confirm]
 *     Rewrites the canary row of a key that stored data proves correct: every sampled stored v2 value
 *     under <keyId> unwraps with the keyring's key (or, for "legacyv1", a sampled stored v1 value
 *     opens). For a canary created under a wrong key before this check existed.
 *   npx tsx scripts/secrets-keycheck.ts retire <keyId> [--confirm]
 *     Removes the canary row of a key no longer in the keyring, only when a full rewrap dry run finds
 *     no stored value under it. Keep listing it as retired for the restore test for 31 days
 *     (SECRET_KEY_RETIRED_IDS, see docs/runbooks/SECRET_KEYS.md).
 * Without --confirm, replace and retire only report what they would do.
 * Production (VPS): docker compose exec worker node_modules/.bin/tsx scripts/secrets-keycheck.ts status
 */
import { createRequire } from "module";
import { getPool } from "../src/lib/db/pool";
import { getSecretKeyring, LEGACY_V1_KEY_ID } from "../src/lib/server/secret-keyring";
import { ensureSecretKeyChecks, isForeignKeyring, replaceKeyCheckRow, type KeyCheckRow } from "../src/lib/server/secret-key-check";
import { rewrapSecrets } from "../src/lib/server/secret-rewrap";

async function audit(action: "SECRET_KEY_CHECK_REPLACED" | "SECRET_KEY_CHECK_RETIRED", keyId: string) {
  const { writePlatformAuditStandalone } = await import("../src/lib/server/platform-audit");
  await writePlatformAuditStandalone({ actor: { kind: "SYSTEM", job: "secret-keyring" }, action, channel: "CLI", target: { type: "SECRET_KEYRING", id: keyId }, metadata: { keyId } });
}

export async function keycheckStatus() {
  const keyring = getSecretKeyring();
  const rows = (await getPool().query<KeyCheckRow>(`select "keyId", ciphertext from "SecretKeyCheck" order by "keyId"`)).rows;
  const result = await ensureSecretKeyChecks({ keyring, create: false });
  return { current: keyring.current, keyIds: [...keyring.keys.keys()].sort(), legacyV1: !!keyring.legacyV1, foreignKeyring: isForeignKeyring(rows, keyring), ...result };
}

export async function keycheckReplace(keyId: string, confirm: boolean) {
  if (!confirm) return { keyId, wouldReplace: true, note: "add --confirm to replace (the key is proven against stored data first)" };
  const client = await getPool().connect();
  try {
    await client.query("begin");
    await replaceKeyCheckRow(keyId, { client });
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  await audit("SECRET_KEY_CHECK_REPLACED", keyId);
  return { keyId, replaced: true };
}

export async function keycheckRetire(keyId: string, confirm: boolean) {
  const keyring = getSecretKeyring();
  if (keyring.keys.has(keyId) || (keyId === LEGACY_V1_KEY_ID && keyring.legacyV1)) throw new Error("SECRET_KEY_STILL_IN_KEYRING");
  const report = await rewrapSecrets({ dryRun: true, audit: false, pauseMs: 0, allowAnyFormat: true });
  const state = keyId === LEGACY_V1_KEY_ID ? "v1" : keyId;
  const remaining = report.entries.reduce((total, entry) => total + (entry.values[state] ?? 0), 0);
  if (remaining) throw new Error(`SECRET_KEY_STILL_USED: ${remaining} stored value(s) still use ${keyId}; rewrap them first`);
  if (!confirm) return { keyId, wouldRetire: true, note: "add --confirm to remove its canary row" };
  await getPool().query(`delete from "SecretKeyCheck" where "keyId" = $1`, [keyId]);
  await audit("SECRET_KEY_CHECK_RETIRED", keyId);
  return { keyId, retired: true };
}

export async function runKeycheckCli(argv: string[]) {
  createRequire(import.meta.url)("./db-utils.js");
  const [command, keyId] = argv.filter(arg => !arg.startsWith("--"));
  const confirm = argv.includes("--confirm");
  try {
    if (command === "status") {
      const status = await keycheckStatus();
      console.log(JSON.stringify(status, null, 2));
      return status.failed.length || status.foreignKeyring ? 1 : 0;
    }
    if ((command === "replace" || command === "retire") && keyId && /^[a-z0-9]{2,16}$/.test(keyId)) {
      console.log(JSON.stringify(command === "replace" ? await keycheckReplace(keyId, confirm) : await keycheckRetire(keyId, confirm)));
      return 0;
    }
    console.error("Usage: secrets-keycheck.ts status | replace <keyId> [--confirm] | retire <keyId> [--confirm]");
    return 2;
  } finally {
    await getPool().end().catch(() => undefined);
  }
}

if (process.argv[1] && /secrets-keycheck\.ts$/.test(process.argv[1])) {
  runKeycheckCli(process.argv.slice(2)).then(
    code => process.exit(code),
    error => { console.error(error instanceof Error ? error.message.slice(0, 300) : "SECRET_KEYCHECK_FAILED"); process.exit(1); },
  );
}
