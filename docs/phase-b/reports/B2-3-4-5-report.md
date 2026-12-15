# Phase B B2-3, B2-4, B2-5: report

**Date:** 2026-12-13. **Scope:** Tasks B2-3 (migration runner), B2-4 (`deploy.sh` and Caddy), B2-5 (restricted-login SQL, wrapper and smokes) of [../b2-db-hardening.md](../b2-db-hardening.md), for Communications P0 group 2 (decision 3). **Not done:** B2-1 (operator measurement), B2-2 (compose limits), B2-6 (production release, now a runbook). Nothing was deployed and nothing touched the VPS. No git writes, no npm install, no new dependency.

**State:** implemented and tested on disposable PostgreSQL 16 clusters. Not deployed, not production-activated.

## 1. Finding that changed the design: `crm_app` is the bootstrap superuser

In the postgres image, `POSTGRES_USER=crm_app` makes `crm_app` the role `initdb` created (OID 10). Measured on PG 16.14 with a cluster initialised exactly that way:
- `ALTER ROLE crm_app NOSUPERUSER` fails with "The bootstrap user must have the SUPERUSER attribute";
- `REASSIGN OWNED BY crm_app` fails with "required by the database system".

**The plan's B2-5 SQL (alter in place, then REASSIGN) would therefore have failed in production.** `harden-db-roles.sql` handles both shapes:
- **Bootstrap shape (production):** it renames today's `crm_app` to `crm_bootstrap`, makes it NOLOGIN with no password (it stays SUPERUSER and keeps owning the system databases), and creates a fresh `crm_app`. Ownership moves to `crm_owner` object by object, which works for both shapes.
- **Normal role (CI, local, and after a rollback):** it changes the role's attributes in place, then runs REASSIGN.

Consequences, written into the runbook:
- `crm_app` gets a new password in this release.
- A rollback after commit keeps the **new** `.env`. The pre-release `.env` holds the old role's password, and that role is now `crm_bootstrap`, which can't log in.

## 2. Files

| File | Change |
|---|---|
| `scripts/db-migrate-local.js` | **B2-3.** `applyMigration(client, file, { lockTimeoutMs = 5000, retries = 3, sleep })` runs `set local lock_timeout = '<n>ms'` right after `begin`. On 55P03 it rolls back and retries after 2/4/8 s; the FAILED ledger row is written only on the final failure. `grantAppRolePrivileges` grants **USAGE** (not ALL) on `public`, plus USAGE on `auth` when it exists; the schema owner change and BYPASSRLS stay bootstrap-only. Append-only revokes come from `APPEND_ONLY_TABLES = ["PlatformAuditLog", "SecretAccess"]`, each only if the table exists. New `assertMigrationLoginCanMigrate`: in `--upgrade` it refuses a migration login without CREATE on `public` and points at `.env.db-admin` (the "separate migration credentials" part). Exports for tests; `main()` runs only as the CLI, and also inside the vm sandbox of `tests/migration-upgrade.test.ts` |
| `deploy/vps/scripts/deploy.sh` | **B2-4.** Pull, then check the ledger with the new image (`check-migrations-applied.js`). DRIFT/FAILED or an unreadable ledger aborts with the version unchanged. With no pending migration, today's quick swap. With pending ones: `backup-offsite.sh --label predeploy --tag <version>` (run while `.env` still names the running version, so the set's manifest records the version that matches the dump), then stop web/worker, migrate, start. Backup handling: a missing `.env.backup` aborts with instructions; `PREDEPLOY_BACKUP=local` takes a `backup-postgres.sh` dump instead; `SKIP_PREDEPLOY_BACKUP=1` skips it. A failed migration starts the previous version again. `revert` now also restarts web/worker when they were stopped and the version is unchanged (a redeploy of `latest`). It uses the `migrate` compose service when it exists (detected with `--profile ops config --services`), else falls back to `web`. History lines end with `migrated`, `no-migrations` or `migrations-skipped`; `rollback.sh` still reads field 2 |
| `deploy/vps/caddy/Caddyfile` | **B2-4**, CRM site only: `request_body { max_size 30MB }`, and `handle_errors 502 503 504` answering 503 with `Retry-After: 120` and `Cache-Control: no-store`. API paths get `{"error":"MAINTENANCE"}`; other paths get a static, unbranded, light/dark HTML page (inline heredoc, since the compose file mounts only the Caddyfile). Only Caddy's own proxy errors are caught; the app's own 503 passes through. The website blocks are untouched. **Needs Caddy ≥ 2.8** (status codes on `handle_errors`) |
| `deploy/vps/sql/harden-db-roles.sql` | **B2-5.** psql variables, one transaction, idempotent. Steps: preconditions (superuser, not one of the changed roles, valid names and passwords); roles; ownership; grants and default privileges; other databases. Passwords arrive as `\set` on stdin and are set with `VERBOSITY terse`. It also removes per-schema default ACLs the old app login owned (inert, but the target is "owns nothing"). `cluster_dbs` (default `postgres template1`) lets the smoke avoid touching a shared cluster |
| `deploy/vps/sql/harden-db-roles-rollback.sql` | App login back to SUPERUSER and owner (`REASSIGN OWNED BY crm_owner`); PUBLIC gets TEMP/CONNECT and schema USAGE back |
| `deploy/vps/sql/check-db-roles.sql` | Read-only report (roles, owners, database and schema ACLs, PUBLIC defaults) plus 18 named checks. The last line is `HARDENED` or `NOT HARDENED` |
| `deploy/vps/scripts/harden-db-roles.sh` | Wrapper, `[--check \| --rollback]`, bash 3.2. It reads the app login and password from `.env` `DATABASE_URL`, the owner from `.env.db-admin` `DIRECT_DATABASE_URL`, and the admin from `POSTGRES_ADMIN_USER`. It refuses if `.env`'s `DIRECT_DATABASE_URL` isn't the app login, if a password is weak or URL-unsafe, if the two passwords are the same, if the database names disagree, or if the admin is the app or owner login. Passwords go on stdin only. `--check` exits 0 when HARDENED and 3 when not |
| `scripts/migration-lock-timeout-smoke.ts` | **B2-3 smoke**, generated database: 4 attempts with 2/4/8 s back-off, then 55P03 with one FAILED row; applies once the lock is free; `lock_timeout` stays transaction-local |
| `scripts/db-restricted-login-smoke.ts` | **B2-5 smoke**, generated databases and roles, real schema, runs the production SQL file. Covers all 8 plan checks, plus: the old password stops working, the website login keeps CONNECT, PlatformAuditLog UPDATE/DELETE are refused, and the app login is refused as a migration login. Runs in CI's smoke loop automatically |
| `tests/db-migrate-runner.test.ts` (13), `tests/deploy-script.test.ts` (15), `tests/harden-db-roles-script.test.ts` (15), `tests/caddyfile-maintenance.test.ts` (5) | New unit and stub tests. `tests/helpers/shell-stubs.ts` was **not** changed: the deploy test writes its `scripts/` stubs itself |
| `tests/migration-upgrade.test.ts` | Mock answers the new login check, plus 1 new case: an upgrade without CREATE is refused |
| `docs/runbooks/RESTRICTED_LOGIN_RELEASE.md` | **The B2-6 operator runbook** (the coordinator's name; the plan said `DB_ROLE_HARDENING.md`) |

## 3. Grant model, before and after

**Before (production today):** `crm_app` = bootstrap SUPERUSER + BYPASSRLS. It owns the `crm` database, schemas `public`/`auth` and all ~300 objects. PUBLIC has TEMP and CONNECT on `crm` and CONNECT on `postgres`, `template1` and `unnatividya`. The runner granted `ALL` on schema `public` to the app login.

**After B2-6:**

| Role | Attributes | Owns | Rights |
|---|---|---|---|
| `crm_admin` | SUPERUSER LOGIN, **no password** (socket-only inside the postgres container) | nothing | everything; backups, restore, runbooks |
| `crm_owner` | LOGIN, NOSUPERUSER/NOCREATEDB/NOCREATEROLE/NOBYPASSRLS/NOREPLICATION | `crm` database, `public`, `auth`, every table/view/sequence/function/type there (extension members excepted) | migrations only |
| `crm_app` (new) | LOGIN, NOSUPERUSER/NOCREATEDB/NOCREATEROLE/NOREPLICATION, **BYPASSRLS** (D5), member of nothing | nothing | CONNECT `crm`; USAGE `public`/`auth`; SIUD on all tables (`PlatformAuditLog`/`SecretAccess`: SI only); USAGE/SELECT/UPDATE on sequences; EXECUTE `crm_lead_status_category(text,text)`, `auth.jwt()`; default privileges `FOR ROLE crm_owner IN SCHEMA public` |
| `crm_bootstrap` | the old `crm_app`: SUPERUSER **NOLOGIN**, no password | system databases | none usable |
| PUBLIC | — | — | no TEMP/CONNECT on `crm`; no CONNECT on `postgres`/`template1`/`unnatividya`; no USAGE/CREATE on schema `public`. `unnatividya_app` keeps an explicit CONNECT |

`template1` is included because D5's answer removes "other-database access". The runner's model (`grant usage`, append-only revokes) and the SQL's model are the same, so a migration run as `crm_owner` keeps the database HARDENED. That was measured: 0170 was applied after hardening.

Rulings made without asking (cost if wrong in brackets):
- `crm_admin` has no password, instead of one kept in `.env.db-admin`. That file is loaded into the `migrate` container, and a TCP-reachable superuser password is exactly what the hardening removes. [an operator who needs a TCP superuser sets a password then]
- `POSTGRES_PASSWORD` in `.env` becomes a throw-away init-only value, because `.env` reaches web and worker. [none]
- The wrapper takes the passwords from the service URLs rather than separate variables, so the database and the services can't disagree. [none]
- PUBLIC USAGE on `public` is revoked too, following G2 §3 ("confirm public USAGE"). The production-shaped fixture already had none. [rollback re-grants it]

## 4. Compose and env changes for the coordinator to apply (files I may not edit)

1. **`deploy/vps/docker-compose.yml`:** add the `migrate` service (B2-4). It uses the same optional `env_file` syntax as the `backup` service, which needs Compose ≥ 2.24 (production runs 5.3.1). Until it exists, `deploy.sh` falls back to `web`.
   ```yaml
     # Phase B B2-4/B2-5: one-off migrations with the migration login. deploy.sh runs
     # `--profile ops run --rm --no-deps -T migrate node scripts/...`; never started by `up`.
     # .env.db-admin (after the restricted-login release, B2-6) overrides DIRECT_DATABASE_URL with the
     # owner login (crm_owner); before that it may be absent and .env's value is used.
     migrate:
       image: ${CRM_IMAGE:-unnatify-crm}:${CRM_VERSION:-local}
       profiles: ["ops"]
       env_file:
         - .env
         - path: .env.db-admin
           required: false
       command: ["node", "scripts/db-migrate-local.js", "--upgrade"]
       networks:
         - data-pg
   ```
   B2-2 adds its 1g limit. **B2-2 must pin Caddy ≥ 2.8.**
2. **New `deploy/vps/db-admin.env.example`** (it ends in `.env.example`, so I left it to you; the runbook's step 3 copies it):
   ```sh
   # Copy to deploy/vps/.env.db-admin on the VPS (root:root, mode 0600) at the restricted-login release
   # (phase B B2-6, docs/runbooks/RESTRICTED_LOGIN_RELEASE.md). Until then the file can be absent.
   # Read by the `migrate` compose service (env_file after .env, so these values win there),
   # deploy/vps/scripts/harden-db-roles.sh and backup-offsite.sh. web, worker and ml-service never read it.
   #
   # The admin superuser. It has NO password: inside the postgres container socket logins are trusted,
   # so it is used only through `docker compose exec postgres`.
   POSTGRES_ADMIN_USER=crm_admin
   # The owner login: owns the CRM database, schemas and tables; used only for migrations.
   # Password: `openssl rand -hex 24` (URL-safe, at least 24 characters, different from crm_app's).
   DIRECT_DATABASE_URL=postgresql://crm_owner:replace-with-openssl-rand-hex-24@postgres:5432/crm
   ```
3. **`deploy/vps/.env.example`**, comments only. Next to the `POSTGRES_*` lines:
   > After the restricted-login release (B2-6): `POSTGRES_USER=crm_admin`, `POSTGRES_ADMIN_USER=crm_admin`, and `POSTGRES_PASSWORD` a throw-away value (init-only; this file reaches web and worker, so never a working admin or owner password).

   Next to `DIRECT_DATABASE_URL`:
   > Must be the app login, like `DATABASE_URL`: ml-service reads it first. The owner login goes only in `.env.db-admin`. Passwords: URL-safe, `openssl rand -hex 24`.
4. **`deploy/vps/scripts/migrate-postgres.sh`:** `run --rm --no-deps migrate node scripts/db-migrate-local.js $MODE` with `--profile ops`, instead of `web` (plan B2-4). **`setup-unnatividya-db.sh` / `backup-upgrade.sh`:** the plan's `-U "${POSTGRES_ADMIN_USER:-$POSTGRES_USER}"` is optional, because `POSTGRES_USER` becomes `crm_admin` in the runbook.
5. **`.gitignore`:** already covers `deploy/vps/.env.db-admin` (`.env*`); nothing to do.

## 5. Verification (exact results)

**Disposable cluster:** PG 16.14, port 55432, loopback only, no unix socket, initialised with `-U crm_app`, so `crm_app` is OID 10 exactly as on the VPS, with SCRAM auth. Database `crm` and `unnatividya` (owned by `unnatividya_app`) as on the VPS. Stopped and deleted at the end, with the scratch passwords removed.

1. **Production shape reproduced:** full chain migrated as the bootstrap `crm_app`. 276 relations, 24 functions and 2 schemas owned by `crm_app`; PUBLIC TEMP and CONNECT on.
2. **Wrapper end to end** (a docker stub forwarding `compose exec -T postgres psql` to the local psql). `crm_admin` was created as in runbook step 2, then `harden-db-roles.sh` ran: the rename NOTICE appeared, 299 objects moved, and all 18 checks passed: **HARDENED**. No password appeared in command lines, output or the server log. A second run changed nothing (state diff identical).
3. **Full app as the restricted `crm_app`** (`DATABASE_URL` = hardened `crm_app`, `DIRECT_DATABASE_URL` = `crm_owner`, as in the plan's loop; throwaway Redis):
   - `check-migrations-applied.js`: 0. **`scripts/ci-seed.ts`: 0.**
   - **All 91 `scripts/*-smoke.ts`, one at a time, demo-seed-smoke last: 86 passed first time.**
   - 4 (`archive-items`, `automation-engine`, `automation-step-handlers`, `case-points-fixes`) **passed every assertion** and then failed only in teardown. Their `finally` blocks run `set local session_replication_role = replica` on the DIRECT connection to delete append-only test rows, which needs superuser. That is a test-harness need, not a runtime one: no `src/` code sets it. With `DIRECT_DATABASE_URL` = superuser (as CI has) and `DATABASE_URL` still the restricted `crm_app`, all 4 pass.
   - 1 (`app-signing-rotation`) failed with `SECRET_PURPOSE_UNREGISTERED` while another agent was editing `src/lib/server/secret-encryption.ts`, and passed on rerun as the restricted login.
   - **Result: 91/91 green as the restricted app login.**
4. **Separate migration credential:**
   - `--upgrade` with the app login is refused with the `.env.db-admin` message.
   - Migration 0170 (`SecretAccess`, append-only) was undone and re-applied with `crm_owner` **after** hardening. Afterwards `crm_app=ar` on `SecretAccess`, `crm_app` UPDATE is denied, and the check is still HARDENED.
5. **Rollback:** `harden-db-roles.sh --rollback` made `crm_app` superuser and owner again (temp table OK, PUBLIC TEMP back, NOT HARDENED). Re-hardening (now the normal-role path) gave **HARDENED**, and TEMP was denied again.
6. **`scripts/db-restricted-login-smoke.ts`: PASS** (final run). **`scripts/migration-lock-timeout-smoke.ts`: PASS** (final run). Both leave no `phaseb_*` databases or roles behind.
7. **Communications harness** (`communications-p0-isolation-check.ts --run --check-notification-ids`, admin URLs on 55432): **exit 1, not caused by this work.**
   - First failure: in `scripts/lib/api-key-administration-check.ts`, "Both concurrent rotations complete...".
   - Later, after the other agent's edits: `AUDIT_ACTOR_SCOPE_INVALID`.
   - Both are in files another agent is changing right now (the SecretAccess/keyring work). An A/B rerun with the committed runner (`git show HEAD:scripts/db-migrate-local.js`, swapped in temporarily and then restored) failed identically both times.
   - So the expected 0, and `--audit-boundaries` = 2 (B07 only), **could not be confirmed**. It never got that far. **Rerun both once the concurrent work settles.**
8. **Gates:**
   - `npx tsc --noEmit -p . --incremental false`: **0**.
   - `eslint` on all changed JS/TS files: **0**.
   - `npm run lint:crm`: **0**.
   - `bash -n` (bash 5 and macOS bash 3.2) on both scripts: OK.
   - New and changed unit tests: **54 passed** (13 + 15 + 15 + 5 new, plus the upgrade test file's 6).
   - Full `npx vitest run`: **4726 passed, 18 failed**, all in `tests/backup-offsite-script.test.ts` and `tests/backup-restore-test-script.test.ts` (B1's files): "Test timed out in 5000ms". Load average was 14–17 (concurrent agents plus antivirus scanning stub spawns). The same two files passed 28/28 alone earlier, and timed out alone under the later load. Not my files; none of my tests failed.
9. **Not run:** `caddy validate`, since neither Docker nor caddy is installed here. The operator runs the plan's B2-4 validate command before the Caddy redeploy. `docker compose config` was not run either.

## 6. B2-6 runbook and rollback

- **Runbook:** [docs/runbooks/RESTRICTED_LOGIN_RELEASE.md](../../runbooks/RESTRICTED_LOGIN_RELEASE.md). Preconditions (B1-5, B2-5 on the release commit, deploy B-2 with the `migrate` service), then: backup → `crm_admin` → new passwords and env files → stop web/worker/ml-service → `harden-db-roles.sh` (HARDENED) → recreate postgres on the new env → start → checks → that night's backup plus one restore test.
- **Rollback:**
  - If the hardening never committed (no `crm_bootstrap` row): restore `.env.pre-hardening`.
  - If it committed: `harden-db-roles.sh --rollback` and **keep the new `.env`**.

## 7. What remains

- **Coordinator:** apply §4; record rulings §3 and the bootstrap finding §1 in the ledger.
- **Rerun the Communications harness** (0, and audit 2 for B07) once the concurrent SecretAccess/keyring work settles.
- An **independent (opus) review** of `harden-db-roles.sql` against the target table (plan "Manual check"), and of `deploy.sh` (index §8).
- **Before B2-6:**
  - The 4 smokes' superuser-only teardown means a CI-style loop with `DIRECT_DATABASE_URL` = `crm_owner` shows them red. Either the loop keeps a superuser DIRECT (as CI does), or their owners switch the teardown to `alter table … disable trigger` as the owner. Not a runtime blocker.
  - Consider adding `SecretKeyCheck` (0170, update-immutable) to the append-only lists if its owner wants DELETE refused too. Today the app gets SIUD and its trigger refuses UPDATE.
- **For Communications P1:**
  - `comm_service` can't be created by a migration run as `crm_owner` (NOCREATEROLE). Role SQL goes in `deploy/vps/sql/`, run as `crm_admin`.
  - PUBLIC TEMP stays on databases created later (the default ACL). The harness note "PUBLIC defaults still present: TEMP" refers to its generated database, not to `crm` after B2-6.
- **Not done:** B2-1, B2-2, and B2-6 itself (operator).

---

## 8. Review fixes, round 2 (2026-12-13)

An independent review found 0 Critical, 6 Important and 11 Minor issues. All are fixed with tests, except where §8.4 says otherwise. Same rules as before: no git writes, no npm install, disposable PG16 only (port 55432, deleted afterwards). Files I was told not to touch (`BACKUP_AND_RESTORE.md`, `backup-offsite.sh`, `backup-restore-test.sh`, `scripts/ops/**` and their tests) are unchanged. The coordinator's applied changes (the compose `migrate` service, `db-admin.env.example`, the `.env.example` comments, `migrate-postgres.sh`) were kept and built on.

### 8.1 What changed

| # | Fix | Files |
|---|---|---|
| I1 | `restore-postgres.sh` keeps the dump's owners: no `--no-owner` by default; `RESTORE_NO_OWNER=1` opts back in. It runs as `POSTGRES_ADMIN_USER` (falling back to `POSTGRES_USER`) and checks the target name. A failed restore (for example a missing role) is explained. After a production restore with `.env.db-admin` present, it points at `harden-db-roles.sh --check` and the repair. This also fixes the website: `unnatividya_app` keeps its ownership. The runner precheck now refuses a non-superuser migration login when **any public table isn't owned by it**, naming the repair (`harden-db-roles.sh`, whose step 3 moves every object back) | `deploy/vps/scripts/restore-postgres.sh`, `scripts/db-migrate-local.js`, new `tests/restore-postgres-script.test.ts`, runner tests, smoke |
| I2 | `REBUILD_ON_NEW_HOST.md` §5 step 5 (when B2-6 is live): `alter role crm_admin password null` right after the globals restore, a check from the web container that a network login as `crm_admin` with `POSTGRES_PASSWORD` is **refused**, then `harden-db-roles.sh` (a new cluster's `postgres`/`template1` have PUBLIC CONNECT again). `check-db-roles.sql` check 19: the admin login is a superuser with **no password** (the wrapper passes `admin_role`) | `docs/runbooks/REBUILD_ON_NEW_HOST.md`, `deploy/vps/sql/check-db-roles.sql`, wrapper |
| I3 | Both rollback paths move `.env.db-admin` to `.env.db-admin.disabled`. In B the move comes after `--rollback`, which still reads the file; the runbook explains what falls back to what. After step 7, `shred -u .env.pre-hardening` | `docs/runbooks/RESTRICTED_LOGIN_RELEASE.md` |
| I4 | `deploy.sh` treats a FAILED ledger entry as pending, shows the recorded reason, and the runner retries it; DRIFT still stops the deploy. The recovery (fix, publish, deploy) is documented in the script header and the runbook. After the pre-deploy backup it takes **the B1 backup lock** (`backups/.offsite.lock`) and holds it through the migration, releasing it on exit (an EXIT trap). If a backup grabbed the lock in between, it aborts before stopping anything. `check-migrations-applied.js` now selects `"error"` and prints it on one line | `deploy/vps/scripts/deploy.sh`, `scripts/check-migrations-applied.js`, new `tests/check-migrations-applied.test.ts`, deploy tests |
| I5 | Once web/worker are stopped, `trap 'revert …' INT TERM HUP` starts the previous version again (revert ignores further signals). The trap is cleared once the new version is up. tmux advice is in the script header, `deploy/vps/README.md` and the runbook | `deploy.sh`, `deploy/vps/README.md`, runbook |
| I6 | Passwords containing `replace-with` are refused, both in the wrapper (`valid_password`) and in the SQL (`!~* 'replace-with'`) | wrapper, `harden-db-roles.sql`, tests, smoke |
| M1 | The SQL refuses while any **client** session of the app role is open, with a count plus application and address. It also sets `set local lock_timeout = '10s'` | `harden-db-roles.sql`, smoke |
| M2 | A WARNING when the bootstrap app role has per-role settings (`pg_db_role_setting`): they stay with `crm_bootstrap` | `harden-db-roles.sql` |
| M3 | A WARNING listing non-system schemas other than `public`/`auth`. The runbook says what stays with `crm_bootstrap`: the extensions `pg_trgm` and `plpgsql` (updating one needs `crm_admin`), the system databases and per-role settings | SQL, runbook |
| M4 | `crm_app` keeps SELECT on `SchemaMigration` (the platform-admin schema page reads it) and loses INSERT/UPDATE/DELETE, in both the SQL and the runner. The runner skips this when the app login *is* the migration login (local development, which must keep writing the ledger). Checks 14/15 were updated | SQL, runner, check, smoke, tests |
| M5 | `deploy.sh` aborts if `config --services` fails, and aborts if `.env.db-admin` exists but there's no `migrate` service. It falls back to `web` only when neither applies | `deploy.sh`, tests |
| M6 | A failed pull uses `abort`: no `up -d` | `deploy.sh`, tests |
| M7 | Runbook: "Stop the database clients" is now step 3, before "New passwords and env files" (step 4) | runbook |
| M8 | The step 6 check runs the full `migrate` (`--upgrade` with nothing pending): the precheck covers CREATE and ownership, and the grant step runs as the owner | runbook |
| M9 | The demo reset after the release goes through the `migrate` service. The command (with the files volume, and `DEMO_PASSWORD` read from stdin) is in the runbook, and there's a comment in `scripts/demo/wipe.ts`. `demo-seed-smoke` passed with the owner as `DIRECT_DATABASE_URL` | runbook, `scripts/demo/wipe.ts` (comment only) |
| M10 | `--check` lists the other databases the app login can connect to. `restore-postgres.sh` revokes PUBLIC CONNECT/TEMP on a scratch target. The runbook explains that check 17 fails while a scratch database exists | check SQL, restore script, runbook |
| M11 | Caddyfile comment: 413 isn't handled, so an oversized body keeps a plain 413; `/voice-bot/*` is covered (harmless). A test asserts `handle_errors` lists only 502/503/504. Runbook precondition 6 is a 31 MB `curl` that must print `413` | Caddyfile, `tests/caddyfile-maintenance.test.ts`, runbook |

**Bug found by the new rehearsal (fixed):** in PG16 the *logical replication launcher* background process reports `usename` = the bootstrap superuser. The first version of the M1 check therefore refused forever when `crm_app` is the bootstrap role, which is the production case. It now counts only `backend_type = 'client backend'`.

### 8.2 Verification (exact results)

**Production-shaped rehearsal cluster:** `initdb -U crm_app` (bootstrap OID 10), SCRAM for every login except `host all crm_admin 127.0.0.1/32 trust`, standing in for the image's trusted in-container access, so `crm_admin` has no password exactly as in the runbook. Databases `crm` and `unnatividya` (owned by `unnatividya_app`, with a test table). The real scripts were driven by a `docker` stub that forwards `compose exec -T postgres psql|pg_restore|pg_dump` to the local binaries and maps `/backups`.

1. **Harden refused with an open `crm_app` session** (1 session, `web@127.0.0.1`), changing nothing. Then **HARDENED**: rename NOTICE, 299 objects moved, all checks ok including 19 (admin has no password).
2. **Re-harden:** exit 0, and a state diff (roles, database/schema/relation ACLs, owners, default ACLs) showed **no change**.
3. **Rollback:** exit 0, NOT HARDENED, `crm_app` superuser (`create temp table` OK). **Re-harden:** HARDENED.
4. **Restores with the fixed `restore-postgres.sh`:**
   - `crm.dump` into production `crm`: exit 0, 275 tables owned by `crm_owner`, `--check` **HARDENED**, `--upgrade` as `crm_owner` passes.
   - `RESTORE_NO_OWNER=1`: 275 tables owned by `crm_admin`, NOT HARDENED (checks 8/9). The runner refuses with "275 table(s) … not owned … harden-db-roles.sh". Running `harden-db-roles.sh` repairs it (299 moved), giving **HARDENED**, and the runner passes again.
   - `unnatividya.dump`: `page` stays owned by `unnatividya_app`, which can still write.
   - Scratch target `crm_scratch`: before the restore, `--check` exits 3 (check 17). After the restore its ACL is `{crm_admin=CTc/crm_admin}` and the check is HARDENED.
5. **Check 19 catches the rebuild case:** with an admin password set, exit 3; after `alter role crm_admin password null`, HARDENED.
6. **Smokes on that cluster:** `db-restricted-login-smoke.ts` **PASS**. New cases: placeholder passwords refused by the SQL; an open app session refused; the ledger read-only; the `--no-owner` ownership refusal and repair; check 19 against a generated passwordless admin. `migration-lock-timeout-smoke.ts` **PASS**. No `phaseb_*` databases or roles left.
7. **Runtime spot check as the restricted `crm_app`** on the restored, re-hardened `crm` (`DIRECT` = `crm_owner`): `ci-seed` 0; `tenant-provisioning`, `lead-statuses`, `module-lifecycle`, `form-submit-side-effects`, `report-scope` and `demo-seed-smoke` (run last) all 0. The full 91-smoke loop from §5 wasn't repeated; the only runtime-visible SQL change is the read-only ledger, which no runtime code writes.
8. **Communications harness:**
   - `--run --check-notification-ids`: **exit 0** (the concurrent work has settled).
   - The historical `--run --audit-boundaries`: **exit 2, findings `[B07]` only**.
   - Combining `--check-notification-ids` with `--audit-boundaries` gives 0, because the ID check applies `deploy/vps/sql/notifications-id-payload.sql` first; that's expected.
   - With the committed (HEAD) runner, the harness now fails the other agent's new check "the migration runner revokes UPDATE on SecretAccess from the app role", which only this runner satisfies.
9. **Gates:**
   - `tsc` 0, `eslint` on changed files 0, `lint:crm` 0.
   - Shell syntax: `bash -n` (5 and 3.2) for both bash scripts, `sh -n` for the restore script.
   - My test files: **102 passed**, across 8 files including the telephony Caddy test.
   - Full `npx vitest run`: **390 files, 4848 tests, all passed**, with the machine quiet this time.
10. **Not run:** `caddy validate` and the 413 behaviour (no Docker or caddy here). It's the runbook's precondition 6.

### 8.3 Text for the coordinator to apply

**`docs/runbooks/BACKUP_AND_RESTORE.md` §5, step 4:** replace the parenthesis after the two `restore-postgres.sh` commands with:

> `restore-postgres.sh` uses `--clean --if-exists` and keeps the owners recorded in the dump (`crm_owner` for the CRM after the restricted-login release, `unnatividya_app` for the website); it runs as `POSTGRES_ADMIN_USER` (falling back to `POSTGRES_USER`). Roles still exist on the same server, so `globals.sql` is needed only if roles were lost: `sudo $DC exec -T postgres psql -U crm_admin -d postgres -f /backups/manual/<dir>/globals.sql` (`-U crm_app` before the restricted-login release). If `pg_restore` reports a missing role, restore `globals.sql` first, or rerun with `RESTORE_NO_OWNER=1` and repair ownership as below.

**And add a new step 4a:**

> 4a. **If the restricted-login release (B2-6) is live:** `sudo deploy/vps/scripts/harden-db-roles.sh --check`. If it says NOT HARDENED (for example after `RESTORE_NO_OWNER=1`), run `sudo deploy/vps/scripts/harden-db-roles.sh` with web, worker and ml-service still stopped. It moves every object back to `crm_owner` and re-applies the grants (`.env` and `.env.db-admin` must hold the current passwords). The last line must say `HARDENED` before step 6.

**And in step 8**, after "the copies `restore-postgres.sh` left": no change needed.

**`deploy/vps/scripts/verify-backup-restore.sh`** (not in my list; M10). After its `create database "$VERIFY_DB"` command, add:

```sh
docker compose -f "$COMPOSE_FILE" exec -T postgres \
  psql -U "$ADMIN_USER" -d postgres -c "revoke connect, temporary on database \"$VERIFY_DB\" from public;"
```

Also change `ADMIN_USER="${POSTGRES_USER:-crm_app}"` to `ADMIN_USER="${POSTGRES_ADMIN_USER:-${POSTGRES_USER:-crm_app}}"`. Its `--no-owner` is fine there: it's a scratch copy that is dropped.

**`backup-offsite.sh`, `backup-restore-test.sh`, `scripts/ops/**`:** no change needed. The deploy lock reuses `backups/.offsite.lock` exactly as `backup-offsite.sh` creates it (`mkdir`). If the nightly cron fires during a migration it exits 6 and alerts; that is intended, and the runbook and README say not to deploy in the 02:30–04:00 IST window.

### 8.4 Chosen not to change, or only partly

- **I6, strict `^[0-9a-f]{48}$`:** not required. It would reject legitimate password-manager passwords (upper-case hex, or longer URL-safe strings), while the placeholder rule closes the actual hole. The runbook still says to generate 48 hex characters.
- **I4, lock gap:** `backup-offsite.sh` takes and releases the lock itself (I may not change it), so `deploy.sh` takes it right after the backup returns. A backup that starts in that sub-second gap makes `deploy.sh` abort **before** stopping anything, which is safe. Closing the gap would need a "lock already held" option in `backup-offsite.sh`; ask if you want it.
- **M9:** the `migrate`-service demo reset is documented but not run on a VPS. The service is on `data-pg` only, so anything in the demo build that needs Redis would show up on first use. The runbook says to check the output.
- **M10:** check 17 stays strict: a reachable scratch copy is a real exposure, so the check fails while one exists. `--check` names the databases.
- **M11:** not verifiable here; covered by the runbook's 31 MB `curl` precondition.
- **The full 91-smoke loop** wasn't repeated after round 2 (see §8.2 item 7). It belongs to the plan's final gate before B2-6.
