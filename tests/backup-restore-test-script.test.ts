import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeVps, type FakeVps } from "./helpers/shell-stubs";

// Phase B B1-3 (OPS-1): the weekly restore test, from a copy pulled FROM the bucket into a throwaway
// PostgreSQL. Docker, age and curl are stubs; tar is the real host tool.
const SCRIPT = "deploy/vps/scripts/backup-restore-test.sh";
const LIVE_KEY = "live-master-key-0123456789abcdef0123456789";
const ENV_FILE = `POSTGRES_DB=crm\nPOSTGRES_USER=crm_app\nCRM_IMAGE=ghcr.io/example/crm\nCRM_VERSION=sha-1a2b3c4\nMARKETPLACE_SECRET_ENCRYPTION_KEY=${LIVE_KEY}\n`;
const COMPOSE = "services:\n  postgres:\n    image: postgres:16-alpine\n";
const SEALED = "v1:aXYxMjM0NTY3ODkw:dGFnMTIzNDU2Nzg5MDEy:ZGF0YQ==";
const PLAINTEXT = /\.(dump|sql|tar\.gz|part|list)$|(^|\/)env$/;

type Opts = {
  latest?: string; getExit?: number; ageExit?: number; pgRestoreExit?: number; keyCheckExit?: number;
  dbLatestMigration?: string; envBody?: string; storageKeys?: string; prefix?: string;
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
  const vps = fakeVps([SCRIPT], {
    ".env": ENV_FILE,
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
  *"secret-key-check"*) cat > "$ROOT/keycheck.stdin"; echo '{"ok":true,"checked":1,"opened":1,"failed":0}'; exit ${opts.keyCheckExit ?? 0} ;;
  "run -d "*) echo "c0ffee" ;;
  *pg_isready*) exit 0 ;;
  "cp "*) exit 0 ;;
  *pg_restore*) exit ${opts.pgRestoreExit ?? 0} ;;
  *"-f /tmp/globals.sql"*) exit 0 ;;
  *sealed_samples*) echo "CREATE FUNCTION"; echo "${SEALED}" ;;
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

describe("backup-restore-test.sh (OPS-1)", () => {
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
    expect(at("pg_restore")).toBeLessThan(at("docker rm -f unnatify-restore-test-"));
    expect(calls.at(-1)).toBe("curl -fsS -m 10 --retry 3 -o /dev/null https://hc.example/restore");
    // The key check runs in the CRM image with no network; the live key arrives on stdin only.
    expect(calls.find((call) => call.includes("secret-key-check"))).toBe("docker run --rm -i --network none ghcr.io/example/crm:sha-1a2b3c4 node_modules/.bin/tsx scripts/ops/secret-key-check.ts");
    expect(readFileSync(join(vps.root, "keycheck.stdin"), "utf8")).toBe(`${LIVE_KEY}\n${SEALED}\n`);
    expect(readFileSync(vps.log, "utf8")).not.toContain(LIVE_KEY);
    expect(result.stdout + result.stderr).not.toContain(LIVE_KEY);
    expect(restoreFiles(vps)).toEqual([]);
    const summary = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
    expect(summary).toMatchObject({ ok: true, prefix: "daily/20261213T213000Z", tenants: 3, users: 3, appliedMigrations: 3, latestMigration: "0168_telephony_disposition_push.sql", filesChecked: 1, sealedChecked: 1, memAfterRestore: "312MiB / 2GiB" });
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
    expect(calls.findIndex((call) => call.startsWith("docker rm -f unnatify-restore-test-"))).toBeGreaterThan(calls.findIndex((call) => call.includes("pg_restore")));
    expect(restoreFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
    expect(calls.at(-1)).toBe("curl -fsS -m 10 --retry 3 -o /dev/null --data-raw exit=5 https://hc.example/restore/fail");
  });

  it("exits 6 when the restored latest migration differs from the manifest", () => {
    const vps = setup({ dbLatestMigration: "0167_crm_function_permissions.sql" });
    expect(vps.run("backup-restore-test.sh", []).status).toBe(6);
    expect(restoreFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
    expect(vps.calls().some((call) => call.startsWith("docker rm -f "))).toBe(true);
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

  it("exits 2 without a readable age identity file", () => {
    const vps = setup();
    writeFileSync(join(vps.vps, ".env.backup"), "BACKUP_AGE_IDENTITY_FILE=/nonexistent/backup.agekey\n");
    expect(vps.run("backup-restore-test.sh", []).status).toBe(2);
    expect(vps.calls().some((call) => call.includes("get-set"))).toBe(false);
  });
});
