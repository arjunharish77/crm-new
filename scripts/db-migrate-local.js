/* eslint-disable no-console */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  appDatabaseUrl,
  directDatabaseUrl,
  roleNameFromUrl,
  quoteIdentifier,
  checksum,
  withClient,
  ensureMigrationTable,
  migrationFiles,
} = require("./db-utils");

const psqlCommand = process.env.PSQL_PATH || "psql";

function runPsql(databaseUrl, filePath, label) {
  const result = spawnSync(psqlCommand, [databaseUrl, "--single-transaction", "--set", "ON_ERROR_STOP=1", "--file", filePath], {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status}`);
}

async function applyOptionalBaseSchema(client) {
  const tenantTable = await client.query("select to_regclass('public.\"Tenant\"') as table_name");
  // An existing installation must run pending migrations, never re-baseline them.
  if (tenantTable.rows[0]?.table_name) return;
  const baseSchemaPath = process.env.BASE_SCHEMA_SQL_PATH;
  if (!baseSchemaPath) throw new Error("Base CRM schema is missing. Set BASE_SCHEMA_SQL_PATH for a fresh installation.");
  const absolutePath = path.resolve(baseSchemaPath);
  const manifestPath = `${absolutePath}.manifest.json`;
  if (!fs.existsSync(manifestPath)) throw new Error(`Verified bootstrap manifest is required: ${manifestPath}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const hash = checksum(fs.readFileSync(absolutePath, "utf8"));
  if (manifest.schemaChecksum !== hash) throw new Error("Bootstrap schema does not match its manifest");
  const files = new Map(migrationFiles().map((file) => [path.basename(file), file]));
  for (const entry of manifest.migrations) {
    if (!files.has(entry.id) || checksum(fs.readFileSync(files.get(entry.id), "utf8")) !== entry.checksum) {
      throw new Error(`Bootstrap migration does not match its manifest: ${entry.id}`);
    }
  }
  const objects = await client.query(`select tablename from pg_tables where schemaname = 'public' and tablename <> 'SchemaMigration'`);
  if (objects.rowCount) throw new Error("Refusing bootstrap into a non-empty database without Tenant; inspect and restore manually");
  await client.query("drop schema if exists public cascade");
  await client.query("create schema if not exists auth");
  await client.query(`create or replace function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$`);
  runPsql(directDatabaseUrl(), absolutePath, "Base schema restore");
  await ensureMigrationTable(client);
  await client.query('insert into "SchemaMigration" (id, checksum, status) values ($1, $2, $3)', [`base:${path.basename(absolutePath)}`, hash, "APPLIED"]);
  // This frozen manifest covers only migrations already contained in this dump.
  for (const entry of manifest.migrations) {
    await client.query('insert into "SchemaMigration" (id, checksum, status) values ($1, $2, $3)', [entry.id, entry.checksum, "APPLIED"]);
  }
  console.log(`Restored bootstrap schema with ${manifest.migrations.length} historical migrations; newer migrations will run normally.`);
}

// Append-only tables: the blanket table grant below (and the default privileges) would hand the
// app role UPDATE/DELETE again on every run, so they are taken back right after it. Their own
// triggers refuse UPDATE/DELETE/TRUNCATE anyway; this keeps the privilege list honest too. A table
// that doesn't exist yet (an older database, or before its migration) is skipped.
//   PlatformAuditLog: B21, migration 0169.   SecretAccess: the secret-access log (migration 0170).
//   CommunicationCreditEntry: the communications credit journal (P2 WP-I, migration 0182).
//   CommunicationConsentEvent, CommunicationPurposeBasisChange: P2 WP-H consent proof (migration 0181).
//   MarketingCampaignVersion, MarketingCampaignVariant: frozen campaign versions (P3 WP-3A, migration 0186).
//   CommunicationSendingStateEvent: reputation sending-state history (P3 WP-3K, migration 0191).
//   MarketingCampaignAudienceDefinition, MarketingCampaignAudienceSnapshotMember, MarketingCampaignAudienceExclusion:
//     frozen audience definitions, snapshot members and run exclusions (P3 WP-3D, migration 0189).
//   MarketingCampaignRunEvent: campaign run execution history (P3 WP-3F, migration 0196).
//   LeadContactFlagChange: lead do-not-contact flag history (owner decision 14 Dec 2026, migration 0197).
//   CommunicationLinkCatalogue: campaign/template link catalogue, the click redirect's only targets (P3 WP-3L, migration 0199).
//   CommunicationRoutingRuleVersion: email routing rule version history (P3 WP-3J, migration 0201).
// Every public table whose migration installs an unconditional "no update / no delete" trigger (review
// P2-P3 M-5: derived from the migrations and base schema; tests/append-only-lists.test.ts fails when this
// list, deploy/vps/sql/harden-db-roles.sql, deploy/vps/sql/check-db-roles.sql or
// scripts/db-restricted-login-smoke.ts diverge; scripts/db-setup-tenant-role-local.js reads this export).
const APPEND_ONLY_TABLES = ["PlatformAuditLog", "SecretAccess", "CommunicationCreditEntry", "CommunicationConsentEvent", "CommunicationPurposeBasisChange", "MarketingCampaignVersion", "MarketingCampaignVariant", "MarketingCampaignAudienceDefinition", "MarketingCampaignAudienceSnapshotMember", "MarketingCampaignAudienceExclusion", "CommunicationSendingStateEvent", "MarketingCampaignRunEvent", "LeadContactFlagChange", "CommunicationLinkCatalogue", "CommunicationRoutingRuleVersion", "CommunicationDomainCheck", "CommissionLedger", "GamificationPointsLedger", "PortalPaymentLedger", "PortalReceipt"];

// Phase B B2-3 (BE-21): the app login gets USAGE on the schema, never ALL. ALL includes CREATE, which
// would let a non-owner app login create tables after the restricted-login release (B2-5). Run as
// the migration login (DIRECT_DATABASE_URL): after that release it is the schema owner, `crm_owner`,
// so the default privileges below apply to the tables it creates. The schema is handed to the app
// role only on the bootstrap path (a fresh local/CI database), never in --upgrade mode.
async function grantAppRolePrivileges(client, upgradeOnly = false) {
  const appRole = roleNameFromUrl(appDatabaseUrl());
  const quotedRole = quoteIdentifier(appRole);
  if (!upgradeOnly) await client.query(`alter role ${quotedRole} with bypassrls`);
  await client.query(`grant usage on schema public to ${quotedRole}`);
  if (!upgradeOnly) await client.query(`alter schema public owner to ${quotedRole}`);
  const auth = await client.query(`select to_regnamespace('auth') is not null as present`);
  if (auth.rows[0]?.present) await client.query(`grant usage on schema auth to ${quotedRole}`);
  await client.query(`grant select, insert, update, delete on all tables in schema public to ${quotedRole}`);
  await client.query(`grant usage, select, update on all sequences in schema public to ${quotedRole}`);
  await client.query(`alter default privileges in schema public grant select, insert, update, delete on tables to ${quotedRole}`);
  await client.query(`alter default privileges in schema public grant usage, select, update on sequences to ${quotedRole}`);
  for (const table of APPEND_ONLY_TABLES) {
    const present = await client.query(`select to_regclass($1) is not null as present`, [`public.${quoteIdentifier(table)}`]);
    if (!present.rows[0]?.present) continue;
    // P3 WP-3D: while the app login still OWNS the table (the bootstrap path, or local development where
    // one login migrates and serves), revoking from it strips the owner's own UPDATE, and foreign-key checks
    // into the table (SELECT ... FOR KEY SHARE, run as the owner) then fail with "permission denied" (seen
    // for MarketingCampaignVariant -> MarketingCampaignVersion). The blanket grant above has already given
    // UPDATE/DELETE back to the owner; the triggers refuse changes anyway, and hardening revokes from the app
    // login once the migration owner owns the table.
    const owner = await client.query(`select pg_get_userbyid(relowner) as owner from pg_class where oid = to_regclass($1)`, [`public.${quoteIdentifier(table)}`]);
    if (owner.rows?.[0]?.owner === appRole) continue;
    await client.query(`revoke update, delete, truncate on public.${quoteIdentifier(table)} from ${quotedRole}`);
  }
  // The ledger is written only by migrations; the app only reads it (platform admin schema status).
  // Skipped when the app login is the migration login (local development), which must keep writing it.
  const self = await client.query("select current_user as login");
  if (self.rows[0]?.login && self.rows[0].login !== appRole) {
    await client.query(`revoke insert, update, delete on public."SchemaMigration" from ${quotedRole}`);
  }
}

const LOCK_NOT_AVAILABLE = "55P03";
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Phase B B2-3 (OPS-5, BE-21): each file runs in its own transaction with a local lock_timeout, so a
// migration waiting for a lock (for example behind a long read) fails fast instead of queueing every
// later query on that table behind it. On lock_not_available it rolls back and retries after 2 s,
// 4 s and 8 s, then fails. A file that sets its own lock_timeout (0165-0167) still wins: its
// `set local` runs later in the same transaction. The FAILED ledger row is written only when the
// file finally fails, exactly as before.
async function applyMigration(client, filePath, options = {}) {
  const { lockTimeoutMs = 5000, retries = 3, sleep = defaultSleep } = options;
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs <= 0) throw new Error(`Invalid lockTimeoutMs: ${lockTimeoutMs}`);
  const id = path.basename(filePath);
  const sql = fs.readFileSync(filePath, "utf8");
  const hash = checksum(sql);
  const existing = await client.query('select "checksum", "status" from "SchemaMigration" where "id" = $1', [id]);

  if (existing.rowCount) {
    const row = existing.rows[0];
    if (row.status === "APPLIED") {
      if (row.checksum !== hash) throw new Error(`Migration checksum changed after apply: ${id}`);
      console.log(`Skipped ${id}`);
      return;
    }
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      await client.query("begin");
      await client.query(`set local lock_timeout = '${lockTimeoutMs}ms'`);
      await client.query(sql);
      await client.query(
        'insert into "SchemaMigration" ("id", "checksum", "status") values ($1, $2, $3) on conflict ("id") do update set "checksum" = excluded."checksum", "status" = excluded."status", "appliedAt" = current_timestamp, "error" = null',
        [id, hash, "APPLIED"],
      );
      await client.query("commit");
      console.log(`Applied ${id}`);
      return;
    } catch (error) {
      await client.query("rollback");
      if (error && error.code === LOCK_NOT_AVAILABLE && attempt < retries) {
        const waitMs = 2000 * 2 ** attempt;
        console.log(`${id}: a lock wasn't available within ${lockTimeoutMs} ms; retrying in ${waitMs / 1000} s (${attempt + 1} of ${retries})`);
        await sleep(waitMs);
        continue;
      }
      await client.query(
        'insert into "SchemaMigration" ("id", "checksum", "status", "error") values ($1, $2, $3, $4) on conflict ("id") do update set "checksum" = excluded."checksum", "status" = excluded."status", "appliedAt" = current_timestamp, "error" = excluded."error"',
        [id, hash, "FAILED", error.message],
      );
      throw error;
    }
  }
}

// Phase B B2-3 / B2-5: after the restricted-login release the app login (crm_app) can't create or
// change tables, and migrations run as the schema owner through the `migrate` service, whose
// DIRECT_DATABASE_URL comes from deploy/vps/.env.db-admin. Refuse up front, with a pointer, rather than
// failing half-way through the first DDL statement: when the login can't create in schema public, or
// when public tables belong to another role (for example after a restore with --no-owner left them
// owned by the admin login). A superuser login (production before the release) passes.
async function assertMigrationLoginCanMigrate(client) {
  const { rows } = await client.query(
    `select current_user as login,
            (select rolsuper from pg_roles where rolname = current_user) as is_super,
            has_schema_privilege(current_user, 'public', 'CREATE') as can_create,
            (select count(*)::int from pg_tables where schemaname = 'public' and tableowner <> current_user) as foreign_tables`,
  );
  const row = rows[0] || {};
  if (row.is_super) return;
  if (!row.can_create) {
    throw new Error(
      `The migration login "${row.login}" can't create objects in schema public. Since the restricted-login ` +
        "release (phase B B2-5) migrations run as the schema owner: set DIRECT_DATABASE_URL to the owner login " +
        "(deploy/vps/.env.db-admin, read by the `migrate` compose service), not the app login.",
    );
  }
  if (row.foreign_tables > 0) {
    throw new Error(
      `${row.foreign_tables} table(s) in schema public are not owned by the migration login "${row.login}", so migrations ` +
        "that alter them would fail. After a restore this means the dump was restored with --no-owner: repair ownership " +
        "with deploy/vps/scripts/harden-db-roles.sh (it moves every object to the owner login), then migrate.",
    );
  }
}

// The pre-2026-09 runner re-baselined every migration file as APPLIED, without running it,
// whenever BASE_SCHEMA_SQL_PATH was set -- which the VPS .env always sets. The bootstrap dump
// genuinely contains 0001-0019 (see base-schema.sql.manifest.json), but 0020-0023 were added
// after it and so exist in the production ledger as APPLIED while their tables/columns were
// never created. Each entry below names a migration and a probe for the object it creates;
// the repair only re-runs a migration when the ledger claims APPLIED, the checksum matches the
// file exactly, and the probe proves the object is absent. On any correctly-migrated or fresh
// database every probe finds its object and nothing happens.
const BASELINE_REPAIRS = [
  { id: "0020_advanced_predictive_scoring.sql", probe: `select to_regclass('public."ScoringFeatureCatalog"') is not null as present` },
  { id: "0021_marketing_communications.sql", probe: `select to_regclass('public."MarketingCampaign"') is not null as present` },
  {
    id: "0022_form_submission_opportunity_link.sql",
    probe: `select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'FormSubmission' and column_name = 'opportunityId') as present`,
  },
  { id: "0023_external_integrations.sql", probe: `select to_regclass('public."ExternalIntegration"') is not null as present` },
];

async function repairBaselinedMigrations(client) {
  const files = new Map(migrationFiles().map((file) => [path.basename(file), file]));
  for (const repair of BASELINE_REPAIRS) {
    const filePath = files.get(repair.id);
    if (!filePath) continue;
    const ledger = await client.query('select "checksum", "status" from "SchemaMigration" where "id" = $1', [repair.id]);
    if (!ledger.rowCount || ledger.rows[0].status !== "APPLIED") continue; // normal apply path handles it
    const probe = await client.query(repair.probe);
    if (probe.rows[0]?.present) continue;
    const sql = fs.readFileSync(filePath, "utf8");
    if (ledger.rows[0].checksum !== checksum(sql)) {
      throw new Error(`Cannot repair ${repair.id}: ledger checksum differs from the migration file`);
    }
    try {
      await client.query("begin");
      await client.query(sql);
      await client.query('update "SchemaMigration" set "appliedAt" = current_timestamp, "error" = null where "id" = $1', [repair.id]);
      await client.query("commit");
      console.log(`Repaired ${repair.id} (ledger said APPLIED but its objects were missing; migration executed now)`);
    } catch (error) {
      await client.query("rollback");
      throw new Error(`Repair of ${repair.id} failed; nothing from it was committed: ${error.message}`);
    }
  }
}

// Fixed, app-specific advisory lock key -- prevents two concurrent migration runs (e.g. a
// deploy script and a developer running this locally at the same time) from racing each
// other mid-migration. Distinct from the per-rule keys distribution-engine.ts computes
// dynamically for assignment locking, so there's no collision risk between the two uses.
const MIGRATION_LOCK_KEY = 72727001;

async function main() {
  await withClient(directDatabaseUrl(), async (client) => {
    const lock = await client.query("select pg_try_advisory_lock($1) as acquired", [MIGRATION_LOCK_KEY]);
    if (!lock.rows[0]?.acquired) {
      throw new Error("Another migration run holds the lock (pg_try_advisory_lock failed) -- refusing to run concurrently.");
    }
    try {
      const upgradeOnly = process.argv.includes("--upgrade");
      if (upgradeOnly) {
        const existing = await client.query(`select to_regclass('public."Tenant"') as tenant, to_regclass('public."SchemaMigration"') as ledger`);
        if (!existing.rows[0]?.tenant || !existing.rows[0]?.ledger) throw new Error("Upgrade requires an existing CRM database and migration ledger; bootstrap will not run");
        await assertMigrationLoginCanMigrate(client);
      } else {
        await client.query("create schema if not exists public");
        await ensureMigrationTable(client);
        await applyOptionalBaseSchema(client);
      }
      // Must run before any pending migration: 0024+ were written against a schema that
      // already had 0020-0023's objects.
      await repairBaselinedMigrations(client);
      const files = migrationFiles();
      for (const file of files) {
        await applyMigration(client, file);
      }
      await require("./normalize-phone-data").normalizePhoneData(client);
      await grantAppRolePrivileges(client, upgradeOnly);
      console.log(`Migration complete. Checked ${files.length} migration files.`);
    } finally {
      await client.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
    }
  });
}

// Exported for tests (tests/db-migrate-runner.test.ts, scripts/migration-lock-timeout-smoke.ts).
// tests/migration-upgrade.test.ts runs this file in a vm sandbox without `module`; there it runs main().
if (typeof module !== "undefined") {
  module.exports = { applyMigration, grantAppRolePrivileges, assertMigrationLoginCanMigrate, APPEND_ONLY_TABLES };
}

if (typeof module === "undefined" || require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
