import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { fakeVps, type FakeVps } from "./helpers/shell-stubs";
import { newKey, writeKeyringFile, type KeyringFixture } from "./helpers/keyring-fixtures";

// Phase B B1-2 (OPS-1, PA-12, OPS-11 part): the nightly off-server backup orchestrator. Docker, age,
// curl and df are stubs; tar, shasum/sha256sum and the rest are the real host tools.
const SCRIPT = "deploy/vps/scripts/backup-offsite.sh";
// The install guide once set the master key and FILE_DOWNLOAD_SIGNING_SECRET to JWT_SECRET's value
// (G5 contract): here JWT_SECRET deliberately shares the master key's value.
const MASTER = "master-key-value-0123456789abcdef0123";
const ENV_FILE = `POSTGRES_DB=crm\nPOSTGRES_USER=crm_app\nPOSTGRES_PASSWORD=pg-password\nFILE_STORAGE_DRIVER=local\nCRM_VERSION=sha-1a2b3c4\nJWT_SECRET="${MASTER}"\nMARKETPLACE_SECRET_ENCRYPTION_KEY=${MASTER}\nFILE_DOWNLOAD_SIGNING_SECRET=signing-value\nZEPTOMAIL_API_KEY=Zoho-enczapikey abc def\n`;
const BACKUP_ENV = "BACKUP_AGE_RECIPIENT=age1test\nBACKUP_HEARTBEAT_URL=https://hc.example/abc\n";
const PLAINTEXT = /\.(dump|sql|tar\.gz|part)$|(^|\/)env$/;

type Opts = { uploadExit?: number; dumpExit?: number; ageExit?: number; dfAvailKb?: number; volumes?: string };

// docker: pg_dump writes FAKE to the host path matching its -f argument (/backups/ -> $VPS/backups/),
// pg_dumpall prints "-- roles", put-set exits $UPLOAD_EXIT, the alpine tar step writes a real tarball.
function stubHappyPath(vps: FakeVps, opts: Opts = {}) {
  vps.stub("docker", `
VPS='${vps.vps}'
ROOT='${vps.root}'
args="$*"
last_flag_value() { local want="$1"; shift; local prev="" out=""; for a in "$@"; do [ "$prev" = "$want" ] && out="$a"; prev="$a"; done; printf '%s' "$out"; }
case "$args" in
  *"volume ls"*) printf '%b' '${opts.volumes ?? "crm_app-storage\\n"}' ;;
  *put-set*) exit ${opts.uploadExit ?? 0} ;;
  *pg_dumpall*) echo "-- roles" ;;
  *server_version*) echo "16.4" ;;
  *SchemaMigration*) echo "0168_telephony_disposition_push.sql" ;;
  *"pg_restore --list"*) echo "; Archive" ;;
  *pg_dump*)
    out="$(last_flag_value -f "$@")"
    printf 'FAKE' > "$VPS/backups/\${out#/backups/}"
    exit ${opts.dumpExit ?? 0} ;;
  *"tar -C /data"*)
    for a in "$@"; do case "$a" in *:/out) dest="\${a%:/out}" ;; esac; done
    mkdir -p "$ROOT/files/invoices/t1" && printf 'pdf' > "$ROOT/files/invoices/t1/a.pdf"
    tar -czf "$dest/files.tar.gz" -C "$ROOT/files" . ;;
esac
exit 0`);
  vps.stub("age", `
prev=""; out=""; last=""
for a in "$@"; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; last="$a"; done
cp "$last" "$out"
exit ${opts.ageExit ?? 0}`);
  vps.stub("curl");
  vps.stub("df", `echo "Filesystem 1024-blocks Used Available Capacity Mounted on"; echo "/dev/vda1 200000000 1000 ${opts.dfAvailKb ?? 99_000_000} 1% /"`);
}

function stagedFiles(vps: FakeVps) {
  const staging = join(vps.vps, "backups/staging");
  return existsSync(staging) ? readdirSync(staging, { recursive: true }).map(String) : [];
}

function onlySet(vps: FakeVps) {
  const sets = readdirSync(join(vps.vps, "backups/staging"));
  expect(sets).toHaveLength(1);
  return join(vps.vps, "backups/staging", sets[0]);
}

// Shell-stub tests start many processes; under load the 5 s default times out (as in
// tests/aws-p1-event-pipeline-scripts.test.ts).
describe("backup-offsite.sh (OPS-1)", { timeout: 30_000 }, () => {
  it("refuses to run without an age recipient (encryption is never optional)", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": "" });
    ["docker", "age", "curl", "df"].forEach((name) => vps.stub(name));
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status).toBe(2);
    expect(vps.calls().some((call) => call.includes("pg_dump"))).toBe(false);
  });

  it("refuses bad usage", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps);
    expect(vps.run("backup-offsite.sh", ["--label", "weekly"]).status).toBe(2);
    expect(vps.run("backup-offsite.sh", ["--tag", "bad tag/../x"]).status).toBe(2);
    expect(vps.run("backup-offsite.sh", ["--nope"]).status).toBe(2);
    expect(vps.calls().some((call) => call.includes("pg_dump"))).toBe(false);
  });

  it("dumps the database before the files, encrypts, uploads, then reports success", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps);
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status, result.stderr).toBe(0);
    const calls = vps.calls();
    const at = (needle: string) => calls.findIndex((call) => call.includes(needle));
    expect(calls[0]).toBe("curl -fsS -m 10 --retry 3 -o /dev/null https://hc.example/abc/start");
    expect(at("pg_dumpall")).toBeGreaterThan(-1);
    expect(at("pg_dumpall")).toBeLessThan(at("pg_dump -U"));
    expect(at("pg_dump -U")).toBeLessThan(at("tar -C /data"));
    expect(at("age -r age1test")).toBeLessThan(at("put-set"));
    expect(calls.at(-1)).toMatch(/^curl .*https:\/\/hc\.example\/abc$/);
    // The dump runs inside the postgres container (pg_dump 16) as the admin role, the tar step in a
    // pinned alpine with no network and the volume read-only.
    expect(calls.find((call) => call.includes("pg_dump -U"))).toContain("exec -T postgres pg_dump -U crm_app -d crm -Fc -f /backups/staging/");
    expect(calls.find((call) => call.includes("tar -C /data"))).toMatch(/run --rm --network none -v crm_app-storage:\/data:ro -v \S+:\/out alpine:\d+\.\d+\.\d+ tar -C \/data -czf \/out\/files\.tar\.gz \./);
    // Upload goes through the backup service, with the app bucket name passed in for the refusal check.
    expect(calls.find((call) => call.includes("put-set"))).toMatch(/--profile ops run --rm --no-deps -T -e FILE_STORAGE_S3_BUCKET= backup node_modules\/\.bin\/tsx scripts\/ops\/backup-s3\.ts put-set \/backups\/staging\/\d{8}T\d{6}Z daily\/\d{8}T\d{6}Z$/);

    const set = onlySet(vps);
    const names = readdirSync(set).sort();
    expect(names).toEqual(["crm.dump.age", "env.age", "files.tar.gz.age", "globals.sql.age", "manifest.json"]);
    const manifest = JSON.parse(readFileSync(join(set, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({
      format: 1, label: "daily", crmVersion: "sha-1a2b3c4", postgresServerVersion: "16.4",
      latestMigration: "0168_telephony_disposition_push.sql", fileStorageDriver: "local", crmDatabase: "crm", unnatividyaDatabase: null,
      ageRecipient: "age1test",
    });
    expect(manifest.prefix).toMatch(/^daily\/\d{8}T\d{6}Z$/);
    expect(manifest.fileCount).toBeGreaterThanOrEqual(3); // ./, ./invoices/, ./invoices/t1/, a.pdf
    for (const name of names.filter((n) => n !== "manifest.json")) {
      const entry = manifest.files.find((file: any) => file.name === name);
      const body = readFileSync(join(set, name));
      expect(entry).toEqual({ name, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") });
    }
    expect(stagedFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
    expect(result.stdout).not.toContain(MASTER);
    expect(result.stdout).not.toContain("hc.example");
    expect(existsSync(join(vps.vps, "backups/.offsite.lock"))).toBe(false);
  });

  it("keeps the master key out of the backup (spec §19): by name, and any line sharing its value", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps);
    expect(vps.run("backup-offsite.sh", []).status).toBe(0);
    const set = onlySet(vps);
    const env = readFileSync(join(set, "env.age"), "utf8"); // the age stub "encrypts" by copying
    expect(env).not.toContain(MASTER);
    expect(env).not.toContain("signing-value");
    expect(env).not.toMatch(/^(MARKETPLACE_SECRET_ENCRYPTION_KEY|FILE_DOWNLOAD_SIGNING_SECRET|JWT_SECRET)=/m);
    expect(env).toContain("# MARKETPLACE_SECRET_ENCRYPTION_KEY=<removed");
    expect(env).toContain("# JWT_SECRET=<removed");
    expect(env).toMatch(/^POSTGRES_PASSWORD=pg-password$/m);
    expect(env).toMatch(/^ZEPTOMAIL_API_KEY=Zoho-enczapikey abc def$/m); // values with spaces survive
    const manifest = JSON.parse(readFileSync(join(set, "manifest.json"), "utf8"));
    expect(manifest.envRemovedKeys).toEqual(["JWT_SECRET", "MARKETPLACE_SECRET_ENCRYPTION_KEY", "FILE_DOWNLOAD_SIGNING_SECRET"]);
    expect(readFileSync(join(set, "manifest.json"), "utf8")).not.toContain(MASTER);
  });

  it("leaves no plaintext and reports /fail when the upload fails", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps, { uploadExit: 1 });
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status).toBe(5);
    const leftovers = stagedFiles(vps);
    expect(leftovers.filter((name) => PLAINTEXT.test(name))).toEqual([]);
    expect(leftovers.some((name) => name.endsWith("crm.dump.age"))).toBe(true); // encrypted files kept for inspection
    expect(vps.calls().at(-1)).toBe("curl -fsS -m 10 --retry 3 -o /dev/null --data-raw exit=5 https://hc.example/abc/fail");
    expect(existsSync(join(vps.vps, "backups/.offsite.lock"))).toBe(false);
  });

  it("exits 3 and removes the plaintext when the dump fails", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps, { dumpExit: 1 });
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status).toBe(3);
    expect(stagedFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
    expect(vps.calls().some((call) => call.includes("put-set") || call.includes("age -r"))).toBe(false);
    expect(vps.calls().some((call) => call.includes("hc.example/abc/fail"))).toBe(true);
  });

  it("exits 4 and removes the plaintext when encryption fails", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps, { ageExit: 1 });
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status).toBe(4);
    expect(stagedFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
    expect(vps.calls().some((call) => call.includes("put-set"))).toBe(false);
  });

  it("exits 6 when another run holds the lock, and leaves that lock alone", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps);
    mkdirSync(join(vps.vps, "backups/.offsite.lock"), { recursive: true });
    expect(vps.run("backup-offsite.sh", []).status).toBe(6);
    expect(existsSync(join(vps.vps, "backups/.offsite.lock"))).toBe(true);
    expect(vps.calls().some((call) => call.includes("pg_dump"))).toBe(false);
    expect(vps.calls().at(-1)).toContain("--data-raw exit=6 https://hc.example/abc/fail");
  });

  it("takes over a lock left behind more than 12 hours ago (crash or reboot)", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps);
    const lock = join(vps.vps, "backups/.offsite.lock");
    mkdirSync(lock, { recursive: true });
    const old = new Date(Date.now() - 13 * 3600_000);
    utimesSync(lock, old, old);
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  it("exits 7 before dumping when free disk is under 5 GB on the first run", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps, { dfAvailKb: 4 * 1024 * 1024 });
    expect(vps.run("backup-offsite.sh", []).status).toBe(7);
    expect(vps.calls().some((call) => call.includes("pg_dump"))).toBe(false);
  });

  it("in S3 file mode records files-in-s3.txt instead of tarring the volume", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE.replace("FILE_STORAGE_DRIVER=local", "FILE_STORAGE_DRIVER=s3\nFILE_STORAGE_S3_BUCKET=crm-app-files"), ".env.backup": BACKUP_ENV });
    stubHappyPath(vps);
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status, result.stderr).toBe(0);
    expect(vps.calls().some((call) => call.includes("tar -C /data") || call.includes("volume ls"))).toBe(false);
    expect(readdirSync(onlySet(vps)).sort()).toEqual(["crm.dump.age", "env.age", "files-in-s3.txt", "globals.sql.age", "manifest.json"]);
    expect(vps.calls().find((call) => call.includes("put-set"))).toContain("-e FILE_STORAGE_S3_BUCKET=crm-app-files backup");
    expect(JSON.parse(readFileSync(join(onlySet(vps), "manifest.json"), "utf8")).fileCount).toBeNull();
  });

  it("refuses to guess when the app-storage volume is ambiguous", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps, { volumes: "a_app-storage\\nb_app-storage\\n" });
    expect(vps.run("backup-offsite.sh", []).status).toBe(3);
    expect(stagedFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
  });

  it("dumps the website database too when configured, as the admin role", () => {
    const vps = fakeVps([SCRIPT], { ".env": `${ENV_FILE}UNNATIVIDYA_POSTGRES_DB=unnatividya\nPOSTGRES_ADMIN_USER=crm_admin\n`, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps);
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status, result.stderr).toBe(0);
    expect(vps.calls().some((call) => call.includes("pg_dump -U crm_admin -d unnatividya -Fc -f /backups/staging/") && call.endsWith("/unnatividya.dump"))).toBe(true);
    expect(vps.calls().some((call) => call.includes("pg_dumpall -U crm_admin --globals-only"))).toBe(true);
    expect(readdirSync(onlySet(vps))).toContain("unnatividya.dump.age");
  });

  it("predeploy sets go to predeploy/<stamp>-<tag>/", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps);
    const result = vps.run("backup-offsite.sh", ["--label", "predeploy", "--tag", "sha-1a2b3c4"]);
    expect(result.status, result.stderr).toBe(0);
    expect(vps.calls().find((call) => call.includes("put-set"))).toMatch(/put-set \/backups\/staging\/\d{8}T\d{6}Z-sha-1a2b3c4 predeploy\/\d{8}T\d{6}Z-sha-1a2b3c4$/);
  });

  describe("with the G5 keyring (CRM_SECRET_KEYRING_HOST_FILE)", () => {
    const TOOL = "deploy/vps/scripts/keyring_tool.py";
    const LEGACY = "legacy-master-key-0123456789abcdef0123456789";
    const KEYS = { k202612: newKey(), k202701: newKey() };
    const RING: KeyringFixture = { current: "k202701", keys: KEYS, legacyV1: LEGACY };
    // After G5 step 4: the master-key line is gone, but JWT_SECRET still equals legacyV1 (an install
    // that skipped the reissue) and a stray copy of a keyring key sits under another name.
    const STEP4_ENV = `POSTGRES_DB=crm\nPOSTGRES_USER=crm_app\nPOSTGRES_PASSWORD=pg-password\nFILE_STORAGE_DRIVER=local\nJWT_SECRET="${LEGACY}"\nOLD_KEY_COPY='${KEYS.k202612}'\nML_SERVICE_SECRET=ml-own-value\n`;

    function keyringVps(envBody: string) {
      const holder = fakeVps([], {});
      const path = writeKeyringFile(join(holder.root, "secret_keyring"), RING);
      const vps = fakeVps([SCRIPT, TOOL], { ".env": `${envBody}CRM_SECRET_KEYRING_HOST_FILE=${path}\n`, ".env.backup": BACKUP_ENV });
      stubHappyPath(vps);
      return vps;
    }
    function expectNoKeyMaterial(vps: FakeVps, result: { stdout: string; stderr: string }) {
      const everything = readFileSync(vps.log, "utf8") + result.stdout + result.stderr;
      for (const secret of [LEGACY, ...Object.values(KEYS)]) expect(everything).not.toContain(secret);
    }

    it("drops every line whose value equals legacyV1 or a keyring key, recording names only", () => {
      const vps = keyringVps(STEP4_ENV);
      const result = vps.run("backup-offsite.sh", []);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const set = onlySet(vps);
      const env = readFileSync(join(set, "env.age"), "utf8");
      for (const secret of [LEGACY, ...Object.values(KEYS)]) expect(env).not.toContain(secret);
      expect(env).toContain("# JWT_SECRET=<removed");
      expect(env).toContain("# OLD_KEY_COPY=<removed");
      expect(env).toMatch(/^ML_SERVICE_SECRET=ml-own-value$/m);
      expect(env).toMatch(/^POSTGRES_PASSWORD=pg-password$/m);
      const manifestText = readFileSync(join(set, "manifest.json"), "utf8");
      expect(JSON.parse(manifestText).envRemovedKeys).toEqual(["JWT_SECRET", "OLD_KEY_COPY"]);
      for (const secret of [LEGACY, ...Object.values(KEYS)]) expect(manifestText).not.toContain(secret);
      expect(result.stdout).toContain("env copy written without: JWT_SECRET OLD_KEY_COPY");
      expectNoKeyMaterial(vps, result);
    });

    it("still strips by the master key's value while that line exists (G5 steps 1-3)", () => {
      const vps = keyringVps(`${STEP4_ENV}MARKETPLACE_SECRET_ENCRYPTION_KEY=${LEGACY}\n`);
      const result = vps.run("backup-offsite.sh", []);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const set = onlySet(vps);
      expect(readFileSync(join(set, "env.age"), "utf8")).not.toContain(LEGACY);
      expect(JSON.parse(readFileSync(join(set, "manifest.json"), "utf8")).envRemovedKeys).toEqual(["JWT_SECRET", "OLD_KEY_COPY", "MARKETPLACE_SECRET_ENCRYPTION_KEY"]);
      expectNoKeyMaterial(vps, result);
    });

    it("refuses (exit 3, nothing encrypted or uploaded) when key material survives inside a longer value", () => {
      const vps = keyringVps(`${STEP4_ENV}SOME_URL=https://x.example/?k=${KEYS.k202701}\n`);
      const result = vps.run("backup-offsite.sh", []);
      expect(result.status).toBe(3);
      expect(result.stdout).toContain("keyring key material is still in the env copy (SOME_URL)");
      expect(vps.calls().some((call) => call.includes("age -r") || call.includes("put-set"))).toBe(false);
      expect(stagedFiles(vps).filter((name) => PLAINTEXT.test(name))).toEqual([]);
      expectNoKeyMaterial(vps, result);
    });

    it("exits 2 before dumping when the configured keyring file is missing", () => {
      const vps = fakeVps([SCRIPT, TOOL], { ".env": `${STEP4_ENV}CRM_SECRET_KEYRING_HOST_FILE=/nonexistent/secret_keyring\n`, ".env.backup": BACKUP_ENV });
      stubHappyPath(vps);
      expect(vps.run("backup-offsite.sh", []).status).toBe(2);
      expect(vps.calls().some((call) => call.includes("pg_dump"))).toBe(false);
    });

    it("without a keyring the env copy is made exactly as before (JWT_SECRET kept when nothing matches it)", () => {
      const vps = fakeVps([SCRIPT], { ".env": STEP4_ENV, ".env.backup": BACKUP_ENV });
      stubHappyPath(vps);
      const result = vps.run("backup-offsite.sh", []);
      expect(result.status, result.stderr).toBe(0);
      const set = onlySet(vps);
      expect(readFileSync(join(set, "env.age"), "utf8")).toMatch(/^JWT_SECRET="legacy-master-key-/m);
      expect(JSON.parse(readFileSync(join(set, "manifest.json"), "utf8")).envRemovedKeys).toEqual([]);
    });
  });

  it("keeps only the last 2 local sets after a success", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps);
    for (const old of ["20261201T213000Z", "20261202T213000Z", "20261203T213000Z"]) {
      mkdirSync(join(vps.vps, "backups/staging", old), { recursive: true });
    }
    expect(vps.run("backup-offsite.sh", []).status).toBe(0);
    const sets = readdirSync(join(vps.vps, "backups/staging")).sort();
    expect(sets).toHaveLength(2);
    expect(sets[0]).toBe("20261203T213000Z");
  });
});
