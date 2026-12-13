# Phase B: Section B1, off-server backups, restore test and rebuild runbook

> **Plan only.** Nothing in this file has been built. Index: [../PHASE_B_PLAN.md](../PHASE_B_PLAN.md). Owner decisions that change a task are added as "Amended after owner decision" blocks, which override the text below them.

## Section summary

This section gets the CRM's data off the VPS every night. Each night the database, the uploaded files and the server's `.env` are encrypted and copied to the AWS S3 bucket in Mumbai. Once a week a fresh copy is pulled back **from the bucket** and restored into a throwaway database. A runbook covers rebuilding everything on a new server. **This section is also Communications P0 group 6** ("protected backup and recovery"). Communications should link to this file rather than plan a second backup system.

**Owner decisions already made (do not re-ask):**
- Encrypted nightly backups of the database and uploaded files, 30-day retention and a weekly automatic restore test (audit §10 Q3, 2026-12-03).
- **AWS S3 Mumbai (ap-south-1)**, in the same AWS account as Communications' SES (2026-12-12, P0-35).
- Separate buckets and keys for backups and for app files. The app-files driver already exists (`src/lib/storage/s3-storage.ts`, P0-36). This section never uses that bucket or its keys.

**Findings re-checked against the current code (2026-12-13):**

| Finding | Still true? | Evidence |
|---|---|---|
| OPS-1 / PA-12 / prior O3: backups never leave the server | **Yes.** `backup-postgres.sh` writes to `deploy/vps/backups` on the same disk. Its header says off-host copying is "left as a manual/cron step". Encryption is opt-in (`encrypt_if_configured`; plaintext when `BACKUP_ENCRYPTION_KEY` is unset) and uses `openssl enc -aes-256-cbc`, which has no integrity check. Nothing in the repo schedules it. | `deploy/vps/scripts/backup-postgres.sh` |
| Uploaded files not backed up | **Yes.** The `app-storage` volume holds invoices, recordings, application documents, privacy exports and attachments. Only `backup-upgrade.sh` copies it, as a one-off checkpoint that needs web/worker stopped. | `deploy/vps/docker-compose.yml` (`app-storage:/app/storage` on web, worker, ml-service), `deploy/vps/scripts/backup-upgrade.sh` |
| Restore never tested from an off-server copy | **Yes.** `verify-backup-restore.sh` restores into a disposable database, but only from whatever local file it is given. Nothing schedules it. `check-backup-age.sh` looks only at the local folder. | `deploy/vps/scripts/verify-backup-restore.sh`, `check-backup-age.sh` |
| OPS-2: no rebuild-on-a-new-host runbook | **Yes.** `docs/VPS_DEPLOYMENT.md` Part 8 covers restoring on the same server only. | `docs/VPS_DEPLOYMENT.md` |
| DOC-2: documented restore commands fail | **Yes.** `restore-postgres.sh` requires two arguments, but the docs show one. | `docs/VPS_DEPLOYMENT.md:461,554`; `deploy/vps/README.md:48,114` |
| OPS-11 (part): no sealed off-server copy of `.env` | **Yes.** Losing `.env` makes every encrypted integration secret unreadable (`MARKETPLACE_SECRET_ENCRYPTION_KEY` can never change). | `deploy/vps/.env.example` comment |
| OPS-13: plaintext copy of old production data on the developer machine | **Yes.** `db-dumps/supabase-data.sql` (6.7 MB, July 2026) is still on disk. Owner action in B1-0. | `ls -la db-dumps` |
| **Already done:** a working private S3 driver for app files | Done in Communications P0-36: SSE-S3/KMS, checksums, no ACLs, health probe, and a stand-in S3 smoke that the B1-1 test copies. | `src/lib/storage/s3-storage.ts`, `scripts/s3-storage-smoke.ts`, `tests/s3-storage.test.ts` |
| **Already done:** safe restore guards | `restore-postgres.sh` refuses the production database without `RESTORE_ALLOW_PRODUCTION_TARGET=yes`. `verify-backup-restore.sh` always uses a random disposable name and checks row counts. These are kept and reused. | the two scripts |
| **Already done:** `postgresql-client` in the CRM image | The image ships Debian bookworm's client, which is **version 15**. It can't `pg_dump` a PostgreSQL 16 server, so dumps keep running **inside the `postgres` container**, as they do today. | `Dockerfile` (runner stage) |

**Design (planner choices; the owner can object):**
- **Where things run.**
  - A host cron script (root) orchestrates everything.
  - `pg_dump` / `pg_dumpall` run inside the existing `postgres` container, so the client and server versions match.
  - Encryption uses `age` on the host (`apt-get install age`), which is authenticated encryption, unlike today's `openssl enc -aes-256-cbc`.
  - Upload and download use a small Node CLI, run as a one-off `backup` service from the CRM image. It reuses `@aws-sdk/client-s3`, which is already a dependency, and it gets its **own** env file holding only the backup credentials. Web and worker never see the backup keys.
- **What a nightly set contains:**
  - `globals.sql.age`: roles and grants, from `pg_dumpall --globals-only`;
  - `crm.dump.age`;
  - `unnatividya.dump.age`, only when `UNNATIVIDYA_POSTGRES_DB` is set; this keeps today's behaviour and is a read-only dump of the website database;
  - `files.tar.gz.age`: the `app-storage` volume while `FILE_STORAGE_DRIVER=local`. In S3 mode it is replaced by `files-in-s3.txt`, recording that the app bucket's versioning protects the files;
  - `env.age`: `deploy/vps/.env`;
  - `manifest.json`: plain text, with no secrets. It records the time, `CRM_VERSION`, the PostgreSQL server version, the latest applied migration id, and each file's name, size and SHA-256.
- **Keys.**
  - The S3 objects are encrypted with SSE-KMS under a dedicated backup KMS key.
  - The files themselves are encrypted with `age` before upload, so neither AWS nor a leaked bucket can read them.
  - Where the `age` private key lives is **owner decision D1** (index §6).
- **Retention.** An S3 lifecycle rule deletes `daily/` objects after 30 days. The backup IAM user has **no delete permission**, so a compromised server can't wipe the backups. Object Lock is **owner decision D2**.
- **Files in S3 mode.** Moving existing local files into the app bucket is Communications group 5's task (P0-36 "Next"). B1 backs up whichever mode is live and needs no change when the switch happens.
- **Redis and Caddy** are not backed up:
  - BullMQ repeatable jobs are re-registered when the worker starts, and outboxes live in PostgreSQL;
  - Caddy re-issues certificates by itself.
  The runbook says so.
- **RPO/RTO stated in documents:** RPO ≤ 24 h (nightly) and RTO target 4 h, the spec §19 proposal. Point-in-time recovery (WAL archiving) is deferred until about 10 customers (index §7).

**Effort:** about 3.5 developer-days, plus about half a day of owner/operator time for B1-0 and B1-5.

**Order:** B1-0 (owner, can run in parallel) → B1-1 → B1-2 → B1-3 → B1-4 → B1-5. B1-1 has no dependencies. B1-2 needs B1-1's CLI. B1-3 needs B1-1 and B1-2's set format. B1-5 needs everything, plus B3-0's heartbeat URLs (optional at first run).

**Task list**
- B1-0 Owner/operator prerequisites: AWS bucket, KMS key, IAM user, lifecycle; `age` keys; delete the old local dump (no code)
- B1-1 `scripts/ops/backup-s3.ts`: upload, list, download and verify backup sets (OPS-1)
- B1-2 `backup-offsite.sh` nightly orchestrator, plus the `backup` compose service (OPS-1, PA-12, OPS-11)
- B1-3 `backup-restore-test.sh`: weekly restore from S3 into a throwaway PostgreSQL (OPS-1)
- B1-4 Runbooks: backup and restore, rebuild on a new host, key custody; fix the restore commands in the docs (OPS-2, DOC-2)
- B1-5 Production enablement and a timed rebuild rehearsal (operator; gate for B2-6)

---

### Task B1-0: Owner/operator prerequisites (no code)

**Why:** Engineering can't create AWS resources or hold keys. Everything here is a console or command-line action by the owner or operator. **No keys or passwords are ever pasted into chat.**

**Steps (the implementer writes these as a checklist in `docs/runbooks/BACKUP_AND_RESTORE.md` §1; the owner runs them):**
1. **Bucket** `unnatify-crm-backups-<account-id>` in **ap-south-1**:
   - Block all public access.
   - Versioning on.
   - Object Lock per D2. Object Lock **can only be enabled when the bucket is created.**
   - Default encryption SSE-KMS with a new customer-managed key, `alias/unnatify-crm-backups`, separate from any app-files key.
2. **Lifecycle rules:**
   - prefix `daily/`: expire current versions after **30 days**, and delete noncurrent versions 1 day after they become noncurrent (subject to any Object Lock);
   - prefix `predeploy/`: 30 days;
   - prefix `logs/`: **180 days** (B3-4, CERT-In).
3. **IAM user** `unnatify-crm-backup` with only this inline policy. **No `s3:DeleteObject`.** `kms:Decrypt` is needed by the restore test.

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": ["s3:PutObject", "s3:GetObject", "s3:GetObjectAttributes"], "Resource": "arn:aws:s3:::unnatify-crm-backups-<account-id>/*" },
       { "Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": "arn:aws:s3:::unnatify-crm-backups-<account-id>" },
       { "Effect": "Allow", "Action": ["kms:GenerateDataKey", "kms:Decrypt"], "Resource": "<backup KMS key ARN>" }
     ]
   }
   ```

4. **`age` keys**, per D1. Recommended:
   - run `age-keygen -o crm-backup.agekey` on the owner's laptop;
   - store the file in the password manager and as a sealed printout;
   - copy it to the VPS as `/etc/unnatify/backup.agekey`, `root:root`, mode `0400`.
   The public key line (`age1…`) goes into `deploy/vps/.env.backup` as `BACKUP_AGE_RECIPIENT`.
5. **On the VPS:**
   - `apt-get install -y age`;
   - create `deploy/vps/.env.backup` (mode `0600`, git-ignored by the existing `.env*` rule) from `deploy/vps/backup.env.example`, which B1-2 adds. **The template is deliberately not named `.env.backup.example`:** the repo's `.gitignore` re-allows only `.env.example`, so that name would never be committed.
6. **Password manager:** sealed copies of `deploy/vps/.env`, `.env.backup`, the `age` key and (after B2-5) `.env.db-admin`.
7. **OPS-13:** delete `/Users/arjunh/Documents/crm/crm/db-dumps/supabase-data.sql` and `supabase-schema.sql` if the data is real, or move them into an encrypted volume. The owner does this; agents never delete it.

**Verify (owner, read-only):**
- `aws s3api get-bucket-encryption --bucket <b>`;
- `aws s3api get-bucket-lifecycle-configuration --bucket <b>`;
- `aws s3api get-object-lock-configuration --bucket <b>` (if D2 = lock);
- `aws iam get-user-policy --user-name unnatify-crm-backup --policy-name backup`.

---

### Task B1-1: `scripts/ops/backup-s3.ts`, upload, list, download and verify backup sets (fixes: OPS-1)

**Why:** The orchestrator needs one safe, tested way to move encrypted sets to and from the backup bucket:
- never overwrite an object;
- verify checksums both ways;
- refuse the app-files bucket;
- treat a set as complete only when its manifest exists.

**Files:**
- Create: `scripts/ops/backup-s3.ts`, a CLI that can also be imported. It is a new folder; don't put it in `scripts/lib/`, which Communications owns.
- Create: `tests/backup-s3.test.ts`, unit tests with `@aws-sdk/client-s3` mocked.
- Create: `scripts/backup-s3-smoke.ts`, the real SDK against a stand-in S3 server on 127.0.0.1. **Copy the server from `scripts/s3-storage-smoke.ts`** (aws-chunked decoding, in-memory objects); don't import that file. No database is used, so CI's smoke loop can run it.
- Read only: `src/lib/storage/s3-storage.ts`, for the client options and checksum style. Don't edit it (Communications P0-36).

**Interfaces:**
- **Env:**
  - `BACKUP_S3_BUCKET` (required);
  - `BACKUP_S3_REGION` (default `ap-south-1`);
  - `BACKUP_S3_KMS_KEY_ID` (required unless `BACKUP_S3_ENDPOINT` is set);
  - `BACKUP_S3_ENDPOINT` and `BACKUP_S3_FORCE_PATH_STYLE` (test servers only);
  - credentials from the standard AWS chain.
- **Refusals:**
  - `BACKUP_S3_BUCKET` equal to `FILE_STORAGE_S3_BUCKET` → `BACKUP_BUCKET_MUST_DIFFER_FROM_APP_BUCKET`;
  - missing KMS key without an endpoint → `BACKUP_S3_KMS_KEY_REQUIRED`.
- **Exports:**
  - `backupS3Config(env = process.env)`;
  - `putBackupSet(dir: string, prefix: string)`: uploads every file except `manifest.json` first, then the manifest last. Each `PutObject` has `ChecksumAlgorithm: "SHA256"`, `ServerSideEncryption: "aws:kms"`, `SSEKMSKeyId` and `IfNoneMatch: "*"`, so an existing key is never overwritten. It returns `{ prefix, files: [{ name, bytes, sha256 }] }`;
  - `latestBackupSet(root: "daily" | "predeploy")`: the newest prefix that **has** a `manifest.json`; sets without one are incomplete and ignored;
  - `getBackupSet(prefix: string, dir: string)`: downloads every file and checks each SHA-256 against the manifest; on mismatch it throws `BACKUP_CHECKSUM_MISMATCH:<name>`;
  - `backupAgeHours(root)`.
- **CLI** (`node_modules/.bin/tsx scripts/ops/backup-s3.ts <command>`):
  - `put-set <dir> <prefix>`;
  - `latest <root>`, which prints the prefix;
  - `get-set <prefix> <dir>`;
  - `check-age <root> <maxHours>`, which exits 1 when stale.
  - Output is one JSON line. No secret or object body is ever printed.

- [ ] **Step 1: failing test.** Create `tests/backup-s3.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.fn();
vi.mock("@aws-sdk/client-s3", async (orig) => {
  const actual = await orig<typeof import("@aws-sdk/client-s3")>();
  return { ...actual, S3Client: vi.fn(() => ({ send })) };
});

const ENV = { BACKUP_S3_BUCKET: "crm-backups", BACKUP_S3_REGION: "ap-south-1", BACKUP_S3_KMS_KEY_ID: "arn:aws:kms:ap-south-1:1:key/k" };

describe("backup-s3 (OPS-1)", () => {
  beforeEach(() => send.mockReset());

  it("refuses the app-files bucket", async () => {
    const { backupS3Config } = await import("../scripts/ops/backup-s3");
    expect(() => backupS3Config({ ...ENV, FILE_STORAGE_S3_BUCKET: "crm-backups" })).toThrow("BACKUP_BUCKET_MUST_DIFFER_FROM_APP_BUCKET");
  });

  it("requires a KMS key for real AWS", async () => {
    const { backupS3Config } = await import("../scripts/ops/backup-s3");
    expect(() => backupS3Config({ BACKUP_S3_BUCKET: "b" })).toThrow("BACKUP_S3_KMS_KEY_REQUIRED");
  });

  it("uploads data files first and the manifest last, never overwriting, KMS-encrypted", async () => {
    const { putBackupSet } = await import("../scripts/ops/backup-s3");
    const dir = await makeSetDir({ "crm.dump.age": "x", "files.tar.gz.age": "y", "manifest.json": "{}" });
    send.mockResolvedValue({});
    Object.assign(process.env, ENV);
    await putBackupSet(dir, "daily/20261213T213000Z");
    const puts = send.mock.calls.map(([cmd]) => cmd.input);
    expect(puts.at(-1).Key).toBe("daily/20261213T213000Z/manifest.json");
    for (const input of puts) {
      expect(input.IfNoneMatch).toBe("*");
      expect(input.ServerSideEncryption).toBe("aws:kms");
      expect(input.ChecksumAlgorithm).toBe("SHA256");
    }
  });

  it("ignores sets without a manifest when finding the latest", async () => {
    const { latestBackupSet } = await import("../scripts/ops/backup-s3");
    send.mockResolvedValueOnce({ Contents: [
      { Key: "daily/20261212T213000Z/crm.dump.age" }, { Key: "daily/20261212T213000Z/manifest.json" },
      { Key: "daily/20261213T213000Z/crm.dump.age" }, // incomplete: no manifest
    ] });
    expect(await latestBackupSet("daily")).toBe("daily/20261212T213000Z");
  });
});
// makeSetDir: write the given files into a fresh mkdtemp folder and return its path.
```

  Run `npx vitest run tests/backup-s3.test.ts`. It fails: the module doesn't exist.

- [ ] **Step 2: implement** `scripts/ops/backup-s3.ts`:
  - Paginate `ListObjectsV2` for `latestBackupSet`.
  - Stream uploads from disk; dumps can be gigabytes, so don't `readFileSync` the whole file.
  - Compute SHA-256 while streaming and compare it with the manifest.
  - `getBackupSet` writes to `<dir>/<name>.part`, then renames it.
- [ ] **Step 3: smoke.** Write `scripts/backup-s3-smoke.ts`, modelled on `scripts/s3-storage-smoke.ts`. It checks:
  - SigV4 for ap-south-1;
  - the SSE-KMS headers;
  - the `If-None-Match: *` header (the stand-in returns 412 on an existing key; assert the CLI exits non-zero and nothing is overwritten);
  - manifest-last ordering;
  - a download whose checksum matches;
  - a tampered object, which must fail with `BACKUP_CHECKSUM_MISMATCH`;
  - `latest` skipping an incomplete set;
  - `check-age` stale and fresh.

**Verify:**
```zsh
npx vitest run tests/backup-s3.test.ts
npx tsx scripts/backup-s3-smoke.ts
npx tsc --noEmit -p . --incremental false
npx eslint scripts/ops/backup-s3.ts scripts/backup-s3-smoke.ts tests/backup-s3.test.ts
```

**Manual check:** none (no UI). B1-5 runs the CLI against the real bucket.

---

### Task B1-2: `backup-offsite.sh` nightly orchestrator and the `backup` compose service (fixes: OPS-1, PA-12, OPS-11 part)

**Why:** One script, run by cron every night, must produce a complete encrypted set, upload it, verify it and report success or failure to the uptime monitor. When anything fails it must leave no plaintext behind.

**Files:**
- Create: `deploy/vps/scripts/backup-offsite.sh`, in bash. **It must run on macOS's bash 3.2 for the tests:** no `mapfile`, associative arrays or `${var,,}`.
- Create: `deploy/vps/backup.env.example`. It documents `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, `BACKUP_S3_KMS_KEY_ID`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `BACKUP_AGE_RECIPIENT`, `BACKUP_AGE_IDENTITY_FILE=/etc/unnatify/backup.agekey`, `BACKUP_HEARTBEAT_URL` and `RESTORE_HEARTBEAT_URL`.
- Modify: `deploy/vps/docker-compose.yml`. Add a `backup` service:
  - `profiles: ["ops"]`;
  - `image: ${CRM_IMAGE:-unnatify-crm}:${CRM_VERSION:-local}`;
  - `env_file: [.env.backup]`, **not** `.env`;
  - `volumes: ["./backups:/backups"]`;
  - `networks: [backup-egress]`, a new network that needs outbound HTTPS only;
  - no `depends_on`;
  - `command: ["node_modules/.bin/tsx", "scripts/ops/backup-s3.ts"]`.

  The files tarball is made by `docker run --rm -v <project>_app-storage:/data:ro …`, so the `backup` service never mounts `app-storage`. Resolve the volume name with `docker volume ls --filter label=com.docker.compose.volume=app-storage -q`, not by guessing the project name.
- Modify: `deploy/vps/scripts/backup-postgres.sh`, **header comment only**. Point to `backup-offsite.sh` as the supported nightly path, and keep the script for manual on-host dumps.
- Create: `tests/helpers/shell-stubs.ts` (a shared helper; B2-4 and B3-2 reuse it).
- Create: `tests/backup-offsite-script.test.ts`.
- Modify: `scripts/check-env-documented.js` **only if** `npm run env:check` starts failing. It scans `src/**` and `scripts/worker.ts`, so it shouldn't.

**Interfaces:**
- **Usage:** `backup-offsite.sh [--label daily|predeploy] [--tag <text>]`. The default is `daily`. `predeploy` is used by B2-4's deploy and goes to `predeploy/<stamp>-<tag>/`.
- **Exit codes:**

  | Code | Meaning |
  |---|---|
  | 0 | uploaded and verified |
  | 2 | usage or configuration error |
  | 3 | dump failed |
  | 4 | encryption failed |
  | 5 | upload failed |
  | 6 | another run holds the lock |
  | 7 | not enough free disk |

- **Heartbeat:** when `BACKUP_HEARTBEAT_URL` is set, the script runs `curl -fsS -m 10 --retry 3` against `<url>/start` at the beginning, `<url>` on success, and `<url>/fail` (with the exit code as the body) on failure. A heartbeat that can't be sent never changes the exit code.
- **The admin role for dumps:** `${POSTGRES_ADMIN_USER:-$POSTGRES_USER}`. B2-5 introduces `POSTGRES_ADMIN_USER`.

**Steps the script performs, in order:**
1. **Lock** with `mkdir "$VPS_DIR/backups/.offsite.lock"` (portable). Remove it in an `EXIT` trap. If the folder already exists, exit 6.
2. **Load configuration:**
   - `.env` for the `POSTGRES_*` / `UNNATIVIDYA_POSTGRES_DB` / `FILE_STORAGE_DRIVER` keys only, read with `grep`/`cut` the way `setup-unnatividya-db.sh` does (`env_value`). Values with spaces break `source`;
   - `.env.backup`, for `BACKUP_AGE_RECIPIENT` and `BACKUP_HEARTBEAT_URL`.
   - Refuse (exit 2) without `BACKUP_AGE_RECIPIENT`. **Encryption is never optional.**
3. **Free disk check:** refuse (exit 7) when free space on the backups filesystem is under twice the size of the previous set, or 5 GB on the first run.
4. **Staging:** `umask 077`, `STAGE="$VPS_DIR/backups/staging/$STAMP"`.
5. **Database:**
   - `docker compose exec -T postgres pg_dumpall -U "$ADMIN" --globals-only > "$STAGE/globals.sql"`;
   - `docker compose exec -T postgres pg_dump -U "$ADMIN" -d "$POSTGRES_DB" -Fc -f "/backups/staging/$STAMP/crm.dump"`;
   - then `pg_restore --list` on the dump as an integrity check;
   - the same for the website database when it is configured.
6. **Files**, after the database dump, so every `FileObject` row in the dump has its file. When `FILE_STORAGE_DRIVER` is `local` (or unset), `docker run --rm -v "$VOL":/data:ro -v "$STAGE":/out alpine:<pinned> tar -C /data -czf /out/files.tar.gz .`. **Pin the alpine tag**, as B2-2 does for the other images. Otherwise write `files-in-s3.txt`.
7. **Environment:** copy `.env` to `$STAGE/env`.
8. **Encrypt:** `age -r "$BACKUP_AGE_RECIPIENT" -o X.age X` for each file, then `shred -u` (or `rm -f` where `shred` doesn't exist) on every plaintext file **immediately**.
9. **Manifest:** write `manifest.json` (fields in the section summary). Compute each SHA-256 with `sha256sum`, or `shasum -a 256` on macOS.
10. **Upload:** `docker compose --profile ops run --rm --no-deps backup node_modules/.bin/tsx scripts/ops/backup-s3.ts put-set "/backups/staging/$STAMP" "$LABEL/$STAMP"`.
11. **Keep locally** the last 2 encrypted sets, for a fast restore after a bad deploy. Delete older local staging sets.
12. **Report:** send the success heartbeat.

  On any failure the `EXIT` trap removes plaintext files in `$STAGE`, sends `/fail` and keeps the encrypted files for inspection.

- [ ] **Step 1: shared helper.** Create `tests/helpers/shell-stubs.ts`:

```ts
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// A fake VPS folder (deploy/vps with scripts/, .env, .env.backup) plus stub binaries that log
// every call. Scripts are copied in, so they resolve VPS_DIR from their own location as in production.
export function fakeVps(scripts: string[], files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "phase-b-vps-"));
  const vps = join(root, "deploy/vps");
  mkdirSync(join(vps, "scripts"), { recursive: true });
  for (const script of scripts) cpSync(script, join(vps, "scripts", script.split("/").pop()!));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(vps, name), body);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "calls.log");
  writeFileSync(log, "");
  return {
    root, vps, bin, log,
    stub(name: string, body = "exit 0") {
      const file = join(bin, name);
      writeFileSync(file, `#!/bin/bash\nprintf '%s\\n' "${name} $*" >> "${log}"\n${body}\n`);
      chmodSync(file, 0o755);
    },
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    // Every variable is passed explicitly; nothing is inherited from the developer's shell.
    run(script: string, args: string[], env: Record<string, string> = {}) {
      return spawnSync("/bin/bash", [join(vps, "scripts", script), ...args], {
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, ...env },
        encoding: "utf8",
      });
    },
  };
}
```

- [ ] **Step 2: failing test.** Create `tests/backup-offsite-script.test.ts`. The stubs:
  - `docker`: when its arguments contain `pg_dump`, write `FAKE` to the host path that matches the `-f` argument (map `/backups/` to `$VPS/backups/`); when they contain `pg_dumpall`, echo `-- roles`; when they contain `put-set`, exit `$UPLOAD_EXIT` (default 0);
  - `age`: copy the input to the `-o` path;
  - `curl`: log only;
  - `df`: print enough free space.

  The cases:

```ts
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fakeVps } from "./helpers/shell-stubs";

const SCRIPT = "deploy/vps/scripts/backup-offsite.sh";
const ENV_FILE = "POSTGRES_DB=crm\nPOSTGRES_USER=crm_app\nFILE_STORAGE_DRIVER=local\n";
const BACKUP_ENV = "BACKUP_AGE_RECIPIENT=age1test\nBACKUP_HEARTBEAT_URL=https://hc.example/abc\n";

describe("backup-offsite.sh (OPS-1)", () => {
  it("refuses to run without an age recipient (encryption is never optional)", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": "" });
    ["docker", "age", "curl", "df"].forEach((name) => vps.stub(name));
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status).toBe(2);
    expect(vps.calls().some((call) => call.includes("pg_dump"))).toBe(false);
  });

  it("dumps the database before the files, encrypts, uploads, then reports success", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps); // docker/age/curl/df stubs described above
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status, result.stderr).toBe(0);
    const calls = vps.calls();
    const at = (needle: string) => calls.findIndex((call) => call.includes(needle));
    expect(at("pg_dumpall")).toBeLessThan(at("pg_dump -U"));
    expect(at("pg_dump -U")).toBeLessThan(at("tar -C /data"));
    expect(at("age -r age1test")).toBeLessThan(at("put-set"));
    expect(calls.at(-1)).toMatch(/^curl .*https:\/\/hc\.example\/abc$/);
  });

  it("leaves no plaintext and reports /fail when the upload fails", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps, { uploadExit: 1 });
    const result = vps.run("backup-offsite.sh", []);
    expect(result.status).toBe(5);
    const staging = join(vps.vps, "backups/staging");
    const leftovers = existsSync(staging) ? readdirSync(staging, { recursive: true }).map(String) : [];
    expect(leftovers.filter((name) => /\.(dump|sql|tar\.gz)$|(^|\/)env$/.test(name))).toEqual([]);
    expect(vps.calls().some((call) => call.includes("hc.example/abc/fail"))).toBe(true);
  });

  it("exits 6 when another run holds the lock", () => {
    const vps = fakeVps([SCRIPT], { ".env": ENV_FILE, ".env.backup": BACKUP_ENV });
    stubHappyPath(vps);
    require("node:fs").mkdirSync(join(vps.vps, "backups/.offsite.lock"), { recursive: true });
    expect(vps.run("backup-offsite.sh", []).status).toBe(6);
  });
});
```

  Run it. It fails: the script doesn't exist.

- [ ] **Step 3: implement** the script and the compose service. Then run `bash -n deploy/vps/scripts/backup-offsite.sh`, and `shellcheck` if it is installed.

**Verify:**
```zsh
npx vitest run tests/backup-offsite-script.test.ts
bash -n deploy/vps/scripts/backup-offsite.sh
# Only if Docker is installed locally; otherwise B1-5 checks it on the VPS:
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env.example config --quiet
npx eslint tests/backup-offsite-script.test.ts tests/helpers/shell-stubs.ts
```

**Manual check:** on the VPS, during B1-5.

---

### Task B1-3: `backup-restore-test.sh`, weekly restore from S3 into a throwaway PostgreSQL (fixes: OPS-1)

**Why:** A backup only counts once it has been restored. The test must use a copy pulled **from the bucket**, restore the roles as well as the data, and check that the files archive matches the database. It must never touch the production cluster's data.

**Files:**
- Create: `deploy/vps/scripts/backup-restore-test.sh` (bash, 3.2-compatible).
- Create: `tests/backup-restore-test-script.test.ts`, using `tests/helpers/shell-stubs.ts`.
- Keep: `deploy/vps/scripts/verify-backup-restore.sh`, unchanged, for checking a local file by hand. Copy its count queries into the new script rather than refactoring the old one.

**Interfaces:**
- **Usage:** `backup-restore-test.sh [--prefix daily/<stamp>]`. The default is the newest complete `daily/` set.
- **Exit codes:**

  | Code | Meaning |
  |---|---|
  | 0 | passed |
  | 2 | configuration error |
  | 3 | download or checksum failed |
  | 4 | decryption failed |
  | 5 | restore failed |
  | 6 | a sanity check failed |

- **Heartbeat:** `RESTORE_HEARTBEAT_URL`, sent the same way as in B1-2.
- **The throwaway server:**

  ```zsh
  docker run -d --name "unnatify-restore-test-$STAMP" --network none --memory 2g --cpus 1 \
    -e POSTGRES_USER=restore_admin -e POSTGRES_PASSWORD=<random hex> <the postgres image tag from docker-compose.yml>
  ```

  It has **no network**, and is removed in an `EXIT` trap with `docker rm -f`. It never uses the production `postgres` container or its volume.

**Steps:**
1. Run `latest daily` with the CLI (unless `--prefix` was given), then `get-set` into `backups/restore-test/$STAMP` through the `backup` service. Checksums are verified there.
2. Decrypt each file with `age -d -i "$BACKUP_AGE_IDENTITY_FILE"`. When D1 keeps the key off the server, this step needs the key provided at run time; see D1's amendment.
3. Start the throwaway container and wait for `pg_isready`.
4. Copy the files in with `docker cp`, then:
   - `psql -f globals.sql`;
   - `createdb -O crm_app crm` (after hardening the owner is `crm_owner`; read it from the dump's `pg_restore --list`);
   - `pg_restore --exit-on-error -d crm crm.dump`, **with** owners, which proves the roles restore too.
5. **Sanity checks**, each of which fails the run:
   - `Tenant`, `User` and `SchemaMigration` (APPLIED) counts are above 0;
   - the latest `SchemaMigration.id` equals `manifest.latestMigration`;
   - `pg_restore` exited 0.
6. **Files** (when `files.tar.gz` is present):
   - `tar -tzf` succeeds, and its entry count equals `manifest.fileCount`;
   - 20 random `FileObject."storageKey"` values from the restored database appear in the tar listing (only rows created before the dump's timestamp).
7. **`env`:** decrypt it, and check that it contains a non-empty `MARKETPLACE_SECRET_ENCRYPTION_KEY=` line and a `JWT_SECRET=` line. **Never print values.**
8. **Clean up:** remove every decrypted file and the container, then send the heartbeat. Print a one-line JSON summary: counts, duration, set prefix.

- [ ] **Step 1: failing test.** `tests/backup-restore-test-script.test.ts`, with stubs for `docker`, `age`, `curl` and `tar`. The cases:
  - the container is always created with `--network none` and removed even when the restore fails; the `docker rm -f` call is present after a forced `pg_restore` failure;
  - the latest-migration mismatch exits 6;
  - a decrypted plaintext file never remains after success or failure;
  - the production `postgres` service is never the target of `pg_restore` (no `compose exec -T postgres pg_restore` call).

  Run it. It fails: the script doesn't exist.

- [ ] **Step 2: implement.**

**Verify:**
```zsh
npx vitest run tests/backup-restore-test-script.test.ts
bash -n deploy/vps/scripts/backup-restore-test.sh
```

**Manual check:** on the VPS, during B1-5. Time it and record the duration and peak memory (`docker stats --no-stream`) in the ledger, for B2's memory budget.

---

### Task B1-4: Runbooks, plus fixed restore commands in the docs (fixes: OPS-2, DOC-2)

**Why:** In a real incident, people follow the docs. Today the docs give a restore command that fails, and say nothing about a new host, the keys or the `.env`.

**Files:**
- Create: `docs/runbooks/BACKUP_AND_RESTORE.md`. Sections:
  1. one-time setup (the B1-0 checklist);
  2. what runs and when (cron lines below);
  3. how to read the heartbeats and logs;
  4. restoring one table or one workspace's rows into a scratch database (never into production);
  5. **full disaster restore into production**, with web and worker stopped and `RESTORE_ALLOW_PRODUCTION_TARGET=yes`;
  6. key custody per D1: who holds the `age` key and the KMS key, and how to rotate the `age` key (new recipient; old sets stay readable with the old key for 30 days);
  7. what is deliberately not backed up (Redis, Caddy certificates) and why.
- Create: `docs/runbooks/REBUILD_ON_NEW_HOST.md`. A from-zero checklist with a 4-hour target:
  1. a new Ubuntu VPS in India, with Docker and the compose plugin, `age`, chrony and a swap file (B2-2);
  2. check out the repo at the version in `manifest.json` (`CRM_VERSION`);
  3. restore `.env` from `env.age`, and `.env.backup` and `.env.db-admin` from the password manager;
  4. `docker login ghcr.io`, then pull the CRM image. **Voice-bot and ml-service are still built on the server** (OPS-2, phase F publishes them). Build them, or leave them stopped; the voice bot is off at launch;
  5. start `postgres` alone, then restore globals and the databases;
  6. restore the files into `app-storage` (local mode);
  7. run `deploy.sh` with `SKIP_MIGRATE=1` and the manifest's version;
  8. move DNS (Caddy issues certificates; note the Let's Encrypt rate limits);
  9. checks: `/api/health`, a sign-in, a file download, a worker heartbeat;
  10. re-enable the cron jobs.
- Modify: `docs/VPS_DEPLOYMENT.md`.
  - Part 8 (lines ~455–585): fix every `restore-postgres.sh` example to `restore-postgres.sh <backup> <target_db>`;
  - replace the manual cron instructions with links to the two runbooks;
  - remove "Back up … off-VPS periodically, left to the operator".
- Modify: `deploy/vps/README.md`, lines 38, 48, 103–121. Use two-argument restore examples, `deploy.sh` instead of `up -d --build`, and a link to the runbooks.

**Cron lines (in the runbook; installed in B1-5):**
```cron
# /etc/cron.d/unnatify-crm  (times in UTC; 21:30 UTC = 03:00 IST)
30 21 * * *  root  /opt/unnatify-crm/deploy/vps/scripts/backup-offsite.sh >> /var/log/unnatify-backup.log 2>&1
0 23 * * 6   root  /opt/unnatify-crm/deploy/vps/scripts/backup-restore-test.sh >> /var/log/unnatify-restore-test.log 2>&1
```
Add a logrotate stanza for the two logs (weekly, keep 8, compress).

- [ ] **Step 1: "failing test"** for docs: `grep -n "restore-postgres.sh [^ ]*\.dump\s*$" docs/VPS_DEPLOYMENT.md deploy/vps/README.md` must print nothing after the change. Today it prints lines.
- [ ] **Step 2: write** the runbooks and fix the docs.

**Verify:**
```zsh
/usr/bin/grep -nE 'restore-postgres\.sh [^ ]+\.dump[^ ]*$' docs/VPS_DEPLOYMENT.md deploy/vps/README.md   # expect no output
ls docs/runbooks/BACKUP_AND_RESTORE.md docs/runbooks/REBUILD_ON_NEW_HOST.md
```

**Manual check:** the owner reads both runbooks once and confirms each step names a real command or console page.

---

### Task B1-5: Production enablement and a timed rebuild rehearsal (operator; gate for B2-6)

**Why:** The owner's go-live rule is "off-server backups **and a tested restore**" before the restricted-login release. This task produces that evidence.

**Preconditions:** B1-0 done. Deploy B-1 (index §3) has shipped an image that contains `scripts/ops/backup-s3.ts`, plus the compose change.

**Steps (operator on the VPS; the owner is present for the keys):**
1. `docker compose --profile ops run --rm --no-deps backup node_modules/.bin/tsx scripts/ops/backup-s3.ts latest daily`. It should print "none" and exit 0, which proves the credentials and network.
2. Run `deploy/vps/scripts/backup-offsite.sh` by hand. Then check with `aws s3api head-object --bucket <b> --key daily/<stamp>/crm.dump.age`: `ServerSideEncryption` must be `aws:kms`.
3. Run `deploy/vps/scripts/backup-restore-test.sh` by hand. It must exit 0. Record the duration and peak memory.
4. Install the `/etc/cron.d/unnatify-crm` lines and the logrotate stanza.
5. **After 7 nights:** 7 complete `daily/` sets exist, the restore test has run once from cron, and every heartbeat is green.
6. **Rebuild rehearsal**, done once:
   - follow `REBUILD_ON_NEW_HOST.md` on a scratch machine: a temporary small VPS in Mumbai, or a laptop with Docker, without moving DNS (skip step 8);
   - time it, and fix the runbook wherever it was wrong;
   - destroy the scratch machine and its decrypted data afterwards.
7. Record in the ledger: the dates, the set prefixes, the restore duration, the rehearsal duration, and any runbook fixes.

**Verify:** the ledger lines above exist. `backup-s3.ts check-age daily 26` exits 0.

**Manual check:** the owner opens the S3 console and sees the sets, and confirms that the objects can't be deleted with the backup user's keys. The operator runs `aws s3api delete-object` with that profile and expects `AccessDenied`.
