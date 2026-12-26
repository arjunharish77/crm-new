import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fakeVps, type FakeVps } from "./helpers/shell-stubs";
import { canaryCiphertext, newKey, sealedValue, writeKeyringFile, type KeyringFixture } from "./helpers/keyring-fixtures";

// Phase B B1-3 (OPS-1): the weekly restore test, from a copy pulled FROM the bucket into a throwaway
// PostgreSQL. Docker, age and curl are stubs; tar is the real host tool.
const SCRIPT = "deploy/vps/scripts/backup-restore-test.sh";
const LIVE_KEY = "live-master-key-0123456789abcdef0123456789";
const ENV_FILE = `POSTGRES_DB=crm\nPOSTGRES_USER=crm_app\nCRM_IMAGE=ghcr.io/example/crm\nCRM_VERSION=sha-1a2b3c4\nMARKETPLACE_SECRET_ENCRYPTION_KEY=${LIVE_KEY}\n`;
const COMPOSE = "services:\n  postgres:\n    image: postgres:16-alpine\n";
const SEALED = "v1:aXYxMjM0NTY3ODkw:dGFnMTIzNDU2Nzg5MDEy:ZGF0YQ==";
const PLAINTEXT = /\.(dump|sql|tar\.gz|part|list)$|(^|\/)env$/;
const REPO = process.cwd();
const NODE_DIR = dirname(process.execPath);

type Opts = {
  latest?: string; getExit?: number; ageExit?: number; pgRestoreExit?: number; keyCheckExit?: number;
  dbLatestMigration?: string; envBody?: string; storageKeys?: string; prefix?: string;
  /** G5: live .env lines (default: ENV_FILE). */
  liveEnv?: string;
  /** G5: the keyring file (when set, the docker stub runs the REAL scripts/ops/secret-key-check.ts). */
  keyring?: { path: string };
  /** G5: "<keyId> <ciphertext>" rows the restored SecretKeyCheck returns. */
  canaryRows?: string[];
  /** Sampled sealed values the restored database returns (default: one v1 value). */
  sealed?: string[];
};

function manifest(prefix: string, fileCount: number) {
  return `{
  "format": 1,
  "createdAt": "2026-12-13T21:30:00Z",
  "label": "daily",
  "prefix": "${prefix}",
  "crmVersion": "sha-1a2b3c4",
  "postgresServerVersion": "16.4",
  "latestMigration": "0168_telephony_disposition_push.sql",
  "fileStorageDriver": "local",
  "fileCount": ${fileCount},
  "crmDatabase": "crm",
  "unnatividyaDatabase": null,
  "ageRecipient": "age1test",
  "envRemovedKeys": ["MARKETPLACE_SECRET_ENCRYPTION_KEY", "FILE_DOWNLOAD_SIGNING_SECRET"],
  "files": [
    {"name": "crm.dump.age", "bytes": 4, "sha256": "x"}
  ]
}
`;
}

// The "downloaded" set: the age stub decrypts by copying, so *.age files hold the plaintext.
function makeFixture(vps: FakeVps, opts: Opts) {
  const fixture = join(vps.root, "fixture");
  const files = join(vps.root, "files");
  mkdirSync(join(files, "invoices/t1"), { recursive: true });
  writeFileSync(join(files, "invoices/t1/a.pdf"), "pdf");
  mkdirSync(fixture);
  execFileSync("tar", ["-czf", join(fixture, "files.tar.gz.age"), "-C", files, "."]);
  const count = execFileSync("tar", ["-tzf", join(fixture, "files.tar.gz.age")], { encoding: "utf8" }).split("\n").filter(Boolean).length;
  writeFileSync(join(fixture, "globals.sql.age"), "-- roles\n");
  writeFileSync(join(fixture, "crm.dump.age"), "FAKE");
  writeFileSync(join(fixture, "env.age"), opts.envBody ?? "# MARKETPLACE_SECRET_ENCRYPTION_KEY=<removed: restore from the offline copy>\nPOSTGRES_PASSWORD=pg-password\nJWT_SECRET=jwt\n");
  writeFileSync(join(fixture, "manifest.json"), manifest(opts.prefix ?? "daily/20261213T213000Z", count));
  return fixture;
}

function setup(opts: Opts = {}) {
  const identity = "AGE-SECRET-KEY-1TEST";
  const vps = fakeVps([SCRIPT, "deploy/vps/scripts/keyring_tool.py"], {
    ".env": opts.liveEnv ?? ENV_FILE,
    ".env.backup": "RESTORE_HEARTBEAT_URL=https://hc.example/restore\nBACKUP_AGE_IDENTITY_FILE=__ID__\n",
    "docker-compose.yml": COMPOSE,
  });
  const idFile = join(vps.root, "backup.agekey");
  writeFileSync(idFile, identity);
  writeFileSync(join(vps.vps, ".env.backup"), readFileSync(join(vps.vps, ".env.backup"), "utf8").replace("__ID__", idFile));
  const fixture = makeFixture(vps, opts);
  vps.stub("docker", `
VPS='${vps.vps}'
ROOT='${vps.root}'
args="$*"
last=""; for a in "$@"; do last="$a"; done
case "$args" in
  *"backup-s3.ts latest"*) echo "${opts.latest ?? "daily/20261213T213000Z"}" ;;
  *"backup-s3.ts get-set"*)
    [ ${opts.getExit ?? 0} = 0 ] || exit ${opts.getExit ?? 0}
    cp '${fixture}'/* "$VPS/backups/\${last#/backups/}/" ;;
  *"secret-key-check"*)
    cat > "$ROOT/keycheck.stdin"
    ${opts.keyring ? `host=""; mode=""; retired=""
    for a in "$@"; do
      case "$a" in *:/run/secrets/crm_secret_keyring:ro) host="\${a%:/run/secrets/crm_secret_keyring:ro}" ;; --canary) mode=--canary ;; --retired=*) retired="$a" ;; esac
    done
    cd '${REPO}' && PATH='${NODE_DIR}':"$PATH" SECRET_KEYRING_FILE="$host" node_modules/.bin/tsx scripts/ops/secret-key-check.ts $mode \${retired:-} < "$ROOT/keycheck.stdin"
    exit $?` : `echo '{"ok":true,"checked":1,"opened":1,"failed":0}'; exit ${opts.keyCheckExit ?? 0}`} ;;
  *SecretKeyCheck*) printf '%s\n' ${(opts.canaryRows ?? []).map((row) => `'canary ${row}'`).join(" ")} ;;
  "run -d "*) echo "c0ffee" ;;
  *pg_isready*) exit 0 ;;
  "cp "*) exit 0 ;;
  *pg_restore*) exit ${opts.pgRestoreExit ?? 0} ;;
  *"-f /tmp/globals.sql"*) exit 0 ;;
  *sealed_samples*) echo "CREATE FUNCTION"; printf '%s\n' ${(opts.sealed ?? [SEALED]).map((value) => `'${value}'`).join(" ")} ;;
  *"order by id desc"*) echo "${opts.dbLatestMigration ?? "0168_telephony_disposition_push.sql"}" ;;
  *FileObject*) printf '%b' '${opts.storageKeys ?? "invoices/t1/a.pdf\\n"}' ;;
  *count*) echo 3 ;;
  "stats "*) echo "312MiB / 2GiB" ;;
  "rm -f "*) exit 0 ;;
esac
exit 0`);
  vps.stub("age", `
prev=""; out=""; last=""
for a in "$@"; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; last="$a"; done
cp "$last" "$out"
exit ${opts.ageExit ?? 0}`);
  vps.stub("curl");
  return vps;
}

function restoreFiles(vps: FakeVps) {
  const dir = join(vps.vps, "backups/restore-test");
  return existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : [];
}

// Shell-stub tests start many processes; under load the 5 s default times out (as in
// tests/aws-p1-event-pipeline-scripts.test.ts).
describe("backup-restore-test.sh (OPS-1)", { timeout: 30_000 }, () => {
  it("restores the newest set from the bucket into a no-network throwaway server, checks it, cleans up", () => {
    const vps = setup();
    const result = vps.run("backup-restore-test.sh", []);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const calls = vps.calls();
    const at = (needle: string) => calls.findIndex((call) => call.includes(needle));
    expect(calls[0]).toBe("curl -fsS -m 10 --retry 3 -o /dev/null https://hc.example/restore/start");
    expect(at("backup-s3.ts latest daily")).toBeLessThan(at("backup-s3.ts get-set daily/20261213T213000Z /backups/restore-test/"));
    expect(at("get-set")).toBeLessThan(at("age -d -i"));
    const run = calls.find((call) => call.startsWith("docker run -d "))!;
    expect(run).toMatch(/^docker run -d --name unnatify-restore-test-\d{8}T\d{6}Z --network none --memory 2g --cpus 1 -e POSTGRES_USER=restore_admin -e POSTGRES_PASSWORD=[0-9a-f]{32} postgres:16-alpine$/);
    expect(calls.some((call) => /^docker exec unnatify-restore-test-\S+ psql -U restore_admin -d postgres -v ON_ERROR_STOP=1 -q -f \/tmp\/globals\.sql$/.test(call))).toBe(true);
    expect(calls.some((call) => /^docker exec unnatify-restore-test-\S+ pg_restore -U restore_admin --create --exit-on-error -d postgres \/tmp\/crm\.dump$/.test(call))).toBe(true);
    expect(at("pg_restore")).toBeLessThan(at("docker rm -f -v unnatify-restore-test-"));
    expect(calls.at(-1)).toBe("curl -fsS -m 10 --retry 3 -o /dev/null https://hc.example/restore");
    // The key check runs in the CRM image with no network; the live key arrives on stdin only.
    expect(calls.find((call) => call.includes("secret-key-check"))).toBe("docker run --rm -i --network none ghcr.io/example/crm:sha-1a2b3c4 node_modules/.bin/tsx scripts/ops/secret-key-check.ts");
    expect(readFileSync(join(vps.root, "keycheck.stdin"), "utf8")).toBe(`${LIVE_KEY}\n${SEALED}\n`);
    expect(readFileSync(vps.log, "utf8")).not.toContain(LIVE_KEY);
    expect(result.stdout + result.stderr).not.toContain(LIVE_KEY);
    expect(restoreFiles(vps)).toEqual([]);
    const summary = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
    expect(summary).toMatchObject({ ok: true, prefix: "daily/20261213T213000Z", tenants: 3, users: 3, appliedMigrations: 3, latestMigration: "0168_telephony_disposition_push.sql", filesChecked: 1, sealedChecked: 1, canaryKeyIds: null, memAfterRestore: "312MiB / 2GiB" });
    // Without a keyring nothing G5-specific runs: no canary query, only v1 values sampled.
    expect(calls.some((call) => call.includes("SecretKeyCheck"))).toBe(false);
    expect(readFileSync(vps.log, "utf8")).toContain("from ''v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]*'') from %I.%I where %I::text like ''%%v1:%%'' limit 2");
  });

  it("never restores into the production postgres service", () => {
    const vps = setup();
    expect(vps.run("backup-restore-test.sh", []).status).toBe(0);
    const calls = vps.calls();
    expect(calls.some((call) => call.includes("exec -T postgres"))).toBe(false);
    expect(calls.filter((call) => call.includes("pg_restore")).every((call) => call.startsWith("docker exec unnatify-restore-test-"))).toBe(true);
  });

  it("removes the container and every decrypted file when pg_restore fails", () => {
    const vps = setup({ pgRestoreExit: 1 });
    const result = vps.run("backup-restore-test.sh", []);
    expect(result.status).toBe(5);
    const calls = vps.calls();
    expect(calls.findIndex((call) => call.startsWith("docker rm -f -v unnatify-restore-test-"))).toBeGreaterThan(calls.findIndex((call) => call.includes("pg_restore")));
    expect(restoreFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
    expect(calls.at(-1)).toBe("curl -fsS -m 10 --retry 3 -o /dev/null --data-raw exit=5 https://hc.example/restore/fail");
  });

  it("exits 6 when the restored latest migration differs from the manifest", () => {
    const vps = setup({ dbLatestMigration: "0167_crm_function_permissions.sql" });
    expect(vps.run("backup-restore-test.sh", []).status).toBe(6);
    expect(restoreFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
    expect(vps.calls().some((call) => call.startsWith("docker rm -f -v "))).toBe(true);
  });

  it("exits 6 when the backup carries the master key (spec §19)", () => {
    const vps = setup({ envBody: `POSTGRES_PASSWORD=x\nMARKETPLACE_SECRET_ENCRYPTION_KEY=${LIVE_KEY}\n` });
    const result = vps.run("backup-restore-test.sh", []);
    expect(result.status).toBe(6);
    expect(result.stdout + result.stderr).not.toContain(LIVE_KEY);
    expect(restoreFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
  });

  it("exits 6 when any env line holds the live master key's value", () => {
    const vps = setup({ envBody: `POSTGRES_PASSWORD=x\nJWT_SECRET=${LIVE_KEY}\n` });
    expect(vps.run("backup-restore-test.sh", []).status).toBe(6);
  });

  it("exits 6 when the live key can't open the restored sealed values", () => {
    const vps = setup({ keyCheckExit: 1 });
    expect(vps.run("backup-restore-test.sh", []).status).toBe(6);
    expect(restoreFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
  });

  it("exits 6 when a sampled FileObject is missing from the files archive", () => {
    const vps = setup({ storageKeys: "invoices/t1/a.pdf\\nrecordings/t1/missing.mp3\\n" });
    expect(vps.run("backup-restore-test.sh", []).status).toBe(6);
  });

  it("samples only files that should exist: expired exports are left out, nothing else is", () => {
    const vps = setup({});
    expect(vps.run("backup-restore-test.sh", []).status).toBe(0);
    const sample = vps.calls().find((call) => call.includes('from "FileObject"'));
    expect(sample).toBeDefined();
    expect(sample).toContain(`"storageDriver" = 'local'`);
    expect(sample).toContain(`not exists (select 1 from "ExportRequest" er where fo."entityType" = 'EXPORT_REQUEST' and er.id = fo."entityId" and er.status = 'EXPIRED')`);
  });

  it("exits 3 when the download fails and 4 when decryption fails, leaving no plaintext", () => {
    const failedDownload = setup({ getExit: 1 });
    expect(failedDownload.run("backup-restore-test.sh", []).status).toBe(3);
    expect(failedDownload.calls().some((call) => call.startsWith("docker run -d"))).toBe(false);
    const failedDecrypt = setup({ ageExit: 1 });
    expect(failedDecrypt.run("backup-restore-test.sh", []).status).toBe(4);
    expect(restoreFiles(failedDecrypt).filter((name) => PLAINTEXT.test(name))).toEqual([]);
  });

  it("exits 3 when the bucket has no complete set", () => {
    const vps = setup({ latest: "none" });
    expect(vps.run("backup-restore-test.sh", []).status).toBe(3);
  });

  it("uses --prefix when given and refuses a malformed one", () => {
    const vps = setup({ prefix: "predeploy/20261210T080000Z-sha-1a2b3c4" });
    const result = vps.run("backup-restore-test.sh", ["--prefix", "predeploy/20261210T080000Z-sha-1a2b3c4"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(vps.calls().some((call) => call.includes("backup-s3.ts latest"))).toBe(false);
    expect(vps.calls().some((call) => call.includes("get-set predeploy/20261210T080000Z-sha-1a2b3c4 "))).toBe(true);
    expect(vps.run("backup-restore-test.sh", ["--prefix", "daily/../../etc"]).status).toBe(2);
  });

  describe("with the G5 keyring (CRM_SECRET_KEYRING_HOST_FILE)", () => {
    const K1 = "k202612";
    const KEYS = { [K1]: newKey() };
    // G5 step 1: the keyring's legacyV1 is today's master key, still in .env.
    const RING: KeyringFixture = { current: K1, keys: KEYS, legacyV1: LIVE_KEY };
    const STEP4_ENV = "POSTGRES_DB=crm\nPOSTGRES_USER=crm_app\nCRM_IMAGE=ghcr.io/example/crm\nCRM_VERSION=sha-1a2b3c4\n";
    const goodRows = () => [`${K1} ${canaryCiphertext(RING, K1)}`, `legacyv1 ${canaryCiphertext(RING, "legacyv1")}`];

    function keyringSetup(opts: Opts & { ring?: KeyringFixture; step4?: boolean } = {}) {
      const holder = fakeVps([], {});
      const path = writeKeyringFile(join(holder.root, "secret_keyring"), opts.ring ?? RING);
      const base = opts.step4 ? STEP4_ENV : ENV_FILE;
      return { path, vps: setup({ canaryRows: goodRows(), sealed: [sealedValue(RING, "v1"), sealedValue(RING, K1)], ...opts, keyring: { path }, liveEnv: `${base}CRM_SECRET_KEYRING_HOST_FILE=${path}\n` }) };
    }
    function expectNoKeyMaterial(vps: FakeVps, result: { stdout: string; stderr: string }) {
      const everything = readFileSync(vps.log, "utf8") + result.stdout + result.stderr;
      for (const secret of [LIVE_KEY, ...Object.values(KEYS)]) expect(everything).not.toContain(secret);
    }

    it("proves the keyring matches the backup through the restored SecretKeyCheck canary (G5 §3.3, step 5)", () => {
      const { path, vps } = keyringSetup();
      const result = vps.run("backup-restore-test.sh", []);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const calls = vps.calls();
      // The check runs in the CRM image with no network, the keyring mounted read-only; key material
      // never reaches an argument or an environment variable.
      expect(calls.find((call) => call.includes("secret-key-check"))).toBe(
        `docker run --rm -i --network none -v ${path}:/run/secrets/crm_secret_keyring:ro -e SECRET_KEYRING_FILE=/run/secrets/crm_secret_keyring ghcr.io/example/crm:sha-1a2b3c4 node_modules/.bin/tsx scripts/ops/secret-key-check.ts --canary`,
      );
      expect(calls.find((call) => call.includes("SecretKeyCheck"))).toContain(`from "SecretKeyCheck" order by "keyId"`);
      expect(readFileSync(vps.log, "utf8")).toContain("|v2:[a-z0-9]{2,16}:[A-Za-z0-9+/=]+:");
      const stdin = readFileSync(join(vps.root, "keycheck.stdin"), "utf8");
      expect(stdin).toMatch(new RegExp(`^canary ${K1} v2:${K1}:`, "m"));
      expect(stdin).toMatch(/^canary legacyv1 v1:/m);
      expect(stdin).toMatch(new RegExp(`^v2:${K1}:`, "m"));
      expect(stdin).not.toContain(LIVE_KEY); // the master key no longer travels on stdin
      const summary = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
      expect(summary).toMatchObject({ ok: true, sealedChecked: 2, canaryKeyIds: [K1, "legacyv1"] });
      expectNoKeyMaterial(vps, result);
      expect(restoreFiles(vps)).toEqual([]);
    });

    it("passes after G5 step 4, when .env no longer holds the master key", () => {
      const { vps } = keyringSetup({ step4: true });
      const result = vps.run("backup-restore-test.sh", []);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!).canaryKeyIds).toEqual([K1, "legacyv1"]);
      expectNoKeyMaterial(vps, result);
    });

    it("exits 6 when a keyring key does not open its canary row (wrong or regenerated key)", () => {
      const other: KeyringFixture = { current: K1, keys: { [K1]: newKey() }, legacyV1: LIVE_KEY };
      const { vps } = keyringSetup({ canaryRows: [`${K1} ${canaryCiphertext(other, K1)}`, `legacyv1 ${canaryCiphertext(RING, "legacyv1")}`] });
      const result = vps.run("backup-restore-test.sh", []);
      expect(result.status).toBe(6);
      expect(result.stdout).toContain(`"failed":[{"keyId":"${K1}","code":"SECRET_DECRYPT_FAILED"}]`);
      expectNoKeyMaterial(vps, result);
      expect(restoreFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
      expect(vps.calls().at(-1)).toBe("curl -fsS -m 10 --retry 3 -o /dev/null --data-raw exit=6 https://hc.example/restore/fail");
    });

    it("exits 6 on a canary row for a key the keyring lacks, unless CRM_SECRET_KEY_RETIRED_IDS lists it (G5 review M9)", () => {
      const old: KeyringFixture = { current: "k202511", keys: { k202511: newKey() } };
      const rowsWithOld = () => [...goodRows(), `k202511 ${canaryCiphertext(old, "k202511")}`];
      const unexpected = keyringSetup({ canaryRows: rowsWithOld() });
      const failed = unexpected.vps.run("backup-restore-test.sh", []);
      expect(failed.status).toBe(6);
      expect(failed.stdout).toContain(`"unexpectedCanary":["k202511"]`);
      const holder = fakeVps([], {});
      const path = writeKeyringFile(join(holder.root, "secret_keyring"), RING);
      const vps = setup({ canaryRows: rowsWithOld(), sealed: [sealedValue(RING, "v1"), sealedValue(RING, K1)], keyring: { path },
        liveEnv: `${ENV_FILE}CRM_SECRET_KEYRING_HOST_FILE=${path}\nCRM_SECRET_KEY_RETIRED_IDS=k202511\n` });
      const passed = vps.run("backup-restore-test.sh", []);
      expect(passed.status, passed.stdout + passed.stderr).toBe(0);
      expect(vps.calls().find((call) => call.includes("secret-key-check"))).toMatch(/--canary --retired=k202511$/);
      const bad = setup({ canaryRows: goodRows(), sealed: [sealedValue(RING, "v1")], keyring: { path },
        liveEnv: `${ENV_FILE}CRM_SECRET_KEYRING_HOST_FILE=${path}\nCRM_SECRET_KEY_RETIRED_IDS=K 1\n` });
      expect(bad.run("backup-restore-test.sh", []).status).toBe(2);
    });

    it("exits 6 when the keyring's current key has no canary row in the backup", () => {
      const ring: KeyringFixture = { current: "k202701", keys: { ...KEYS, k202701: newKey() }, legacyV1: LIVE_KEY };
      const { vps } = keyringSetup({ ring });
      const result = vps.run("backup-restore-test.sh", []);
      expect(result.status).toBe(6);
      expect(result.stdout).toContain(`"currentMissing":true`);
      expect(result.stdout).toContain(`"missing":["k202701"]`);
    });

    it("accepts a non-current key with no canary row yet, but only reports the keys it opened", () => {
      const ring: KeyringFixture = { current: K1, keys: { ...KEYS, k202701: newKey() }, legacyV1: LIVE_KEY };
      const { vps } = keyringSetup({ ring });
      const result = vps.run("backup-restore-test.sh", []);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!).canaryKeyIds).toEqual([K1, "legacyv1"]);
    });

    it("exits 6 when a sampled v2 value is sealed under a key id the keyring no longer holds", () => {
      const retired: KeyringFixture = { current: "k202611", keys: { k202611: newKey() } };
      const { vps } = keyringSetup({ sealed: [sealedValue(RING, K1), sealedValue(retired, "k202611")] });
      const result = vps.run("backup-restore-test.sh", []);
      expect(result.status).toBe(6);
      expect(result.stdout).toContain(`"unknownKeyIds":["k202611"]`);
    });

    it("exits 6 when the env copy holds legacyV1 or a keyring key under any name, naming only the key", () => {
      // After step 4 the master key is gone from .env, so only the keyring comparison can catch these.
      const legacy = keyringSetup({ step4: true, envBody: `POSTGRES_PASSWORD=x\nJWT_SECRET="${LIVE_KEY}"\n` });
      const legacyResult = legacy.vps.run("backup-restore-test.sh", []);
      expect(legacyResult.status).toBe(6);
      expect(legacyResult.stdout).toContain("holds keyring key material in: JWT_SECRET");
      expectNoKeyMaterial(legacy.vps, legacyResult);
      expect(legacy.vps.calls().some((call) => call.startsWith("docker run -d"))).toBe(false);
      expect(restoreFiles(legacy.vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);

      const current = keyringSetup({ step4: true, envBody: `POSTGRES_PASSWORD=x\nOLD_COPY=${KEYS[K1]}\n# note ${KEYS[K1]}\n` });
      const currentResult = current.vps.run("backup-restore-test.sh", []);
      expect(currentResult.status).toBe(6);
      expect(currentResult.stdout).toContain("holds keyring key material in: OLD_COPY line:3");
      expectNoKeyMaterial(current.vps, currentResult);
    });

    it("exits 2 when CRM_SECRET_KEYRING_HOST_FILE names a missing file, before downloading anything", () => {
      const vps = setup({ liveEnv: `${STEP4_ENV}CRM_SECRET_KEYRING_HOST_FILE=/nonexistent/secret_keyring\n` });
      expect(vps.run("backup-restore-test.sh", []).status).toBe(2);
      expect(vps.calls().some((call) => call.includes("get-set"))).toBe(false);
    });

    it("exits 2 with neither a keyring nor a master key configured", () => {
      const vps = setup({ liveEnv: STEP4_ENV });
      expect(vps.run("backup-restore-test.sh", []).status).toBe(2);
    });
  });

  it("exits 2 without a readable age identity file", () => {
    const vps = setup();
    writeFileSync(join(vps.vps, ".env.backup"), "BACKUP_AGE_IDENTITY_FILE=/nonexistent/backup.agekey\n");
    expect(vps.run("backup-restore-test.sh", []).status).toBe(2);
    expect(vps.calls().some((call) => call.includes("get-set"))).toBe(false);
  });
});
