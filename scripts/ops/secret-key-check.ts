/**
 * Phase B B1-3 (spec §19, G5 contract §3.3 and §4.1 step 5): prove the LIVE keys open what a restored
 * backup holds. No key is ever part of a backup set; the weekly restore test
 * (deploy/vps/scripts/backup-restore-test.sh) brings the server's own keys at run time, so a key never
 * appears in a process list, a log or `docker inspect`. Two modes:
 *
 * 1. Keyring (`--canary`, G5 installs). The keyring file is mounted read-only; its path comes from
 *    SECRET_KEYRING_FILE (default /run/secrets/crm_secret_keyring). stdin:
 *      canary <keyId> <ciphertext>     one line per "SecretKeyCheck" row of the restored database
 *      v1:... | v2:<keyId>:...         sampled sealed values
 *    Passes when every keyring key id that has a canary row opens it (verifyKeyCheckRows, the app's
 *    own check), the keyring's `current` key has a row, every sampled v1 value opens through legacyV1,
 *    and every sampled v2 value names a key id in the keyring whose key unwraps its data key. (A v2
 *    payload can't be opened without its purpose and workspace, which only the registry row knows;
 *    the data-key wrap is bound to the key id alone, so unwrapping it proves the key.)
 *    stdout: one JSON line {"ok","mode","current","keyIds","canaryKeyIds","missing","failed",
 *    "canaryWithoutKey","checked","opened","failedSealed","unknownKeyIds"}: key ids, codes and counts only.
 *
 * 2. Legacy (no flag; installs before G5 rollout step 1). stdin: line 1 = the live master key, every
 *    further non-empty line = one "v1:" value. stdout {"ok","checked","opened","failed"}.
 *
 *    A canary row for a key id that is not in the keyring fails the check unless that id is passed as
 *    retired (`--retired=<id>[,<id>...]`, from CRM_SECRET_KEY_RETIRED_IDS in the live .env; G5 review
 *    M9). After a key is removed from the keyring (31 days after the rewrap, SECRET_KEYS.md), list it
 *    as retired for 31 more days: older backup sets still hold its canary row.
 *
 * Exit: 0 passed, 1 a check failed, 2 no key / unreadable keyring / bad input.
 *
 * Run (by backup-restore-test.sh, in the CRM image with no network):
 *   docker run --rm -i --network none -v <host keyring>:/run/secrets/crm_secret_keyring:ro \
 *     -e SECRET_KEYRING_FILE=/run/secrets/crm_secret_keyring <crm image> \
 *     node_modules/.bin/tsx scripts/ops/secret-key-check.ts --canary
 */
import { createDecipheriv } from "crypto";
import { openSecretWithoutRecord, sealedKeyIdOf } from "../../src/lib/server/secret-encryption";
import { verifyKeyCheckRows, type KeyCheckRow } from "../../src/lib/server/secret-key-check";
import { developmentSecretKeyring, KEY_ID_PATTERN, loadSecretKeyringFile, type SecretKeyring } from "../../src/lib/server/secret-keyring";

const DEFAULT_KEYRING_FILE = "/run/secrets/crm_secret_keyring";
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

// Legacy mode: v1 values only (no AAD, so no workspace context is needed); the live key is used as
// the keyring's legacyV1 entry.
export function checkSealedValues(key: string, sealed: string[]) {
  const keyring = developmentSecretKeyring({ MARKETPLACE_SECRET_ENCRYPTION_KEY: key });
  let opened = 0;
  for (const value of sealed) {
    try {
      openSecretWithoutRecord(value, { purpose: "key_check", tenantId: null }, keyring);
      opened++;
    } catch {
      // counted as failed below; the reason (wrong key or tampered) is not printed
    }
  }
  return { checked: sealed.length, opened, failed: sealed.length - opened };
}

/**
 * Unwraps the data key of a v2 value with its key-encryption key, exactly as secret-encryption.ts
 * does before opening the payload (edk = wrapIv(12) || wrapped(32) || wrapTag(16), AES-256-GCM,
 * AAD crm-dek.v2.<keyId>). True when the key opens it. The data key is zeroed and never returned.
 */
export function unwrapsDataKey(value: string, keyring: SecretKeyring): boolean {
  const parts = value.split(":");
  if (parts.length !== 6 || parts[0] !== "v2" || !KEY_ID_PATTERN.test(parts[1])) return false;
  const kek = keyring.keys.get(parts[1]);
  const edkText = parts[2];
  if (!kek || !B64.test(edkText) || edkText.length % 4 !== 0) return false;
  const edk = Buffer.from(edkText, "base64");
  if (edk.length !== 60 || edk.toString("base64") !== edkText) return false;
  let dataKey: Buffer | null = null;
  try {
    const unwrapper = createDecipheriv("aes-256-gcm", kek, edk.subarray(0, 12));
    unwrapper.setAAD(Buffer.from(`crm-dek.v2.${parts[1]}`, "utf8"));
    unwrapper.setAuthTag(edk.subarray(44, 60));
    dataKey = Buffer.concat([unwrapper.update(edk.subarray(12, 44)), unwrapper.final()]);
    return dataKey.length === 32;
  } catch {
    return false;
  } finally {
    dataKey?.fill(0);
  }
}

export type CanaryInput = { rows: KeyCheckRow[]; sealed: string[] };

/** Parses the --canary stdin. Throws "SECRET_KEY_CHECK_INPUT_INVALID" (no content) on a bad line. */
export function parseCanaryInput(input: string): CanaryInput {
  const rows: KeyCheckRow[] = [];
  const sealed: string[] = [];
  for (const raw of input.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (!line) continue;
    const canary = /^canary ([a-z0-9]{2,16}) (v[12]:\S+)$/.exec(line);
    if (canary) rows.push({ keyId: canary[1], ciphertext: canary[2] });
    else if (/^v[12]:\S+$/.test(line)) sealed.push(line);
    else throw new Error("SECRET_KEY_CHECK_INPUT_INVALID");
  }
  return { rows, sealed };
}

/** The keyring check of a restored database: canary rows plus sampled sealed values. */
export function checkCanary(input: CanaryInput, keyring: SecretKeyring, retired: readonly string[] = []) {
  const verdict = verifyKeyCheckRows(input.rows, keyring);
  const keyIds = [...keyring.keys.keys()].sort();
  const known = new Set([...keyIds, ...(keyring.legacyV1 ? ["legacyv1"] : [])]);
  const canaryWithoutKey = [...new Set(input.rows.map(row => row.keyId).filter(id => !known.has(id)))].sort();
  let opened = 0;
  const unknownKeyIds = new Set<string>();
  for (const value of input.sealed) {
    const keyId = sealedKeyIdOf(value);
    if (keyId === "v1") {
      try {
        openSecretWithoutRecord(value, { purpose: "key_check", tenantId: null }, keyring);
        opened++;
      } catch {
        if (!keyring.legacyV1) unknownKeyIds.add("legacyv1");
      }
    } else if (keyId && !keyring.keys.has(keyId)) {
      unknownKeyIds.add(keyId);
    } else if (keyId && unwrapsDataKey(value, keyring)) {
      opened++;
    }
  }
  const currentMissing = verdict.missing.includes(keyring.current);
  const failedSealed = input.sealed.length - opened;
  const unexpectedCanary = canaryWithoutKey.filter(id => !retired.includes(id));
  return {
    ok: verdict.failed.length === 0 && !currentMissing && failedSealed === 0 && unexpectedCanary.length === 0,
    mode: "canary" as const,
    current: keyring.current,
    keyIds,
    canaryKeyIds: verdict.checked,
    missing: verdict.missing,
    currentMissing,
    failed: verdict.failed,
    canaryWithoutKey,
    unexpectedCanary,
    checked: input.sealed.length,
    opened,
    failedSealed,
    unknownKeyIds: [...unknownKeyIds].sort(),
  };
}

/** `--retired=k1,k2`: key ids whose canary rows may remain in a backup (empty list when absent). */
export function parseRetiredIds(argv: string[]): string[] | null {
  const arg = argv.find(value => value.startsWith("--retired="));
  if (!arg) return [];
  const ids = arg.slice("--retired=".length).split(",").filter(Boolean);
  return ids.every(id => KEY_ID_PATTERN.test(id) || id === "legacyv1") ? ids : null;
}

export async function canaryMain(input: string, keyringFile: string, out: (line: string) => void = line => console.log(line), retired: readonly string[] = []) {
  let keyring: SecretKeyring;
  try {
    keyring = loadSecretKeyringFile(keyringFile);
  } catch (error) {
    out(JSON.stringify({ ok: false, mode: "canary", error: (error as { code?: string }).code ?? "SECRET_KEYRING_INVALID" }));
    return 2;
  }
  let parsed: CanaryInput;
  try {
    parsed = parseCanaryInput(input);
  } catch {
    out(JSON.stringify({ ok: false, mode: "canary", error: "SECRET_KEY_CHECK_INPUT_INVALID" }));
    return 2;
  }
  const result = checkCanary(parsed, keyring, retired);
  out(JSON.stringify(result));
  return result.ok ? 0 : 1;
}

export async function main(input: string, out: (line: string) => void = line => console.log(line)) {
  const lines = input.split("\n").map(line => line.replace(/\r$/, ""));
  const key = lines[0] ?? "";
  if (!key) {
    out(JSON.stringify({ ok: false, error: "SECRET_KEY_MISSING" }));
    return 2;
  }
  const result = checkSealedValues(key, lines.slice(1).map(line => line.trim()).filter(Boolean));
  out(JSON.stringify({ ok: result.failed === 0, ...result }));
  return result.failed === 0 ? 0 : 1;
}

async function readStdin() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

if (process.argv[1] && /secret-key-check\.ts$/.test(process.argv[1])) {
  const canary = process.argv.includes("--canary");
  const keyringFile = process.env.SECRET_KEYRING_FILE || DEFAULT_KEYRING_FILE;
  const retired = parseRetiredIds(process.argv);
  if (retired === null) {
    console.log(JSON.stringify({ ok: false, mode: "canary", error: "SECRET_KEY_CHECK_INPUT_INVALID" }));
    process.exitCode = 2;
  } else readStdin().then(input => (canary ? canaryMain(input, keyringFile, undefined, retired) : main(input))).then(
    code => { process.exitCode = code; },
    () => { console.log(JSON.stringify({ ok: false, error: "SECRET_KEY_CHECK_FAILED" })); process.exitCode = 1; },
  );
}
