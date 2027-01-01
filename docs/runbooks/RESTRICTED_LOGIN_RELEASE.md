# Restricted CRM database login release (phase B B2-6)

**What this is:** the hardening release the owner decided must happen **before customer go-live** (Communications P0 group 2, G2 design §9 decision 3), in its own release so it can be rolled back on its own. After it, the CRM's database login `crm_app` is no longer a superuser, owns nothing, can't change the schema, can't reach other databases and can't create temporary tables. **Row filtering stays bypassed** (`crm_app` keeps BYPASSRLS) until phase F's staging-tested switch: owner decision D5 = A. Don't describe this release as "RLS enforced".

**Built and tested in:** phase B B2-3/B2-4/B2-5, report and plan archived at `docs-archive/crm-repo/docs/phase-b/reports/B2-3-4-5-report.md` and `docs-archive/crm-repo/docs/phase-b/b2-db-hardening.md`. **Status: done on production on 15 Dec 2026** (HARDENED; step 7 restore test with the new roles passed the same evening; see `docs/LEDGER.md`). Keep this runbook for a rebuild or a repeat on a new host (Task B2-6).

**Never paste passwords into chat, tickets, the ledger or a shell command line.** The outputs this runbook asks you to record contain no secrets.

---

## Why the steps look like this (read once)

- In the postgres image, `POSTGRES_USER` is the role `initdb` created, the **bootstrap superuser** (OID 10). Today that is `crm_app`. PostgreSQL never lets that role lose SUPERUSER and refuses `REASSIGN OWNED BY` it. So the hardening SQL **renames** today's `crm_app` to `crm_bootstrap` (it keeps SUPERUSER and the system databases, but can no longer log in: NOLOGIN, no password) and **creates a new `crm_app`** with only the rights the app needs. Grants, ownership and default privileges that pointed at the old role move with it to `crm_bootstrap`. The new `crm_app` starts with exactly the grants listed below.
- That is why `crm_app` gets a **new password** in this release, and why a rollback keeps the **new** `.env` (see Rollback).
- `crm_admin` is a second superuser for operations (backups, restores, this runbook, emergencies). It has **no password**. Inside the postgres container, socket logins are trusted (the image's `pg_hba.conf`), while logins over the Docker network need a password. So `crm_admin` can be used only through `docker compose exec postgres` on the host, and there is no superuser password to leak from any container.
- `POSTGRES_PASSWORD` in `.env` only matters when a brand-new data volume is initialised. `.env` is handed whole to web and worker, so it must **never** hold a password that works for `crm_admin` or `crm_owner`. `harden-db-roles.sh --check` fails (check 19) if `crm_admin` has a password.
- What stays with `crm_bootstrap`: the extensions (`pg_trgm`, `plpgsql`; updating or dropping one needs `crm_admin`), the system databases, any per-role settings the old `crm_app` had (the SQL prints a WARNING listing them) and objects in schemas other than `public`/`auth` (a WARNING lists such schemas; today there are none).

| Login | After this release | Used by | Secret lives in |
|---|---|---|---|
| `crm_admin` (new) | SUPERUSER LOGIN, **no password** (socket only) | backups, restore, this runbook, emergencies | nothing to store |
| `crm_owner` (new) | LOGIN, not superuser, no BYPASSRLS/CREATEDB/CREATEROLE. Owns the `crm` database, schemas `public` and `auth` and every table, sequence and function in them | migrations only: the `migrate` compose service | `deploy/vps/.env.db-admin` (0600) + password manager |
| `crm_app` (new role, same name) | LOGIN, not superuser, BYPASSRLS, owns nothing. CONNECT on `crm`; USAGE on `public`/`auth`; SELECT/INSERT/UPDATE/DELETE on every table (append-only `PlatformAuditLog`/`SecretAccess`: SELECT/INSERT); sequences; the two helper functions | web, worker, ml-service | `deploy/vps/.env` (`DATABASE_URL` **and** `DIRECT_DATABASE_URL`) + password manager |
| `crm_bootstrap` (today's `crm_app`, renamed) | SUPERUSER **NOLOGIN**, no password; owns the system databases | nobody | nothing |
| PUBLIC | loses TEMPORARY and CONNECT on `crm`, CONNECT on `postgres`, `template1` and `unnatividya` (`unnatividya_app` keeps it explicitly), and USAGE/CREATE on schema `public` | — | — |

---

## Preconditions (all of them; record each in `docs/LEDGER.md`)

1. **B1-5 is complete:** at least one cron-run restore test from S3 passed in the last 7 days, and the rebuild rehearsal is done.
2. **B2-5 evidence is green on the release commit:** `scripts/db-restricted-login-smoke.ts` passes in CI, and the full smoke loop as the hardened login has been rerun if the schema changed since the B2-5 report.
3. **Deploy B-2 is live:** `deploy.sh` with the safe migration flow, the Caddy maintenance page, and the **`migrate` compose service** (`env_file: [.env, .env.db-admin (optional)]`). Check: `sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env --profile ops config --services | grep -x migrate`.
4. The VPS checkout (`/opt/unnatify-crm`) is at the release commit, so `deploy/vps/sql/*.sql` and `deploy/vps/scripts/harden-db-roles.sh` are present.
5. A maintenance window of about 1 hour, announced (no customers yet, so a note to the owner is enough). **Not** between 02:30 and 04:00 IST: the nightly backup runs at 03:00 IST.
6. The Caddy change from deploy B-2 behaves: a body over the limit gets **413**, not the maintenance page (the limit was 30 MB everywhere; since release A of January 2027 it is 1 MB, and 30 MB only on upload addresses):
   `head -c 31457280 /dev/zero | curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/octet-stream' --data-binary @- https://<APP_DOMAIN>/api/auth/login` prints `413`. (If it prints 503 with the maintenance page, Caddy turned the body limit into a proxy error: report it before going on.) The maintenance handler covers Caddy's own 502/503/504 for the whole CRM site, including `/voice-bot/*` while the voice bot is off; that is harmless.

Work inside **tmux** (`tmux new -s hardening`), so a dropped SSH session doesn't cut a step in half.

Throughout:

```bash
cd /opt/unnatify-crm
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
```

## Steps

### 1. Backup and a copy of the current env

```bash
sudo deploy/vps/scripts/backup-offsite.sh --label predeploy --tag pre-hardening   # must print {"ok":true,...}
sudo cp -p deploy/vps/.env deploy/vps/.env.pre-hardening && sudo chmod 600 deploy/vps/.env.pre-hardening
sudo deploy/vps/scripts/harden-db-roles.sh --check; echo "exit $?"   # expect NOT HARDENED and exit 3
```

Paste the `--check` output into the ledger as "B2-6 before". It contains no secrets.

### 2. Create `crm_admin` (socket-only superuser)

`crm_app` is still today's superuser, so it creates the admin role. There's no secret on this command line.

```bash
sudo $DC exec -T postgres psql -X -v ON_ERROR_STOP=1 -U crm_app -d postgres -c 'create role crm_admin superuser login'
sudo $DC exec -T postgres psql -X -U crm_admin -d postgres -Atc "select current_user, rolsuper from pg_roles where rolname = current_user"   # crm_admin|t
```

If the first command says the role already exists (a retried release), check it is a superuser with the second command and carry on.

### 3. Stop the database clients

```bash
sudo $DC stop web worker ml-service
```

The website (`unnatividya-web`) keeps running on its own login. The voice bot is off at launch. Caddy shows the maintenance page for the CRM. They are stopped **before** the env files change, so nothing restarts with half-written credentials. `harden-db-roles.sql` refuses to run while any `crm_app` session is still open (after the rename such a session would keep running as the superuser `crm_bootstrap`).

### 4. New passwords and env files

1. In the password manager, generate **two** new passwords of 48 hexadecimal characters (or run `openssl rand -hex 24` twice in a private terminal and paste the values straight into the manager). Name them "CRM DB crm_app" and "CRM DB crm_owner". They must contain only `A–Z a–z 0–9 . _ ~ -` (they sit unescaped in URLs), be at least 24 characters long, and differ from each other.
2. `sudoedit deploy/vps/.env` and change exactly these lines:
   - `DATABASE_URL=postgresql://crm_app:<crm_app password>@postgres:5432/crm`
   - `DIRECT_DATABASE_URL=postgresql://crm_app:<crm_app password>@postgres:5432/crm`. Same login as `DATABASE_URL`: ml-service reads `DIRECT_DATABASE_URL` first, so it must never be the owner.
   - `POSTGRES_USER=crm_admin`
   - add `POSTGRES_ADMIN_USER=crm_admin`
   - `POSTGRES_PASSWORD=<a third, throw-away random value that you don't store>`. It is read only when a new data volume is initialised, so it must not be a working password.
3. Create `deploy/vps/.env.db-admin` from `deploy/vps/db-admin.env.example`:

   ```bash
   sudo install -m 600 -o root -g root deploy/vps/db-admin.env.example deploy/vps/.env.db-admin
   sudoedit deploy/vps/.env.db-admin
   #   POSTGRES_ADMIN_USER=crm_admin
   #   DIRECT_DATABASE_URL=postgresql://crm_owner:<crm_owner password>@postgres:5432/crm
   ```

`harden-db-roles.sh` reads both passwords from these two files, so the database ends up with exactly the logins the services will use. It refuses to run if the files disagree: the wrong login in `.env`'s `DIRECT_DATABASE_URL`, a weak or URL-unsafe password, the same password twice, or a missing admin. It also refuses the example placeholders (`replace-with-...`).

### 5. Harden

```bash
sudo deploy/vps/scripts/harden-db-roles.sh
```

It prints the check before, applies `deploy/vps/sql/harden-db-roles.sql` in **one transaction** (passwords go to psql on stdin, never on a command line), then prints the check after. **Its last line must be `HARDENED`.** On the production shape you will see `NOTICE: ... crm_app was the bootstrap superuser; renamed to crm_bootstrap ...` and `NOTICE: ... N objects moved to crm_owner` (about 300 today). Paste the "After" part into the ledger as "B2-6 after".

**Only if the Communications P1 schema `comm` already exists** (P1 migration 0172 ran before this release; check with `sudo $DC exec -T postgres psql -U crm_admin -d crm -Atc "select to_regnamespace('comm') is not null"`): run `sudo deploy/vps/scripts/comm-service-role.sh` now, then `sudo deploy/vps/scripts/comm-service-role.sh --check`, which must end with `READY`. The hardening leaves `comm` owned by `crm_bootstrap`; this moves it to `crm_owner` and re-applies the `comm_service` and `crm_app` grants (P1 WP-2 report). That includes the M-3 claim fence `comm.attempt_claim_fence()` (migration 0183, a SECURITY DEFINER trigger function): it then runs as `crm_owner`, which owns the message tables, so it needs no BYPASSRLS; `--check` check 19 confirms it (M-3 report, archived at `docs-archive/crm-repo/docs/communications-p1/reports/M3-FENCE-REPORT.md`). If `comm` doesn't exist yet, skip this: P1 migrations will run as `crm_owner` and own it from the start.

### 6. Restart PostgreSQL on the new env, then the app

`POSTGRES_USER` and `POSTGRES_PASSWORD` changed in `.env`, so Compose recreates the postgres container the next time it starts it. Do that now, inside the window, rather than at some later `up`. The data volume is kept; the healthcheck now uses `crm_admin`.

```bash
sudo $DC up -d --wait postgres
sudo $DC up -d --wait web worker ml-service
```

The website's database connections drop for a few seconds while PostgreSQL restarts and then reconnect. Check its health below.

Checks (all must pass):
- `sudo $DC exec -T web node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>r.json()).then(j=>console.log(j))"`: `database: 'ok'`, `redis: 'ok'`.
- In a browser: sign in, open and edit a lead, download a file, open a report.
- Worker: `sudo $DC ps worker` shows `healthy` (the heartbeat file is fresh).
- ml-service: `sudo $DC ps ml-service` shows `healthy`, and `sudo $DC logs --tail 50 ml-service` has no `permission denied`.
- The migration login: `sudo $DC --profile ops run --rm --no-deps migrate` (the full `db-migrate-local.js --upgrade`, with nothing pending) ends with "Migration complete". Its precheck needs CREATE on `public` and ownership of every public table, and its grant step runs as the owner, so this proves more than a login: a pending migration would apply.
- The website: `curl -fsS https://<UNNATIVIDYA_DOMAIN>/api/health`.
- `sudo deploy/vps/scripts/harden-db-roles.sh --check; echo "exit $?"` ends with `HARDENED`, exit 0.
- No permission errors since the restart: `sudo $DC logs --since 15m web worker ml-service | grep -i "permission denied"` prints nothing.

### 7. That night and the next morning

- The 03:00 IST backup runs as `crm_admin` (`backup-offsite.sh` reads `POSTGRES_ADMIN_USER` from `.env.db-admin`). Check its heartbeat is green.
- Run the restore test once by hand the next morning, so the new roles are proven to restore: `sudo deploy/vps/scripts/backup-restore-test.sh`. It must pass. Its throwaway server's admin is `restore_admin`, which doesn't clash with any CRM role.
- Record the date, both outputs and these results in the ledger.
- Then remove the pre-release copy of the env file. It holds the old superuser password (useless now that `crm_bootstrap` can't log in, but still a secret): `sudo shred -u deploy/vps/.env.pre-hardening`.

**After B2-6** (through the coordinator, not this runbook): update `docs/crm/modules/security-secrets.md` (the old `AGENT_HANDOFF.md` and G2 design are archived) with the recorded state: "crm_app restricted (no superuser, ownership/DDL, other-database access or PUBLIC TEMP); row filtering still bypassed until phase F". Add to the go-live checklist that `.env.db-admin` exists with mode 0600 and is sealed in the password manager. On a rebuild ([REBUILD_ON_NEW_HOST.md](REBUILD_ON_NEW_HOST.md)), `POSTGRES_USER=crm_admin` now initialises the new volume, and `globals.sql` brings back `crm_bootstrap`, `crm_owner` and `crm_app` with their password hashes.

---

## Rollback (any failed check in steps 5–7)

First find out whether the hardening committed:

```bash
sudo deploy/vps/scripts/harden-db-roles.sh --check | head -12   # look for a crm_bootstrap row in the roles table
```

**A. `harden-db-roles.sh` failed before "committed"** (no `crm_bootstrap` row). Nothing in the database changed (one transaction), so `crm_app` is still today's role with its **old** password, and `crm_owner` may not exist:

```bash
sudo cp -p deploy/vps/.env.pre-hardening deploy/vps/.env
sudo mv deploy/vps/.env.db-admin deploy/vps/.env.db-admin.disabled   # migrations use .env's crm_app again
sudo $DC up -d --wait postgres web worker ml-service
```

**B. The hardening committed but a later check failed** (there is a `crm_bootstrap` row):

```bash
sudo deploy/vps/scripts/harden-db-roles.sh --rollback   # crm_app becomes superuser and owner again; PUBLIC TEMP/CONNECT back
sudo mv deploy/vps/.env.db-admin deploy/vps/.env.db-admin.disabled   # crm_owner owns nothing now: migrations use .env's crm_app
sudo $DC up -d --wait postgres web worker ml-service
```

`--rollback` reads `.env.db-admin`, so run it **before** moving the file. With the file disabled, `deploy.sh` and the `migrate` service use `.env`'s `DIRECT_DATABASE_URL` (the superuser `crm_app` again), and `backup-offsite.sh` falls back to `.env`'s `POSTGRES_ADMIN_USER`/`POSTGRES_USER`.

**Keep the current `.env`** in case B. The new `crm_app` (with the new password) is the role that comes back as superuser. `.env.pre-hardening` holds the old role's password, and that role is now `crm_bootstrap`, which can't log in. The rename itself is not undone; nothing depends on it.

Then rerun the step 6 checks. Write down what failed in the ledger. The release is retried only after a fix and a new B2-5 run (`scripts/db-restricted-login-smoke.ts` plus the full smoke loop as the hardened login). On the retry, `crm_admin` and `crm_owner` already exist: steps 2 and 5 handle that, and `harden-db-roles.sql` is idempotent. Move `.env.db-admin.disabled` back to `.env.db-admin` in step 4 of the retry. Keep `.env.pre-hardening` until the release is done.

## What changes for other work after this release

- **Deploys** run inside tmux. `deploy.sh` holds the backup lock from the pre-deploy backup through the migration, and starts the previous version again if it is interrupted after stopping web and worker. A migration that failed on an earlier deploy is retried by the next one (fix it, publish a new image, deploy).
- **Migrations** run only through the `migrate` service (`deploy.sh` does this). Running `db-migrate-local.js` with `crm_app` now stops at once with "The migration login "crm_app" can't create objects in schema public ... set DIRECT_DATABASE_URL to the owner login (deploy/vps/.env.db-admin ...)". If public tables belong to another role (a restore with `--no-owner`), it stops too and names the repair: `harden-db-roles.sh`.
- **Restores.** `restore-postgres.sh` keeps the owners recorded in the dump (`crm_owner`, `unnatividya_app`) and runs as `POSTGRES_ADMIN_USER`. After any restore into `crm`, run `sudo deploy/vps/scripts/harden-db-roles.sh --check`; if it says NOT HARDENED, run `sudo deploy/vps/scripts/harden-db-roles.sh` (it repairs ownership and grants; `.env` and `.env.db-admin` must hold the current passwords). For a restore of the roles themselves (`globals.sql`), connect as `crm_admin`, never `crm_app`.
- **Scratch databases** (a restore into another name, a verification copy) get PUBLIC CONNECT and TEMP by default, so `crm_app` could reach them and check 17 fails while one exists; `--check` lists them. `restore-postgres.sh` revokes PUBLIC on a scratch target; drop scratch databases when done.
- **The demo reset** (`scripts/demo-workspace.ts --reset`) briefly disables the ledgers' triggers over `DIRECT_DATABASE_URL`, which needs the table owner. Run it through the `migrate` service, which reads `.env.db-admin`. In local file-storage mode, mount the files volume so the demo's files are removed too:

  ```bash
  VOL=$(sudo docker volume ls -q --filter label=com.docker.compose.volume=app-storage)
  read -rs DEMO_PASSWORD && export DEMO_PASSWORD     # paste it from the password manager; never on a command line
  sudo --preserve-env=DEMO_PASSWORD $DC --profile ops run --rm --no-deps -e DEMO_PASSWORD -v "$VOL:/app/storage" migrate node_modules/.bin/tsx scripts/demo-workspace.ts --reset
  ```

  This path is documented but has not been run on the VPS; check its output on first use. (The `migrate` service is on the database network only.)
- A migration that creates **roles or grants to other roles** (for example a future `comm_service`, G2 §3) can't run as `crm_owner` (NOCREATEROLE). Role changes go into reviewed SQL under `deploy/vps/sql/`, run as `crm_admin`, like this release.
- `CREATE EXTENSION` of a trusted extension works as `crm_owner` (it owns the database). An untrusted one needs `crm_admin`.
- Manual SQL for operations: `sudo $DC exec -T postgres psql -U crm_admin -d crm`.
