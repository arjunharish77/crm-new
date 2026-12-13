# B1 report: off-server backups and tested restore (B1-1 to B1-4)

**Date:** 2026-12-13. **Scope:** phase B tasks B1-1, B1-2, B1-3 and B1-4 (= Communications P0 group 6). B1-0 (owner AWS setup) and B1-5 (production evidence) are not done here. **State:** implemented and tested locally (unit tests, a stand-in S3 smoke, shell-stub script tests, and one native end-to-end rehearsal on a disposable PostgreSQL 16). **Not deployed. Not run against Docker, real AWS or a real `age`.**

Coordinator corrections applied during the task:
- **The master key stays out of backups** (spec §19 / [G5 contract](../../communications-phase-0/G5_CREDENTIAL_CONTRACT.md)). `env.age` is written without `MARKETPLACE_SECRET_ENCRYPTION_KEY` and `FILE_DOWNLOAD_SIGNING_SECRET`.
- The restore test proves the **live** key opens the restored sealed values, instead of looking for the key in the backup.
- The rebuild runbook restores the key from its offline copy.

## 1. Files

**Created**
| File | Task | What |
|---|---|---|
| `scripts/ops/backup-s3.ts` | B1-1 | Backup-bucket CLI and module: `put-set`, `latest`, `get-set`, `check-age` |
| `tests/backup-s3.test.ts` | B1-1 | 13 unit tests (S3 client mocked) |
| `scripts/backup-s3-smoke.ts` | B1-1 | Real AWS SDK against a stand-in S3 on 127.0.0.1 and the real CLI as child processes; 26 checks; no database (CI's smoke loop can run it) |
| `deploy/vps/scripts/backup-offsite.sh` | B1-2 | Nightly orchestrator (bash 3.2) |
| `deploy/vps/backup.env.example` | B1-2 | Template for `deploy/vps/.env.backup` |
| `tests/helpers/shell-stubs.ts` | B1-2 | Shared fake-VPS and stub-binary helper (B2-4 and B3-2 reuse it) |
| `tests/backup-offsite-script.test.ts` | B1-2 | 15 script tests |
| `deploy/vps/scripts/backup-restore-test.sh` | B1-3 | Weekly restore test (bash 3.2) |
| `scripts/ops/secret-key-check.ts` | B1-3 | Opens sealed `v1:` values with the live key read from stdin; prints counts only |
| `tests/secret-key-check.test.ts` | B1-3 | 4 tests (real `secret-encryption.ts`) |
| `tests/backup-restore-test-script.test.ts` | B1-3 | 12 script tests |
| `docs/runbooks/BACKUP_AND_RESTORE.md` | B1-4 | Setup (B1-0 checklist with AWS CLI commands and policy JSON), schedule, heartbeats and logs, partial restore, disaster restore, key custody, what isn't backed up |
| `docs/runbooks/REBUILD_ON_NEW_HOST.md` | B1-4 | From-zero rebuild, 4-hour target; master key from the offline copy |
| `docs/phase-b/reports/B1-report.md` | — | This report |

**Modified (existing files)**: see §8.

Not modified: `src/lib/server/**` (read-only reuse: `secret-encryption.ts` is imported by `secret-key-check.ts`), `src/lib/storage/*`, telephony, `package.json` (**no new dependency**), `scripts/check-env-documented.js` (not needed: the new variables are only read by `scripts/ops/*` and shell scripts, which it doesn't scan).

## 2. How to run

```zsh
export PATH=/Users/arjunh/.npm/_npx/17533ff5f2b7389f/node_modules/node/bin:$PATH   # Node 24
npx vitest run tests/backup-s3.test.ts tests/secret-key-check.test.ts tests/backup-offsite-script.test.ts tests/backup-restore-test-script.test.ts
npx tsx scripts/backup-s3-smoke.ts
bash -n deploy/vps/scripts/backup-offsite.sh && bash -n deploy/vps/scripts/backup-restore-test.sh
```

On the VPS (after deploy B-1 and B1-0):

```bash
cd /opt/unnatify-crm
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
sudo $DC --profile ops run --rm --no-deps backup node_modules/.bin/tsx scripts/ops/backup-s3.ts latest daily     # "none" on a new bucket
sudo deploy/vps/scripts/backup-offsite.sh                                   # exit 0; last line {"ok":true,"prefix":"daily/…",…}
sudo deploy/vps/scripts/backup-offsite.sh --label predeploy --tag sha-1a2b3c4   # what B2-4's deploy.sh will call
sudo deploy/vps/scripts/backup-restore-test.sh                              # exit 0; last line {"ok":true,…,"memAfterRestore":…}
sudo deploy/vps/scripts/backup-restore-test.sh --prefix daily/20261213T213000Z
sudo $DC --profile ops run --rm --no-deps backup node_modules/.bin/tsx scripts/ops/backup-s3.ts check-age daily 26
```

CLI commands:
- `put-set <dir> <prefix>`;
- `latest <daily|predeploy>`: prints the bare prefix, or `none`;
- `get-set <prefix> <dir>`;
- `check-age <root> <maxHours>`: exits 1 when stale.

Errors print one JSON line on stderr (`{"ok":false,"error":"<CODE>",…}`).

Exit codes:
- `backup-offsite.sh`: 0 ok · 2 config · 3 dump · 4 encrypt · 5 upload · 6 locked · 7 disk.
- `backup-restore-test.sh`: 0 ok · 2 config · 3 download/checksum/no set · 4 decrypt · 5 restore · 6 sanity.

Cron and logrotate lines are in BACKUP_AND_RESTORE §2 (installed in B1-5).

## 3. What the owner must set up (B1-0; full commands in BACKUP_AND_RESTORE §1)

1. **KMS key** `alias/unnatify-crm-backups` in ap-south-1, automatic rotation on. Separate from any app-files key.
2. **Bucket** `unnatify-crm-backups-<account-id>`:
   - created with `--object-lock-enabled-for-bucket` (D2: **only possible at creation**);
   - default retention GOVERNANCE 30 days;
   - all public access blocked, ACLs disabled;
   - default SSE-KMS with the backup key;
   - a TLS-only bucket policy.
3. **Lifecycle:** `daily/` and `predeploy/` 30 days, `logs/` 180 days; noncurrent versions removed 1 day after becoming noncurrent; expired delete markers cleaned.
4. **IAM user** `unnatify-crm-backup`. Inline policy `backup`:
   - `s3:PutObject`, `s3:GetObject`, `s3:GetObjectAttributes` on `bucket/*`;
   - `s3:ListBucket` on the bucket;
   - `kms:GenerateDataKey` and `kms:Decrypt` on the key.
   - **No delete, no retention change, no governance bypass.** The JSON is in the runbook §1.4. Access key rotated every 90 days.
5. **`age` key (D1):**
   - `age-keygen` on the laptop;
   - keep it in the password manager and as a sealed printout;
   - install it as `/etc/unnatify/backup.agekey` (root, 0400);
   - put the public key in `.env.backup` as `BACKUP_AGE_RECIPIENT`.
6. **VPS:**
   - `apt-get install -y age`;
   - `deploy/vps/.env.backup` from `deploy/vps/backup.env.example`, root, mode 0600;
   - Better Stack heartbeat URLs once B3-0 exists (optional at first).
7. **Password manager entries:** `.env`, `.env.backup`, the `age` key, and **the master key plus `FILE_DOWNLOAD_SIGNING_SECRET` as their own entry**, plus a sealed printout. A rebuild can't get these from a backup.
8. OPS-13: delete or encrypt `db-dumps/supabase-*.sql` (owner only).

## 4. Test results (2026-12-13, Node 24.24.0, macOS bash 3.2.57)

| Check | Result |
|---|---|
| `npx vitest run` on the 4 new test files | **44 passed** (backup-s3 13, secret-key-check 4, backup-offsite-script 15, backup-restore-test-script 12) |
| `npx tsx scripts/backup-s3-smoke.ts` | **26 checks passed**: SigV4 for ap-south-1; SSE-KMS headers; `If-None-Match: *` with a 412 → CLI exit 1 and the object unchanged; manifest last; HEAD verification; paginated listing; `latest` skipping an incomplete set; download match; a tampered object → `BACKUP_CHECKSUM_MISMATCH`, no file left; `check-age` fresh, stale and none; app bucket, plaintext and missing-KMS refusals; no secret in any output |
| `npx tsc --noEmit -p . --incremental false` | **exit 0** |
| `npx eslint` on the 8 new TS files | **exit 0** |
| `bash -n` on both scripts (bash 3.2) | ok |
| **Native end-to-end rehearsal** on a disposable PG16.14 cluster, 127.0.0.1:55417 | **passed**; details below |
| `docker compose … config --quiet` | **not run: Docker isn't installed here.** B1-5 runs it on the VPS |
| `shellcheck` | not installed |
| full `npx vitest run` | not run (the coordinator runs it) |

Native rehearsal:
- **Setup.** A real migrated `crm` database (169 migration files) was seeded with a tenant, a role, a user whose `mfaSecret` is sealed with a test key, a `FileObject` and an extra login role holding a grant. A small `docker` shim (`/private/tmp/claude-502/-Users-arjunh-Documents-crm/6ca1a686-6231-40d6-b1cd-827aaf09fe43/scratchpad/b1-rehearsal-shim/`) mapped the scripts' container calls onto the local PG16 binaries. `age` was a copy stub.
- **Backup run.** The real `backup-offsite.sh` made a set: real `pg_dumpall --globals-only`, `pg_dump -Fc`, `pg_restore --list` and a files tarball. The env copy had the master key and the `JWT_SECRET` line sharing its value removed. The manifest was accepted by the real `backup-s3.ts put-set` validation.
- **Restore run.** The cluster was destroyed and a fresh one created with only `restore_admin`. The real `backup-restore-test.sh` then:
  - restored the roles and `pg_restore --create --exit-on-error` with owners (database and tables owned by `crm_app`, the extra role's grant kept);
  - passed the counts and the latest-migration match (`0168_telephony_disposition_push.sql`) and the files sample;
  - had the live key open the real sealed value through `secret-key-check.ts`;
  - exited 0 and left no files.
  - The live key never appeared in the call log.
- **Negative control.** With a different live key the run failed with exit 6, leaving only encrypted files.
- **Bug found.** The rehearsal found and fixed a real bug that the stub tests had missed: psql printed `CREATE FUNCTION` into the sealed-value sample. A regression case was added.
- **Cleanup.** The cluster was stopped and deleted afterwards (`pg_isready` on 55417: no response).

## 5. Rulings (deviations and judgement calls)

- Ruling: master key excluded from backups — spec §19 / G5 contract — cost: a rebuild needs the offline key copy. `env.age` drops `MARKETPLACE_SECRET_ENCRYPTION_KEY`, `FILE_DOWNLOAD_SIGNING_SECRET` **and any line whose value equals the master key** (the install guide set it equal to `JWT_SECRET`). The script refuses (exit 3) if the value is still present. The manifest lists only the removed key names (`envRemovedKeys`).
- Ruling: the restore test checks that the env copy has no master key and that the live key (from the server's `.env`, piped on stdin into the CRM image with `--network none`) opens up to 5 sealed `v1:` values sampled from the restored database; this replaces plan step 7's "env contains `MARKETPLACE_SECRET_ENCRYPTION_KEY=`" — coordinator correction / G5 §3.4 — cost: a database with no sealed values yet passes with `sealedChecked: 0` (logged) until G5's `SecretKeyCheck` canary exists; G5 step 4 (key leaves `.env`) must land together with step 5 (this check moves to the keyring), or the restore test exits 2.
- Ruling: the restore test's env check requires a `POSTGRES_PASSWORD=` line instead of `JWT_SECRET=` — `JWT_SECRET` is legitimately removed when it shares the master key — cost: none known.
- Ruling: `latest` prints the bare prefix or `none`, not JSON — B1-5 step 1 expects "none" and the shell scripts read it without jq — cost: one command's output differs from the others.
- Ruling: `put-set` uploads only `*.age`, `manifest.json` and `files-in-s3.txt`, and requires the manifest to list every file with matching size and SHA-256 before sending anything (`BACKUP_PLAINTEXT_REFUSED`, `BACKUP_MANIFEST_MISMATCH`) — a script bug can never ship plaintext — cost: a new file type needs the allow-list changed. The plan's sample test used `"{}"` as the manifest; the tests use a real one.
- Ruling: after upload every object is HEAD-checked (size, SHA-256 in checksum mode, SSE type) — confirms what S3 holds, as B1-5 step 2 does by hand — cost: one extra request per object (needs `s3:GetObject`, already granted).
- Ruling: single PUT per file; files over 5 GiB fail with `BACKUP_FILE_TOO_LARGE` — no multipart upload yet (no new dependency) — cost: when a dump passes 5 GiB, backups fail loudly until multipart is added.
- Ruling: the restore uses `pg_restore --create` into `postgres` instead of `createdb -O <owner>` + `pg_restore` — the database comes back with its recorded name, owner and database-level grants, with no owner guessing — cost: the throwaway database is named as in production (harmless: separate server, no network).
- Ruling: the backup script passes `-e FILE_STORAGE_S3_BUCKET=<value from .env>` to the `backup` run — that container only sees `.env.backup`, so the app-bucket refusal would otherwise never fire — cost: none.
- Ruling: the `backup` compose service runs as `user: "0:0"` with `cap_drop: [ALL]` and `no-new-privileges` — the staging folders are root 0700 with 0600 files written by root (cron and the postgres container) — cost: root inside a container whose only mount is `./backups`.
- Ruling: `env_file` for the `backup` service uses `required: false` — `deploy.sh` and every other compose command keep working on a server without `.env.backup` — cost: needs Compose ≥ 2.24 (Jan 2024); B1-5's `docker compose config` catches an older one.
- Ruling: a lock older than 12 hours is taken over — a crash or reboot must not silently stop every later night — cost: a run that genuinely takes over 12 hours could overlap.
- Ruling: exits 2, 6 and 7 also send `/fail` when the heartbeat URL is known — a stuck lock or full disk must alert — cost: an overlapping manual run raises an alert that the next success clears.
- Ruling: the `app-storage` volume is found by its compose label; zero or several matches → exit 3, with the override `BACKUP_APP_STORAGE_VOLUME` — never guess the project name — cost: one manual setting on an unusual host.
- Ruling: the tar step uses `alpine:3.20.3` (overridable with `BACKUP_ALPINE_IMAGE`), run with `--network none` and the volume read-only — B2-2 hasn't picked the shared pin yet — cost: B2-2 should align the tag.
- Ruling: `manifest.createdAt` is taken before the database dump; the restore samples only `FileObject` rows created before it — rows in the dump then have their files in the later tarball — cost: a file deleted between dump and tar, or an orphan row, fails the test (a false alarm worth investigating).
- Ruling: the manifest has one top-level key per line and the restore script reads it with `sed` — the host has no jq or node — cost: the two scripts share a format (both sides are tested, and the native rehearsal used the real output).
- Ruling: rotating the `age` key appends the new private key to `/etc/unnatify/backup.agekey` and removes the old after 31 days — one identity file reads both old and new sets — cost: none.
- Ruling: decrypted files also stay out of the logs; the restore test's `memAfterRestore` is one `docker stats` sample after the restore, not a true peak — cost: B1-5 should still watch `docker stats` by hand once for B2's memory budget.

## 6. Limits

- **Nothing here has run against Docker, real AWS or a real `age`.** The scripts' docker calls were checked with stubs and a native shim, not real containers. Unproven until B1-5:
  - the compose service and `docker compose run` behaviour;
  - `docker cp` into the throwaway container, and the image's `pg_isready` timing;
  - real `age` encryption and decryption.
- **Object Lock + `If-None-Match`** together on a real bucket are unverified (B1-5 step 2). The SDK version supports the header.
- **Better Stack `/start`:** if unsupported, the scripts log a warning each run and carry on (confirm at B3-0).
- The CRM image must contain `scripts/ops/*` and `tsx` (it copies `scripts/` and `node_modules/`). The restore test's key check runs `${CRM_IMAGE}:${CRM_VERSION}` from `.env`, which must be present on the host.
- **Sealed-value check:**
  - It samples columns whose names suggest secrets. A secret column named otherwise is not sampled.
  - On a large database the scan of those columns could be slow (`limit 2` per column; it scans fully only where no sealed value exists).
  - It understands `v1:` only; G5's `v2` needs this check updated (G5 step 5).
- Website database: the backup dumps it and the restore test restores it (exit 5 on failure), but runs no website sanity checks.
- Files in S3 mode are not copied (by design: the app bucket's versioning). Moving local files into S3 is Communications group 5.
- RPO 24 h; no WAL archiving (deferred to about 10 customers).
- The full vitest suite, `npm run lint:crm`, `docker compose config` and shellcheck were not run by this task.

## 7. Blocked on the owner

- **B1-0** (everything in §3): bucket with Object Lock at creation, KMS key, IAM user and policy, `age` key and its offline copies, the separate master-key offline entry, `.env.backup` on the VPS, `apt-get install age`.
- Deploy B-1 (an image containing `scripts/ops/*`, plus the compose change), then **B1-5**: first manual runs, cron install, 7 nights of evidence, the rebuild rehearsal.
- B3-0 heartbeat URLs (optional for the first runs).

## 8. Edits to existing files (applied after the coordinator's "edits OK", 2026-12-13)

| File | Change | Task |
|---|---|---|
| `deploy/vps/docker-compose.yml` | Adds the `backup` service and declares the `backup-egress` network (with a line in the network comment block). The service has:<br>- `profiles: ["ops"]` and the CRM image;<br>- `env_file` `.env.backup` with `required: false`;<br>- `user: "0:0"`, `cap_drop: [ALL]`, `no-new-privileges`;<br>- `./backups:/backups`, network `backup-egress`, no `depends_on`;<br>- command `tsx scripts/ops/backup-s3.ts`.<br>It parses as YAML; `docker compose config` was not run (no Docker) | B1-2 |
| `deploy/vps/scripts/backup-postgres.sh` | Header comment only: the nightly path is `backup-offsite.sh`; this script is for manual dumps. `sh -n` ok | B1-2 |
| `docs/VPS_DEPLOYMENT.md` | §7.2: two-argument restore plus the production guard. Part 8 Backups: replaced the manual cron and "off-VPS … left to the operator" text with the nightly/weekly description and links to both runbooks, and two-argument restore examples. Rollback paragraph: points to BACKUP_AND_RESTORE §5 and the predeploy sets | B1-4 |
| `deploy/vps/README.md` | Start: `deploy.sh` instead of `up -d --build`. Import: two-argument restore plus the guard. Backup and Restore Rehearsal: the new scripts, the runbook links and two-argument examples | B1-4 |
| `docs/phase-b/LEDGER.md` | `Task B1-1..B1-4: complete` and the rulings | — |

The B1-4 docs check (`/usr/bin/grep -nE 'restore-postgres\.sh [^ ]+\.dump[^ ]*$' docs/VPS_DEPLOYMENT.md deploy/vps/README.md`) prints nothing.
