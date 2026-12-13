# Phase B: Section B2, database hardening, resource limits and safe migration deploys

> **Plan only.** Nothing in this file has been built. Index: [../PHASE_B_PLAN.md](../PHASE_B_PLAN.md). "Amended after owner decision" blocks override the text below them.

## Section summary

This section does four things:
- measures the VPS, then sets memory limits, log rotation and pinned images, and tunes PostgreSQL for the 4-CPU, 15 GiB host (OPS-7);
- makes deploys that carry migrations safe: a backup first, web and worker stopped, a lock timeout, then start (OPS-5, BE-21 part);
- builds and tests the **restricted CRM database login** release (owner decision, Group 2, 2026-12-12);
- revokes PostgreSQL's PUBLIC `TEMPORARY` right (G2 design §3 note).

**Owner decisions already made (do not re-ask):**
- **Before customer go-live, `crm_app` (superuser + BYPASSRLS on the VPS today) moves to a restricted login in its own hardening release**, after off-server backups and a tested restore exist (B1-5). Revoke PUBLIC TEMP then. Sources: [G2 design](../communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md) §3 and §9 decision 3, and the Communications handoff §1.
- Launch on the current VPS (audit §10 Q6). Upgrade triggers: CPU > 70%, RAM > 80%, disk > 70%, or about 10 customers or 2M leads.
- During a migration deploy, stop web and worker (phase A HANDOFF §5).

**What "restricted" can mean here is owner decision D5 (index §6).** The recommended option is used below. Read this before B2-5. Today `crm_app` both **owns** every table and is a superuser. The 265 tables with RLS enabled (none forced) are bypassed for two reasons: superuser/BYPASSRLS, and table ownership. Making row filtering actually apply to the app means running every query path with tenant context. That is the phase F "RLS after a full staging test" item; phase A found queries that depend on the bypass (`MfaBackupCode`). So in phase B the restricted login loses **superuser, DDL and cross-database powers**, while row filtering stays bypassed until phase F. The plan states this plainly so nobody reads "restricted" as "RLS enforced".

**Findings re-checked against the current code (2026-12-13):**

| Finding | Still true? | Evidence |
|---|---|---|
| OPS-7: no resource limits, unbounded logs, untuned PostgreSQL | **Yes.** No `mem_limit`, `cpus`, `deploy.resources` or `logging:` on any service. `postgres:16-alpine` runs with stock settings. Redis has no `maxmemory`. Images float (`postgres:16-alpine`, `redis:7-alpine`, `caddy:2-alpine`). | `deploy/vps/docker-compose.yml` |
| ml-service connects with `DIRECT_DATABASE_URL` when it is set, else `DATABASE_URL` | **Yes.** After hardening, both must be `crm_app` in `.env`. The owner login lives only in `.env.db-admin`. | `ml-service/app/config.py:24`; compose `ml-service.environment` |
| Pools can approach `max_connections` | **Yes.** web and worker each open up to `DATABASE_POOL_MAX` (20 in the example) on the main pool, up to the same again on the tenant pool, and 3 on the realtime pool. Add ml-service, the website, migrations and, later, `comm_service` (5, G2 §8). | `src/lib/db/pool.ts` (`createPool`, `createTenantPool`, `createRealtimePool`); `deploy/vps/.env.example` (`DATABASE_POOL_MAX=20`) |
| OPS-5 / BE-21: migrations run on the live database with no backup and no lock timeout | **Yes.** `deploy.sh` runs `db-migrate-local.js --upgrade` while the old version still serves, with no backup step. The runner sets no `lock_timeout`. (0165–0167 set their own timeouts inside the file.) | `deploy/vps/scripts/deploy.sh` ("Applying migrations"); `scripts/db-migrate-local.js` (`applyMigration`); `grep -l lock_timeout migrations/*` → 0165, 0166, 0167 only |
| The runner grants `ALL` on schema `public` to the app role | **Yes, and it matters after hardening.** `grantAppRolePrivileges` runs `grant all on schema public to <app role>`, which includes `CREATE`, so a non-owner app login could still create tables. | `scripts/db-migrate-local.js` (`grantAppRolePrivileges`) |
| `crm_app` is superuser + BYPASSRLS on the VPS | **Yes** (operator report, Communications handoff §6). It is also `POSTGRES_USER`, so the postgres image created it as the cluster's only superuser. | `deploy/vps/.env.example` (`POSTGRES_USER=crm_app`); compose `postgres.environment` |
| PUBLIC keeps `TEMP` on the database | **Yes** (measured on a fixture in Communications P0-34). The VPS defaults are unverified; B2-1 reads them. | G2 design §3 note; `scripts/lib/comm-service-role-check.ts` |
| Runtime code needs DDL or temp tables? | **No.** A search of `src/` and `scripts/worker.ts` found no `create temp table`, `alter table`, `create index`, `truncate` or `lock table`. Advisory locks work for any role. So the app login needs neither `TEMP` nor `CREATE`. | `/usr/bin/grep -rniE "create (temp|temporary) table|alter table|create index|truncate |lock table" src scripts/worker.ts` (UI `truncate` CSS classes only) |
| **Already done:** an opt-in restricted tenant role and an unsafe-role guard | `scripts/db-setup-tenant-role-local.js` and `src/lib/db/runtime-role.ts` (`assertRestrictedRuntimeRole`) serve the phase F `ENFORCE_TENANT_RLS` path. **Not used by this section**, and not to be switched on here. | those files |
| **Already done:** an advisory lock against concurrent migration runs; per-file transactions; a checksum ledger; `--upgrade` refuses bootstrap | Kept. | `scripts/db-migrate-local.js` (`MIGRATION_LOCK_KEY`, `applyMigration`) |
| **Already done:** a health-gated deploy with automatic revert | Kept and extended in B2-4. | `deploy/vps/scripts/deploy.sh` (`revert`, `healthy`) |
| **Already done:** the disposable-database harness pattern | `scripts/communications-p0-isolation-check.ts`: loopback only, a generated database and roles, the migration runner pointed at it through explicit env, and cleanup. B2-5 follows it. | that file |

**Effort:** about 3.5 developer-days, plus operator time for B2-1 (about 1 hour over a busy day) and B2-6 (a 1-hour window).

**Order:**
- B2-1 (operator, read-only) runs first, in parallel with B1.
- Then B2-2 (needs B2-1's numbers).
- Then B2-3 → B2-4 (needs B1-2's backup script).
- B2-5 can be built any time after B2-3.
- B2-6 runs **last**, in production, after B1-5's gate.

**Task list**
- B2-1 Measure the VPS baseline and read the current roles and grants (operator, read-only; shared with Communications group 4)
- B2-2 Compose: memory and CPU limits, log rotation, pinned images, PostgreSQL tuning, Redis `maxmemory` (OPS-7)
- B2-3 Migration runner: a lock timeout with retry, `USAGE`-only schema grant, separate migration credentials (OPS-5, BE-21)
- B2-4 `deploy.sh`: backup → stop web and worker → migrate → start, plus a Caddy maintenance page and body-size limit (OPS-5, OPS-12 part)
- B2-5 Restricted-login SQL, wrapper and disposable-database smoke (Group 2 decision 3; PUBLIC TEMP)
- B2-6 The hardening release in production (operator runbook; after B1-5)

---

### Task B2-1: Measure the VPS baseline and read the current roles and grants (operator, read-only)

**Why:** Limits and tuning chosen without measurements either waste memory or cause OOM kills. Communications group 4 needs the same numbers ("representative measurements, agreed budgets"), so one measurement serves both. The hardening SQL needs the real ownership and grants, not assumptions.

**Files:** none changed. The output is pasted into `docs/phase-b/LEDGER.md` under "B2-1 baseline". Don't paste secrets; the output has none.

**Steps (operator, on the VPS, during a normal working day):**
```sh
free -m; nproc; df -h; swapon --show
docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}'      # at 3 points in the day: morning, peak, night
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At <<'SQL'
select version();
show max_connections; show shared_buffers; show work_mem;
select usename, application_name, state, count(*) from pg_stat_activity group by 1,2,3 order by 4 desc;
select pg_size_pretty(pg_database_size(current_database()));
select relname, pg_size_pretty(pg_total_relation_size(oid)) from pg_class where relkind='r' order by pg_total_relation_size(oid) desc limit 15;
select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin from pg_roles where rolname !~ '^pg_' order by 1;
select tableowner, count(*) from pg_tables where schemaname in ('public','auth') group by 1;
select n.nspname, pg_get_userbyid(n.nspowner) from pg_namespace n where nspname in ('public','auth');
select datname, pg_get_userbyid(datdba), datacl from pg_database order by 1;
select has_database_privilege('public', current_database(), 'TEMP') as public_temp, has_schema_privilege('public','public','CREATE') as public_create;
select p.proname, pg_get_userbyid(p.proowner), p.prosecdef from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' order by 1;
SQL
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T redis sh -c 'redis-cli -a "$REDIS_PASSWORD" info memory | grep -E "used_memory_human|maxmemory"'
```

**Verify:** the ledger has the outputs, with the time of each `docker stats` sample.

**Manual check:** none.

---

### Task B2-2: Compose: limits, log rotation, pinned images, PostgreSQL tuning, Redis `maxmemory` (fixes: OPS-7)

**Why:**
- One runaway export, ML training or voice-bot model can OOM-kill PostgreSQL, because the kernel picks the biggest process.
- Unbounded JSON logs can fill the disk.
- Floating image tags change under you on a rebuild.
- The stock PostgreSQL settings assume a tiny machine.

**Files:**
- Modify: `deploy/vps/docker-compose.yml`:
  - an `x-logging` anchor applied to every service;
  - `mem_limit`, `mem_reservation`, `cpus`, `oom_score_adj` and (postgres) `shm_size`, plus a `command:` with `-c` flags;
  - a Redis `command` with `--maxmemory` and `--maxmemory-policy noeviction` (BullMQ needs `noeviction`);
  - every `image:` pinned to an exact version. The CRM image is already pinned by `CRM_VERSION`.
- Modify: `deploy/vps/.env.example`. Add `NODE_OPTIONS` guidance for web and worker (`--max-old-space-size` just under the limit), and a comment on the pool budget.
- Create: `tests/vps-compose-config.test.ts`, a text-level check. **No new dependency:** don't import the transitive `js-yaml`. Split the file into service blocks by two-space-indented keys under `services:`.
- Modify: `docs/VPS_DEPLOYMENT.md`. Replace the manual log-rotation section (around lines 518–531) with "set in docker-compose.yml"; add the swap-file step.

**Starting values** (B2-1 overrides them; record the final numbers and the reason in the ledger):

| Service | `mem_limit` / `mem_reservation` | `cpus` | Notes |
|---|---|---|---|
| postgres | 5g / 4g | 2.0 | `oom_score_adj: -500`, `shm_size: 512m`, `memswap_limit` = `mem_limit` (no swapping the database) |
| redis | 768m / 256m | 0.5 | `--maxmemory 512mb --maxmemory-policy noeviction` |
| web | 2g / 768m | 1.5 | `NODE_OPTIONS=--max-old-space-size=1536` |
| worker | 2g / 768m | 1.5 | PDF, exports and imports |
| ml-service | 2.5g / 1g | 1.0 | sentence-transformers |
| voice-bot | 1.5g / 256m | 1.0 | off at launch; the limit still applies |
| unnatividya-web | 768m / 256m | 0.5 | **only a limit and logging are added**; no other change to the website service |
| caddy | 256m / 64m | 0.5 | |
| backup (B1-2) / migrate (B2-4) | 1g / – | 1.0 | one-off |

Limits add up to more than 15 GiB on purpose: they **contain** a runaway process rather than reserve memory, and the reservations add up to under 9 GiB. A host swap file of 4 GB with `vm.swappiness=10` is a cushion against a hard OOM (runbook step, not compose). B1-3's throwaway restore container (2g) runs at 04:30 IST, when the load is lowest.

**PostgreSQL flags** (`command: ["postgres", "-c", "…", …]`; starting values for 5 GB, NVMe and 4 shared vCPUs):
```
shared_buffers=1536MB  effective_cache_size=4GB  work_mem=16MB  maintenance_work_mem=256MB
max_connections=150  superuser_reserved_connections=3
wal_buffers=16MB  max_wal_size=2GB  min_wal_size=512MB  checkpoint_completion_target=0.9
random_page_cost=1.1  effective_io_concurrency=200
max_worker_processes=4  max_parallel_workers=2  max_parallel_workers_per_gather=1
idle_in_transaction_session_timeout=60s
log_min_duration_statement=1000  log_lock_waits=on  log_temp_files=0
autovacuum_vacuum_scale_factor=0.05  autovacuum_analyze_scale_factor=0.02
```

**Connection budget**, written into `.env.example` as a comment: web 43 + worker 43 (each at most main 20 + tenant 20 + realtime 3), ml-service ≤ 10, website ≤ 10, `comm_service` 5 (P1), migrate/backup/ops 5, admin 3. That is about 119 of 150. If B2-1 shows the tenant pool is never used while `ENFORCE_TENANT_RLS` is off, record that. Lowering `DATABASE_POOL_MAX` for the worker is the first lever if the budget is tight.

- [ ] **Step 1: failing test.** Create `tests/vps-compose-config.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const compose = readFileSync("deploy/vps/docker-compose.yml", "utf8");
function serviceBlock(name: string) {
  const start = compose.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`service ${name} missing`);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/);
  const endOfServices = rest.search(/\n[a-z]/); // next top-level key (networks:, volumes:)
  const ends = [next < 0 ? Infinity : next + 1, endOfServices < 0 ? Infinity : endOfServices].filter(Number.isFinite);
  return rest.slice(0, Math.min(...ends));
}
const SERVICES = ["postgres", "redis", "web", "worker", "ml-service", "voice-bot", "unnatividya-web", "caddy"];

describe("VPS compose limits (OPS-7)", () => {
  it.each(SERVICES)("%s has a memory limit and rotated logs", (name) => {
    const block = serviceBlock(name);
    expect(block).toMatch(/\n    mem_limit: \d+(\.\d+)?[mg]\n/);
    expect(block).toMatch(/\n    logging: \*default-logging\n/);
  });

  it("pins every third-party image to an exact version", () => {
    for (const [, image] of compose.matchAll(/\n    image: ([^\n]+)/g)) {
      if (image.includes("${CRM_IMAGE")) continue;
      expect(image).toMatch(/^[a-z0-9./-]+:\d+\.\d+(\.\d+)?(-alpine[\d.]*)?(@sha256:[0-9a-f]{64})?$/);
    }
  });

  it("keeps PostgreSQL out of swap and tuned", () => {
    const pg = serviceBlock("postgres");
    expect(pg).toMatch(/oom_score_adj: -\d+/);
    expect(pg).toMatch(/shared_buffers=/);
    expect(pg).toMatch(/max_connections=/);
  });

  it("gives Redis a noeviction memory cap", () => {
    expect(serviceBlock("redis")).toMatch(/--maxmemory-policy", "noeviction"/);
  });
});
```

  Run it. It fails on every service.

- [ ] **Step 2: implement.** Add `x-logging: &default-logging {driver: json-file, options: {max-size: "10m", max-file: "5"}}` at the top of the file. Pin the images to the versions running today:
  - `docker compose exec postgres postgres --version` → `postgres:16.<minor>-alpine`;
  - `redis-server --version` → `redis:7.<minor>.<patch>-alpine`;
  - `caddy version` → `caddy:2.<minor>.<patch>-alpine`.

  **Pick tags that exist on Docker Hub** (the operator checks with `docker pull`) and are at least two weeks old. Use the same tag for `alpine` in B1-2's tar step.
- [ ] **Step 3:** if Docker is available, run `docker compose … config --quiet`.

**Verify:**
```zsh
npx vitest run tests/vps-compose-config.test.ts
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env.example config --quiet   # if Docker is installed
```

**Manual check (operator, deploy B-1):** after `docker compose up -d` (PostgreSQL restarts once, which is a short outage; schedule it):
- `docker inspect --format '{{.HostConfig.Memory}}' <container>` shows the limit;
- `psql -c 'show shared_buffers'`;
- `redis-cli config get maxmemory-policy` → `noeviction`;
- `docker stats` stays under the reservations at idle.

---

### Task B2-3: Migration runner: lock timeout with retry, `USAGE`-only schema grant, separate migration credentials (fixes: OPS-5, BE-21 part)

**Why:**
- A migration that waits for a lock (for example behind ml-service's long read) blocks every later query on that table.
- After hardening, the runner's `grant all on schema public` would hand `CREATE` back to the app login.
- Migrations must run as the owner (B2-5), not as the app login.

**Files:**
- Modify: `scripts/db-migrate-local.js`:
  - `applyMigration`: after `begin`, run `set local lock_timeout = '5s'`. On SQLSTATE `55P03` (`lock_not_available`), roll back and retry up to 3 times with 2 s, 4 s and 8 s back-off, then fail. A migration file that sets its own `lock_timeout` (0165–0167) still wins, because its `set local` comes later in the same transaction.
  - `grantAppRolePrivileges`: `grant usage on schema public` instead of `grant all`. Keep `alter schema public owner to <app role>` **only** for the bootstrap path, as today. For local development this changes nothing, because the dev app role owns the schema.
  - Export `applyMigration` and `grantAppRolePrivileges` for tests: `module.exports = {...}`, with `main()` running only when `require.main === module`.
- Create: `tests/db-migrate-runner.test.ts`, with a mocked `client.query`.
- Create: `scripts/migration-lock-timeout-smoke.ts`, on a disposable database (see the index's "Disposable database recipe"):
  - one connection holds `lock table "Tenant" in access exclusive mode`;
  - call the exported `applyMigration` with a temporary SQL file (`alter table "Tenant" add column if not exists "phaseBProbe" text`; the file lives in the OS temp folder, not `migrations/`) and assert that it retries and then fails with 55P03;
  - release the lock and assert that it succeeds;
  - drop the probe column and the database.

**Interfaces:** `applyMigration(client, filePath, { lockTimeoutMs = 5000, retries = 3, sleep = ms => … })`. The options object is new and defaults to production values, so tests pass `sleep: async () => {}`.

- [ ] **Step 1: failing test.** `tests/db-migrate-runner.test.ts`:

```ts
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const runner = require("../scripts/db-migrate-local.js");

function tempMigration(sql = "select 1;") {
  const file = join(mkdtempSync(join(tmpdir(), "mig-")), "9999_probe.sql");
  writeFileSync(file, sql);
  return file;
}

describe("migration runner (OPS-5, BE-21)", () => {
  it("sets a local lock_timeout before running the file", async () => {
    const query = vi.fn(async (sql: string) => (sql.startsWith("select \"checksum\"") ? { rowCount: 0, rows: [] } : { rows: [] }));
    await runner.applyMigration({ query }, tempMigration(), { sleep: async () => {} });
    const sqls = query.mock.calls.map(([sql]) => String(sql));
    expect(sqls.indexOf("set local lock_timeout = '5000ms'")).toBe(sqls.indexOf("begin") + 1);
  });

  it("retries on lock_not_available, then gives up", async () => {
    let attempts = 0;
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith("select \"checksum\"")) return { rowCount: 0, rows: [] };
      if (sql === "select 1;") { attempts += 1; throw Object.assign(new Error("lock"), { code: "55P03" }); }
      return { rows: [] };
    });
    await expect(runner.applyMigration({ query }, tempMigration(), { sleep: async () => {} })).rejects.toThrow();
    expect(attempts).toBe(4); // first try + 3 retries
  });

  it("grants only USAGE on schema public to the app role in upgrade mode", async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    await runner.grantAppRolePrivileges({ query }, true);
    const sqls = query.mock.calls.map(([sql]) => String(sql));
    expect(sqls.some((sql) => /grant all on schema public/i.test(sql))).toBe(false);
    expect(sqls.some((sql) => /grant usage on schema public/i.test(sql))).toBe(true);
  });
});
```

  Run it. It fails: there are no exports, and no `set local`.

- [ ] **Step 2: implement.** Keep the advisory lock, `repairBaselinedMigrations` and the phone normalisation step unchanged. A failed attempt keeps writing the `FAILED` ledger row exactly as today, and only on the **final** attempt.
- [ ] **Step 3: smoke.** Write the smoke and run it with explicit env (index recipe).

**Verify:**
```zsh
npx vitest run tests/db-migrate-runner.test.ts
# disposable DB; see the index recipe for DB_URL. Every variable is explicit; nothing comes from .env:
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= \
  npx tsx scripts/migration-lock-timeout-smoke.ts
# Prove the runner still applies the full chain to a fresh DB:
DATABASE_URL="$DB2_URL" DIRECT_DATABASE_URL="$DB2_URL" BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql TENANT_DATABASE_URL= \
  node scripts/db-migrate-local.js
npx eslint scripts/db-migrate-local.js tests/db-migrate-runner.test.ts scripts/migration-lock-timeout-smoke.ts
```

**Manual check:** none.

---

### Task B2-4: `deploy.sh`: backup → stop web and worker → migrate → start; Caddy maintenance page and body-size limit (fixes: OPS-5, OPS-12 part)

**Why:** The owner's rule, until now a manual step in the deploy checklist, becomes the script's behaviour:
- a release that carries migrations takes an off-server backup first;
- it stops the writers;
- it migrates with the owner credentials;
- then it starts the new version.

A release without migrations keeps today's quick swap.

**Files:**
- Modify: `deploy/vps/scripts/deploy.sh`.
- Modify: `deploy/vps/docker-compose.yml`. Add a `migrate` service:
  - `profiles: ["ops"]`;
  - the CRM image;
  - `env_file: [.env, .env.db-admin]`. The later file overrides `DIRECT_DATABASE_URL` with the owner login after B2-6. Until then `.env.db-admin` may be empty;
  - `networks: [data-pg]`;
  - `command: ["node", "scripts/db-migrate-local.js", "--upgrade"]`.
- Create: `deploy/vps/db-admin.env.example`, documenting `DIRECT_DATABASE_URL` (the owner login, after B2-6) and `POSTGRES_ADMIN_USER`. This name avoids the `.env*` ignore rule; the real file is `deploy/vps/.env.db-admin`.
- Modify: `deploy/vps/scripts/migrate-postgres.sh`, to use the `migrate` service.
- Modify: `deploy/vps/caddy/Caddyfile`, in the `{$APP_DOMAIN}, {$API_DOMAIN}` site only:
  - `request_body { max_size 30MB }`; attachments are capped at 25 MB;
  - a `handle_errors 502 503 504` block that answers a static, unbranded "Down for maintenance, back in a few minutes" HTML with `Retry-After: 120`. API paths (`/api/*`) get JSON `{"error":"MAINTENANCE"}` instead.
  - The website site block is **not touched.**
- Create: `tests/deploy-script.test.ts`, using `tests/helpers/shell-stubs.ts` from B1-2.

**Interfaces (new behaviour):**
1. Pull, as today.
2. Run `"${DC[@]}" --profile ops run --rm --no-deps migrate node scripts/check-migrations-applied.js` and capture its output:
   - any `DRIFT:` or `FAILED:` line → `revert "Migration ledger problem: …"`, without touching the running version;
   - no `PENDING:` line → today's path: `up -d --no-deps --wait web worker`, then the health check.
3. When there are `PENDING:` lines:
   1. Unless `SKIP_PREDEPLOY_BACKUP=1`, run `"$VPS_DIR/scripts/backup-offsite.sh" --label predeploy --tag "$VERSION"`. If it fails, abort before stopping anything (exit 1, with the version left unchanged).
   2. `"${DC[@]}" stop web worker`. voice-bot, ml-service and the website keep running; Caddy shows the maintenance page.
   3. `"${DC[@]}" --profile ops run --rm --no-deps migrate`.
      - On failure: `set_version "$PREVIOUS"`, `up -d --no-deps --wait web worker`, exit 1, with the message "Migrations failed; the previous version was started again on the partly migrated schema (additive migrations only)".
      - Each file is its own transaction, so a failure leaves earlier files applied and the failing file rolled back.
   4. `up -d --no-deps --wait web worker` with the new version, then the health check. On failure, revert as today.
4. `SKIP_MIGRATE=1` (used by `rollback.sh`) still skips steps 2–3 entirely.
5. The deploy history line records `migrated` or `no-migrations`.

- [ ] **Step 1: failing test.** `tests/deploy-script.test.ts`. The `docker` stub prints `PENDING: 0169_x.sql` for the `check-migrations-applied.js` call when `$PENDING=1`, and exits `$MIGRATE_EXIT` for the `migrate` run. A `backup-offsite.sh` stub is placed in the fake `scripts/` folder and exits `$BACKUP_EXIT`.

```ts
import { describe, expect, it } from "vitest";
import { fakeVps } from "./helpers/shell-stubs";

const ENV = "CRM_VERSION=sha-old\n";
function setup(opts: { pending: boolean; backupExit?: number; migrateExit?: number }) {
  const vps = fakeVps(["deploy/vps/scripts/deploy.sh"], { ".env": ENV, "docker-compose.yml": "services: {}\n" });
  vps.stub("docker", dockerStubBody(opts)); // see the stub description above
  vps.stubScript("backup-offsite.sh", `exit ${opts.backupExit ?? 0}`); // a stub placed in scripts/
  return vps;
}
const idx = (calls: string[], needle: string) => calls.findIndex((call) => call.includes(needle));

describe("deploy.sh safe migration flow (OPS-5)", () => {
  it("without pending migrations: no backup, no stop", () => {
    const vps = setup({ pending: false });
    expect(vps.run("deploy.sh", ["sha-new"]).status).toBe(0);
    expect(vps.calls().some((call) => call.includes("backup-offsite.sh"))).toBe(false);
    expect(vps.calls().some((call) => / stop web worker/.test(call))).toBe(false);
  });

  it("with pending migrations: backup, then stop, then migrate, then start", () => {
    const vps = setup({ pending: true });
    expect(vps.run("deploy.sh", ["sha-new"]).status).toBe(0);
    const calls = vps.calls();
    expect(idx(calls, "backup-offsite.sh --label predeploy")).toBeLessThan(idx(calls, " stop web worker"));
    expect(idx(calls, " stop web worker")).toBeLessThan(idx(calls, "run --rm --no-deps migrate"));
    expect(idx(calls, "run --rm --no-deps migrate")).toBeLessThan(idx(calls, "up -d --no-deps --wait"));
  });

  it("aborts before stopping anything when the backup fails", () => {
    const vps = setup({ pending: true, backupExit: 5 });
    expect(vps.run("deploy.sh", ["sha-new"]).status).toBe(1);
    expect(vps.calls().some((call) => / stop web worker/.test(call))).toBe(false);
  });

  it("starts the previous version again when migrations fail", () => {
    const vps = setup({ pending: true, migrateExit: 1 });
    expect(vps.run("deploy.sh", ["sha-new"]).status).toBe(1);
    expect(require("node:fs").readFileSync(`${vps.vps}/.env`, "utf8")).toMatch(/CRM_VERSION=sha-old\n?$/);
  });
});
```

  Add `stubScript(name, body)` to `tests/helpers/shell-stubs.ts`; it writes an executable into the fake `deploy/vps/scripts/`. Run the test. It fails.

- [ ] **Step 2: implement** the script, the compose service and the Caddyfile changes.

**Verify:**
```zsh
npx vitest run tests/deploy-script.test.ts
bash -n deploy/vps/scripts/deploy.sh
docker run --rm -v "$PWD/deploy/vps/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" -e APP_DOMAIN=app.example.com -e API_DOMAIN=api.example.com -e UNNATIVIDYA_DOMAIN=example.org -e ACME_EMAIL=a@example.com caddy:<pinned tag> caddy validate --config /etc/caddy/Caddyfile   # if Docker is installed
```

**Manual check (operator, deploy B-2):**
- the first release with a migration shows a `predeploy/` set in S3;
- `docker compose ps` shows web and worker stopped during the migration;
- a browser on the app shows the maintenance page in that window;
- the deploy history line says `migrated`.

---

### Task B2-5: Restricted-login SQL, wrapper and disposable-database smoke (Group 2 decision 3; PUBLIC TEMP)

**Why:** The hardening release has to be scripted, reviewed and tested on a disposable copy of the real schema before it touches production. The exact same SQL file must be what production runs.

**Target state** (option A of D5, the recommended one):

| Login | Attributes | Owns | Used by |
|---|---|---|---|
| `crm_admin` (new) | `SUPERUSER LOGIN`; password only in `deploy/vps/.env.db-admin` (mode `0600`) and the password manager | nothing | backups (`pg_dumpall` / `pg_dump`), restore, B2-6, `setup-unnatividya-db.sh`, emergencies. Becomes `POSTGRES_USER` / `POSTGRES_ADMIN_USER` in `.env` |
| `crm_owner` (new) | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION`; password only in `.env.db-admin` | database `crm`, schemas `public` and `auth`, every table, sequence and function there (`REASSIGN OWNED BY crm_app TO crm_owner`) | migrations, through the `migrate` service (`DIRECT_DATABASE_URL`) |
| `crm_app` (existing) | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS`; **password rotated** | nothing | web, worker, ml-service (`DATABASE_URL`) |

**Grants:**
- `crm_app`:
  - `CONNECT` on `crm`;
  - `USAGE` on `public` and `auth`;
  - `SELECT, INSERT, UPDATE, DELETE` on all tables;
  - `USAGE, SELECT, UPDATE` on all sequences;
  - `EXECUTE` on `public.crm_lead_status_category(text,text)` (made SECURITY INVOKER by 0167) and `auth.jwt()`;
  - `ALTER DEFAULT PRIVILEGES FOR ROLE crm_owner IN SCHEMA public GRANT …`, so future tables work.
- **PUBLIC** loses:
  - `TEMPORARY` and `CONNECT` on `crm`;
  - `CONNECT` on `unnatividya`, re-granted to `unnatividya_app` only;
  - `CONNECT` on `postgres`;
  - `CREATE` on schema `public` (PostgreSQL 16 defaults already omit it; revoke explicitly anyway).
- **No one** gets `TEMP` back: nothing at runtime needs it (see the findings table).

**Files:**
- Create: `deploy/vps/sql/harden-db-roles.sql`, written for psql variables, idempotent, and in one transaction where PostgreSQL allows (role attributes and database grants can't be split across databases in one transaction; use `\connect` sections). Steps:
  1. assert `current_user` is a superuser **other than** `crm_app`; otherwise `\quit` with an error;
  2. `crm_owner` / `crm_app` role attributes and passwords (from `-v` variables, never literals);
  3. `REASSIGN OWNED BY crm_app TO crm_owner` in `crm`;
  4. the grants, default privileges and PUBLIC revokes above.
- Create: `deploy/vps/sql/harden-db-roles-rollback.sql`: `ALTER ROLE crm_app SUPERUSER`, `REASSIGN OWNED BY crm_owner TO crm_app`, then re-grant `TEMPORARY`/`CONNECT` to PUBLIC. This is today's state, kept only for a failed release.
- Create: `deploy/vps/sql/check-db-roles.sql`, a read-only report: role attributes, owner counts, the `datacl` of the three databases, `has_database_privilege('public', 'crm', 'TEMP')`, and `has_schema_privilege('crm_app', 'public', 'CREATE')`. It prints `HARDENED` or `NOT HARDENED` on its last line.
- Create: `deploy/vps/scripts/harden-db-roles.sh`. It runs `check-db-roles.sql`, then `harden-db-roles.sql` (passwords read from `.env.db-admin`, passed with `psql -v`, never echoed), then `check-db-roles.sql`, as `-U "$POSTGRES_ADMIN_USER"` through `docker compose exec -T postgres`. With `--rollback` it runs the rollback file.
- Create: `scripts/db-restricted-login-smoke.ts`. Named `*-smoke.ts` on purpose, so CI's database job runs it; CI's PostgreSQL user is a superuser. It follows `scripts/communications-p0-isolation-check.ts`:
  - **loopback only**, refusing in production;
  - generated names `phaseb_<hex>` for the database, `crm_owner`, `crm_app` and a sibling database standing in for the website;
  - cleanup in `finally`.
- Modify: `deploy/vps/.env.example` and `deploy/vps/db-admin.env.example`. Document `POSTGRES_ADMIN_USER`, and show `DIRECT_DATABASE_URL` belonging to `.env.db-admin` after hardening. `.env` keeps `DATABASE_URL` (`crm_app`).
- Modify: `deploy/vps/scripts/backup-upgrade.sh` and `setup-unnatividya-db.sh`: `-U "${POSTGRES_ADMIN_USER:-$POSTGRES_USER}"`. (`backup-offsite.sh` already does this, from B1-2.)

**What the smoke checks:**
1. As a superuser:
   - create the database and the two login roles **with today's production shape**: `crm_app SUPERUSER BYPASSRLS`, owning everything;
   - migrate with `DIRECT_DATABASE_URL` and `DATABASE_URL` both pointing at `crm_app`, plus `BASE_SCHEMA_SQL_PATH`;
   - seed one tenant and one lead with a small insert.
2. Run **`deploy/vps/sql/harden-db-roles.sql`** itself through `psql` (`PSQL_PATH` honoured), with generated passwords as `-v` variables.
3. As `crm_app`, each of these **must fail**:
   - `create table x(id int)`; `create temp table t(id int)`; `alter table "Lead" add column z int`; `drop table "Lead"`;
   - `create role r`; `copy (select 1) to program 'true'`; `select pg_read_file('postgresql.conf')`; `alter system set work_mem='1MB'`;
   - `set role crm_owner`; connecting to the sibling database.
4. As `crm_app`, each of these **must work**:
   - for every table in `public`, `has_table_privilege(current_user, oid, 'SELECT,INSERT,UPDATE,DELETE')`;
   - `nextval` on every sequence the app uses;
   - `select public.crm_lead_status_category(...)`;
   - `pg_advisory_xact_lock(1)`;
   - insert and select on `"Lead"` for the seeded tenant without setting tenant context, which proves the BYPASSRLS behaviour is unchanged.
5. As `crm_owner`:
   - rerun `node scripts/db-migrate-local.js --upgrade` with explicit env; it applies nothing and exits 0;
   - create a probe table; `crm_app` can select it (default privileges); drop it.
6. `check-db-roles.sql` ends with `HARDENED`.
7. `harden-db-roles.sql` run a second time changes nothing (idempotent).
8. `harden-db-roles-rollback.sql` restores superuser (check `rolsuper`). Then harden again, so the file is tested both ways.

- [ ] **Step 1: failing test.** Write the smoke first. It fails because the SQL files don't exist.
- [ ] **Step 2: write** the three SQL files, the wrapper and the env docs.
- [ ] **Step 3: run the real smoke suite as the hardened app login.** This is the strongest evidence that nothing at runtime needed superuser or ownership. Use one disposable database: hardened, seeded the way CI seeds it (`npm run demo:seed` with explicit env, as CI does), then every `scripts/*-smoke.ts` one at a time **with `DATABASE_URL` set to the hardened `crm_app`**, demo-seed-smoke last and never in parallel (phase A rule). Record any smoke that needs the owner; that's a finding to fix before B2-6.

**Verify** (zsh; every variable explicit; see the index recipe for `ADMIN_URL`):
```zsh
LOCAL_POSTGRES_ADMIN_URL="$ADMIN_URL" NODE_ENV=test TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= \
  npx tsx scripts/db-restricted-login-smoke.ts
# Full smoke loop against a hardened disposable DB ($APP_URL_HARDENED = crm_app@phaseb_<hex>):
for f in scripts/*-smoke.ts; do
  DATABASE_URL="$APP_URL_HARDENED" DIRECT_DATABASE_URL="$OWNER_URL_HARDENED" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= \
    npx tsx "$f" || echo "FAILED: $f"
done
npx eslint scripts/db-restricted-login-smoke.ts
```

**Manual check:** a reviewer reads `harden-db-roles.sql` line by line against the target-state table. It's a security-critical change, so it gets an independent (opus) reviewer.

---

### Task B2-6: The hardening release in production (operator runbook; after B1-5)

**Why:** The owner's go-live rule. It is its own release, so a problem can be rolled back without unpicking other changes.

**Preconditions (all of them; record each in the ledger):**
1. B1-5 is complete: at least one cron-run restore test from S3 passed in the last 7 days, and the rebuild rehearsal is done.
2. B2-5's smoke and the full smoke loop as the hardened login are green on the release commit.
3. A maintenance window of about 1 hour, announced (no customers yet, so a note to the owner is enough).

**Files:** create `docs/runbooks/DB_ROLE_HARDENING.md` with exactly these steps. No code change.

**Steps:**
1. Run `backup-offsite.sh --label predeploy --tag pre-hardening`. It must succeed.
2. Create `crm_admin`, the second superuser. Generate its password on the server into `.env.db-admin`, then pass it to `psql -U crm_app -v p="$PASS" -f -` on stdin with `create role crm_admin superuser login password :'p';`. psql variables don't expand inside `-c`, and the password must never appear in a command line. Reconnect as `crm_admin` to prove it works. Save the password in the password manager.
3. Generate new passwords for `crm_owner` and `crm_app` into `.env.db-admin`.
   - In `.env`: update `DATABASE_URL` **and** `DIRECT_DATABASE_URL` to `crm_app`'s new password. ml-service reads `DIRECT_DATABASE_URL` first (`ml-service/app/config.py`), so it must not hold the owner login. Set `POSTGRES_USER=crm_admin` and `POSTGRES_ADMIN_USER=crm_admin`. (`POSTGRES_USER` only matters for the container's healthcheck and the ops scripts, because the volume already exists.)
   - In `.env.db-admin` only: `DIRECT_DATABASE_URL`, pointing at `crm_owner`. Only the `migrate` service reads that file.
4. `docker compose stop web worker ml-service`.
5. `deploy/vps/scripts/harden-db-roles.sh`. The last line must say `HARDENED`.
6. `docker compose up -d --wait web worker ml-service`. Check:
   - `/api/health`;
   - a sign-in;
   - a lead edit;
   - a file download;
   - the worker heartbeat;
   - `docker compose --profile ops run --rm migrate node scripts/check-migrations-applied.js`, which passes;
   - the website's `/api/health`, which is unaffected.
7. That night, the backup run (as `crm_admin`) succeeds. Check the heartbeat.

**Rollback (any failed check in steps 5–6):**
- `harden-db-roles.sh --rollback`;
- restore the previous `.env` from the step 1 set (or the copy kept beside it);
- `up -d web worker ml-service`.

After the rollback, write down what failed. The release is retried only after a fix and a new B2-5 run.

**Verify:** `check-db-roles.sql` prints `HARDENED`. The ledger has the date and the outputs.

**Manual check:** the owner clicks through sign-in, a lead, a form submission and a report, and confirms nothing changed.

**After B2-6:** update `docs/communications-phase-0/AGENT_HANDOFF.md` and the G2 design's recorded state through the Communications stream (not this plan): "crm_app restricted (no superuser, DDL or PUBLIC TEMP); row filtering still bypassed until phase F".
