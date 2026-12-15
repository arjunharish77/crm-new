# Phase B ledger

Plan: [../PHASE_B_PLAN.md](../PHASE_B_PLAN.md) (sections in this folder). Handoff: [HANDOFF.md](HANDOFF.md).

Format, one line per event, newest at the bottom:
- `YYYY-MM-DD HH:MM Task B<n>-<m>: dispatched | implementer DONE | review … | complete` (snapshot names, suite counts, smokes run);
- `Ruling: <what> — <why> — <cost if wrong>`;
- `Decision D<n>: <answer> (owner, <date>)`;
- `Operator evidence:`, followed by pasted outputs (B2-1 baseline, B1-5 backup/restore/rehearsal results, B2-6 `check-db-roles.sql` output). **Never paste secrets, keys, heartbeat URLs or personal data.**

## Setup

2026-12-13 Plan written (docs/PHASE_B_PLAN.md + b1–b4). No code changed. Decisions D1–D11 not asked yet.

Planner rulings (from index §6; the owner may object):
- Ruling: `age` (host apt package) for client-side encryption; upload with the existing `@aws-sdk/client-s3` in a one-off `backup` compose service — authenticated encryption with no new npm dependency; backup keys never reach web/worker — cost if wrong: one more host package to keep updated.
- Ruling: the backup IAM user has no delete right; S3 lifecycle rules enforce the 30 days — a compromised server can't erase backups — cost if wrong: a bad set can't be removed early without the owner's console.
- Ruling: RPO ≤ 24 h, RTO target 4 h; WAL archiving deferred to about 10 customers — matches the owner's "nightly" decision and spec §19 — cost if wrong: up to a day of data lost in a disaster.
- Ruling: alerts are delivered by the external monitor from heartbeats, not sent by the server — a dead server still alerts; no email or WhatsApp credentials on the VPS — cost if wrong: depends on one external service.
- Ruling: automatic restarts only for web and worker, after 3 unhealthy checks — never auto-restart the database, Redis or Caddy — cost if wrong: a hung Redis waits for a human.
- Ruling: after erasure, suppression entries keep the plain normalised address; hashing is handed to Communications P2 — the minimum needed to honour opt-outs without editing Communications-owned send checks — cost if wrong: one address per opted-out person stays stored.
- Ruling: consent `evidence` stores SHA-256 of IP and user agent (salted with tenant id), never raw values — proof without extra personal data — cost if wrong: a weaker link to a specific device in disputes.
- Ruling: platform legal pages are unbranded and not linked from the sign-in page — white-label (phase C) forbids an Unnatify mention in customer workspaces — cost if wrong: customers' staff find the terms only through the contract and the user menu.
- Ruling: the B2-2 memory limits and PostgreSQL flags are starting values, adjusted from the B2-1 measurements — cost if wrong: an early OOM kill or wasted memory until tuned.

## Log

*(empty)*
OWNER (2026-12-13): D1 = A (backup key: a root-only file on the server + a password-manager copy + a sealed printout).
OWNER (2026-12-13): D2 = A (S3 Object Lock, governance, 30 days; set at bucket creation).
OWNER (2026-12-13): D3 = A (Better Stack).
OWNER (2026-12-13): D4 = A (email to the owner + one technical contact, plus phone push for CRM down / Backup failed).
OWNER (2026-12-13): D5 = A (crm_app loses superuser, ownership/DDL, other-database access and TEMP; RLS stays bypassed until phase F).
OWNER (2026-12-13): D6 = B (the owner adapts templates from the facts sheet; lawyer review before the first customer signs).
OWNER (2026-12-13): D7 = A (signed order form/MSA with the DPA; no click-through migration).
OWNER (2026-12-13): D8 = A (notice above Submit, optional unticked per-channel boxes, publishing needs a notice link).
OWNER (2026-12-13): D9 = C (minimal age question/guardian tick, off by default, switchable per form).
OWNER (2026-12-13): D10 = A (mandatory recording notice; 90-day default retention).
OWNER (2026-12-13): D11 = A (retire the website tracker).
ALL PHASE B DECISIONS ANSWERED (D1 A, D2 A, D3 A, D4 A, D5 A, D6 B, D7 A, D8 A, D9 C, D10 A, D11 A). Waiting for the owner's "start phase B".
OWNER (2026-12-13): Communications is the priority; phase B is on hold EXCEPT B1 (backups/restore), approved now as Communications P0 group 6. B1-1..B1-4 dispatched to an implementer.
2026-12-13 10:55 Task B1-1: complete — scripts/ops/backup-s3.ts (put-set/latest/get-set/check-age), tests/backup-s3.test.ts (13 passed), scripts/backup-s3-smoke.ts (26 checks, stand-in S3, no DB). Report: reports/B1-report.md.
2026-12-13 10:55 Task B1-2: complete — deploy/vps/scripts/backup-offsite.sh, deploy/vps/backup.env.example, `backup` compose service + `backup-egress` network, backup-postgres.sh header, tests/helpers/shell-stubs.ts, tests/backup-offsite-script.test.ts (15 passed). `docker compose config` not run (no Docker locally): B1-5 checks it.
2026-12-13 10:55 Task B1-3: complete — deploy/vps/scripts/backup-restore-test.sh, scripts/ops/secret-key-check.ts, tests/backup-restore-test-script.test.ts (12 passed), tests/secret-key-check.test.ts (4 passed). Native end-to-end rehearsal on a disposable PG16.14 cluster (127.0.0.1:55417, docker/age shims): backup → fresh cluster → restore passed; wrong live key → exit 6; cluster deleted.
2026-12-13 10:55 Task B1-4: complete — docs/runbooks/BACKUP_AND_RESTORE.md, docs/runbooks/REBUILD_ON_NEW_HOST.md; two-argument restore commands in docs/VPS_DEPLOYMENT.md and deploy/vps/README.md (DOC-2 grep clean). Gates: tsc exit 0; eslint on new/touched TS files exit 0; bash -n (3.2) ok. Full vitest not run (coordinator). Nothing deployed; B1-0 (owner) and B1-5 (operator) open.
Ruling: master key excluded from backups — spec §19 / G5 contract — cost: a rebuild needs the offline key copy. (env.age drops MARKETPLACE_SECRET_ENCRYPTION_KEY, FILE_DOWNLOAD_SIGNING_SECRET and any line with the master key's value, e.g. a reused JWT_SECRET; the backup refuses if the value remains; manifest lists removed key names only.)
Ruling: the restore test proves the LIVE key (server .env, piped on stdin into the CRM image with --network none) opens up to 5 sealed v1: values sampled from the restored DB, and fails if the backup carries the key — replaces plan step 7's env-line check (coordinator correction, G5 §3.4) — cost: a DB with no sealed values passes with sealedChecked 0 until G5's canary; G5 step 4 must ship with step 5 or the restore test exits 2.
Ruling: restore env check requires POSTGRES_PASSWORD= instead of JWT_SECRET= — JWT_SECRET is removed when it shares the master key — cost: none known.
Ruling: `backup-s3.ts latest` prints the bare prefix or `none`, not JSON — B1-5 step 1 expects "none"; shell reads it without jq — cost: one command's output format differs.
Ruling: put-set uploads only *.age, manifest.json and files-in-s3.txt, and requires the manifest to match every file's size and SHA-256 before sending — a script bug can't ship plaintext — cost: new file types need the allow-list changed.
Ruling: every uploaded object is HEAD-checked (size, SHA-256, SSE type) — confirms what S3 holds — cost: one extra request per object (s3:GetObject already granted).
Ruling: single PUT per file; over 5 GiB fails with BACKUP_FILE_TOO_LARGE — no multipart and no new dependency — cost: backups fail loudly once a dump passes 5 GiB, until multipart is added.
Ruling: the restore uses `pg_restore --create` instead of createdb -O + pg_restore — database name, owner and DB-level grants come back without guessing — cost: the throwaway DB carries the production name (separate, no-network server).
Ruling: backup-offsite.sh passes FILE_STORAGE_S3_BUCKET from .env into the backup run — that container sees only .env.backup, so the app-bucket refusal would never fire otherwise — cost: none.
Ruling: the `backup` service runs as user 0:0 with cap_drop ALL and no-new-privileges — staging folders are root 0700/0600 — cost: root in a container whose only mount is ./backups.
Ruling: `backup` env_file `.env.backup` uses `required: false` — other compose commands keep working before B1-0 — cost: needs Compose ≥ 2.24; B1-5's `docker compose config` catches an older one.
Ruling: a backup lock older than 12 hours is taken over; exits 2/6/7 also send /fail — a crash, reboot, stuck lock or full disk must not silently stop backups — cost: a >12 h run could overlap; an overlapping manual run raises an alert that the next success clears.
Ruling: app-storage volume found by compose label; 0 or >1 matches → exit 3 with override BACKUP_APP_STORAGE_VOLUME; tar step pinned to alpine:3.20.3 with --network none and the volume read-only — never guess the project name; B2-2 has no shared pin yet — cost: B2-2 should align the alpine tag.
Ruling: manifest.createdAt is taken before the DB dump and the restore samples only FileObject rows created before it; the manifest is one key per line, read with sed — files exist for rows in the dump; no jq/node on the host — cost: an orphan row or a file deleted between dump and tar fails the test; the two scripts share a format (both sides tested).
Ruling: age key rotation appends the new private key to /etc/unnatify/backup.agekey and removes the old after 31 days — one identity file reads old and new sets — cost: none.
B1-0 done by the owner (2026-12-13): backup bucket (Object Lock governance 30 d, SSE-KMS, versioning), backup IAM user, age key, .env.backup on the VPS. First set daily/20261213T115944Z (44,364,260 bytes, 31 s, 6 objects) uploaded and verified.
First restore test FAILED (exit 6): "14 of 17 sampled FileObject files are missing". Root cause (read-only query on production): 13 commission_payout_summary exports are EXPIRED — exports.processExpiry deletes the file after 7 days by design and keeps the FileObject row as history, which the restore sample did not know; 1 opportunities export (2026-07-24, COMPLETED, no expiry date — created before expiry existed) whose file is genuinely gone (historical, demo data). 3 lead exports present. No permanent files (attachments, documents, invoices) involved.
Fix (owner: demo data, accept the loss, change only what is required): backup-restore-test.sh samples FileObject rows except exports whose ExportRequest is EXPIRED (not all CSVs; a missing live file still fails); test added; query checked on PostgreSQL 16. Production: the one missing opportunities export marked EXPIRED, as the expiry job would. Then a new set and restore test.
Ruling: no migration, sweep change or reconciliation tool — the expiry job's kept FileObject row is intended history and users already see Expired — cost: the restore test, not FileObject itself, encodes "expired export = no file"; revisit if other temporary file kinds appear. Parked (not required now): privacy erase deletes files before rows; a failed export leaves its written file unreferenced.
B1 restore test PASSED on daily/20261213T121551Z after the fix (see Communications PROGRESS P0-40). Cron/logrotate handed to the owner. App files switched to S3 (`unnatify-crm-files-433464105528`) the same day, so nightly sets now record files-in-s3.txt instead of the volume tarball. Gap noted: ml-service scoring-models/ stays local and is no longer archived; fix before model scoring is switched on.
B2-3, B2-4, B2-5 built (2026-12-13, agent; report docs/phase-b/reports/B2-3-4-5-report.md). Finding: `crm_app` is the cluster bootstrap superuser, which PostgreSQL refuses to demote, so the release renames it `crm_bootstrap` (NOLOGIN) and creates a fresh restricted `crm_app`, with `crm_owner` for migrations and a passwordless `crm_admin`. Full app (CI seed + 91 smokes) ran as the restricted login. Independent review: 0 Critical / 6 Important / 11 Minor, all fixed with tests; production-shaped rehearsal passed. Coordinator applied the compose `migrate` service, `db-admin.env.example`, the `.env.example` comments, `migrate-postgres.sh`, BACKUP_AND_RESTORE §5/4a and `verify-backup-restore.sh` (PUBLIC revoke, POSTGRES_ADMIN_USER).
Ruling: `crm_admin` has no password (socket-only inside the postgres container); `POSTGRES_PASSWORD` becomes init-only; the wrapper takes passwords from the service URLs; PUBLIC loses CONNECT/TEMP on crm, postgres, template1, unnatividya and USAGE/CREATE on public — the release removes every network-usable superuser login — cost: admin work only via `docker compose exec postgres`.
Ruling: strict 48-hex passwords not required (placeholders refused instead) — real password-manager values stay usable — cost: none.
Open: a sub-second lock gap between the predeploy backup and deploy.sh's lock takeover (aborts safely); B2-1, B2-2 and B2-6 remain operator/next. Do not deploy 02:30–04:00 IST (backup window).
Coordinator final gate (2026-12-13): tsc, lint:crm, lockfile, env, full vitest 390 files / 4,848 tests, CI-like DB job (setup, migrate, check, seed, Comms isolation focused 0 / expanded 0 / historical 2 B07-only, 91 smokes) and `npm run build` pass. One smoke failed in the CI shape and was fixed: `db-restricted-login-smoke` (a) hit check 17 because CI's own `crm_ci`/`postgres` databases keep PUBLIC CONNECT — `check-db-roles.sql` gained an optional, test-only `ignore_dbs` variable (empty by default, never used on the VPS) and the smoke passes the databases that existed before it; (b) its old-password assertion needs password authentication — it now detects a `trust` server and skips only that assertion (CI and production enforce passwords); (c) clients got error listeners so a forced disconnect can't hide the real failure. Verified under scram (CI shape) and trust.
Owner decision (2026-12-13): B1-5's "7 nights" evidence is waived; B1 is accepted on the 13 Dec manual set + passed restore test and the installed cron. The timed rebuild rehearsal (also part of B1-5) is still required. B2-6 may proceed after the rebuild rehearsal and the G5 release, without waiting for 7 nights.
Owner decision (2026-12-13): the B1-5 timed rebuild rehearsal is skipped (risk accepted; RTO unmeasured). B2-6 (restricted-login release) is gated only on the G5 release and the owner's go-ahead.
