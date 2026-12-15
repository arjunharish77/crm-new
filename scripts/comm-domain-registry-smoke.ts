// Communications P2 domain-setup slice: migration 0173 and the CRM domain service on a generated
// PostgreSQL 16 database (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster;
// never production, never DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55439/postgres PSQL_PATH=... npx tsx scripts/comm-domain-registry-smoke.ts
//
// 1. The chain up to 0172 is bootstrapped by a superuser app login (a copy of the pre-0173 tree),
//    hardened with deploy/vps/sql/harden-db-roles.sql, then 0173 is applied by db-migrate-local.js
//    --upgrade as the NON-superuser migration owner (no CREATEROLE, no BYPASSRLS). The database stays
//    HARDENED; a rerun skips 0173. Since 14 Dec 2026 the upgrade tree carries EVERY migration from 0173
//    to the latest (WP-F's claim writes 0184's "CommunicationConfigurationSet"; a 0173-only world
//    fails at the first claim), all applied by the owner and all skipped on the rerun.
// 2. Schema checks: seeds, ownership trigger codes (exact, parent/child, platform, exception),
//    append-only history, no ACTIVE state, MAIL FROM rule, one open job per domain, defaults.
// 3. Row security with a generated restricted runtime login: tenant tables isolate, the ownership
//    registry is invisible and unwritable.
// 4. The CRM service on the generated database: Super Admin switch (audited), add (audited, limit 3,
//    cross-workspace ownership, parallel adds), claim under concurrency (one winner), the full loop
//    with the provisioner and the loopback SES stand-in (provision, poll, verify, drift, repair),
//    fence refusals, NOOP repeats, Check now with a fake resolver, removal request, feature-off
//    cancellation, no SenderIdentity change.
// 5. DKIM verification restart (owner approval 14 Dec 2026, G-W6): DKIM FAILED -> VERIFICATION_TIMED_OUT
//    -> scheduled check without the DNS records (no restart) -> Tenant Admin "Check again" (restart job,
//    pending check cancelled, history + audit) -> second "Check again" refused for 6 h -> restart
//    (PutEmailIdentityDkimAttributes once, SYSTEM audit, fresh window) -> timed out again -> scheduled
//    check inside the 6 h carries no restart -> SES confirms -> VERIFIED. Never a delete.
// Everything generated is dropped at the end and the leftover count is printed.
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0173_communication_tenant_domains.sql";
const hex = randomBytes(4).toString("hex");
const P = `p2dom_${hex}`;

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this smoke in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a local superuser on loopback.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  url.pathname = "/postgres";
  return url;
}
const urlFor = (user: string | null, password: string | null, database: string) => {
  const url = adminBaseUrl();
  if (user) url.username = user;
  if (password) url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
};

const names = { db: `${P}_db`, other: `${P}_other`, app: `${P}_app`, owner: `${P}_owner`, boot: `${P}_boot`, admin: `${P}_admin`, runtime: `${P}_rt` };
const pw = { old: randomBytes(24).toString("hex"), app: randomBytes(24).toString("hex"), owner: randomBytes(24).toString("hex"), runtime: randomBytes(24).toString("hex") };
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
let preexistingDatabases: string[] = [];
let tree: string | undefined;

function buildPreTree() {
  const dir = mkdtempSync(join(tmpdir(), "comm-p2dom-pre-"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    // Only migrations below 0173: other agents' later files are not part of this world.
    if (file.endsWith(".sql") && file < "0173") copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}
function buildUpgradeTree() {
  const dir = mkdtempSync(join(tmpdir(), "comm-p2dom-up-"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  // Every migration through the latest (14 Dec 2026): 0173 plus everything after it is applied as the owner.
  for (const file of readdirSync(join(ROOT, "migrations"))) if (file.endsWith(".sql")) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}

function migrate(cwd: string, appPassword: string, direct: string, upgrade: boolean) {
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: urlFor(names.app, appPassword, names.db), DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: join(ROOT, "db-bootstrap/base-schema.sql"), TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}
function psqlFile(file: string, vars: Record<string, string>, preamble = "") {
  const args = [urlFor(null, null, names.db), "-X", "-q", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`]), "-f", "-"];
  const result = spawnSync(PSQL, args, { input: preamble + readFileSync(join(ROOT, "deploy/vps/sql", file), "utf8"), encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}
function hardened() {
  const result = psqlFile("check-db-roles.sql", { app_role: names.app, owner_role: names.owner, admin_role: names.admin, ignore_dbs: preexistingDatabases.join(",") });
  assert.equal(result.status, 0, `check-db-roles.sql failed: ${result.stderr}`);
  const lines = result.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")) };
}
async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
async function rejectsWith(promise: Promise<unknown>, pattern: RegExp, label: string) {
  await assert.rejects(promise, (error: unknown) => pattern.test(error instanceof Error ? error.message : String(error)), label);
}

async function schemaChecks(db: Client) {
  const seeds = (await db.query(`select domain from "CommunicationDomainOwnership" where scope = 'PLATFORM' order by 1`)).rows.map(r => r.domain);
  assert.deepEqual(seeds, ["auth.unnatify.com", "bounce.auth.unnatify.com", "bounce.notify.unnatify.com", "notify.unnatify.com", "unnatify.com"]);
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ('${P}_ta', 'A', now()), ('${P}_tb', 'B', now())`);
  await db.query(`insert into "CommunicationDomainSettings" ("tenantId") values ('${P}_ta')`);
  const settings = (await db.query(`select enabled, "domainLimit" from "CommunicationDomainSettings" where "tenantId" = '${P}_ta'`)).rows[0];
  assert.deepEqual(settings, { enabled: false, domainLimit: 3 }, "default: off, limit 3 (I2)");
  await db.query(`insert into "CommunicationSesTenant" (id, "tenantId", "awsAccountId", region, "opaqueId", "sesTenantName") values
    ('s_a', '${P}_ta', '433464105528', 'ap-south-1', 'aaaaaaaaaaaa', 'unnatify-prod-tenant-aaaaaaaaaaaa'),
    ('s_b', '${P}_tb', '433464105528', 'ap-south-1', 'bbbbbbbbbbbb', 'unnatify-prod-tenant-bbbbbbbbbbbb')`);
  await rejectsWith(db.query(`insert into "CommunicationSesTenant" (id, "tenantId", "awsAccountId", region, "opaqueId", "sesTenantName") values ('s_x', '${P}_ta', '433464105528', 'ap-south-1', 'cccccccccccc', 'unnatify-platform')`), /check constraint/, "SES tenant name must be the opaque pattern");
  await rejectsWith(db.query(`insert into "CommunicationSesTenant" (id, "tenantId", "awsAccountId", region, "opaqueId", "sesTenantName") values ('s_y', '${P}_ta', '433464105528', 'us-east-1', 'dddddddddddd', 'unnatify-prod-tenant-dddddddddddd')`), /check constraint/, "region pinned");
  const domain = (id: string, tenant: string, ses: string, name: string, mailFrom = `bounce.${name}`) =>
    db.query(`insert into "CommunicationDomain" (id, "tenantId", "sesTenantId", "awsAccountId", region, domain, "displayDomain", "mailFromDomain", "createdBy") values ($1, $2, $3, '433464105528', 'ap-south-1', $4, $4, $5, 'u')`, [id, tenant, ses, name, mailFrom]);
  const own = (tenant: string | null, id: string | null, name: string, reason: string | null = null) =>
    db.query(`insert into "CommunicationDomainOwnership" ("awsAccountId", region, domain, scope, "tenantId", "domainId", "exceptionReason") values ('433464105528', 'ap-south-1', $1, $2, $3, $4, $5)`, [name, tenant ? "TENANT" : "PLATFORM", tenant, id, reason]);
  await domain("d_a1", `${P}_ta`, "s_a", "acme.com");
  await own(`${P}_ta`, "d_a1", "acme.com");
  await domain("d_b1", `${P}_tb`, "s_b", "mail.acme.com");
  await rejectsWith(own(`${P}_tb`, "d_b1", "mail.acme.com"), /DOMAIN_OVERLAP_ELSEWHERE/, "child of another workspace's domain");
  await rejectsWith(own(`${P}_tb`, "d_b1", "acme.com"), /DOMAIN_OWNED_ELSEWHERE|duplicate key/, "exact duplicate across workspaces");
  await domain("d_b2", `${P}_tb`, "s_b", "x.unnatify.com");
  await rejectsWith(own(`${P}_tb`, "d_b2", "x.unnatify.com", "even with a reason"), /DOMAIN_PLATFORM_RESERVED/, "under a platform row, even with an exception");
  await own(`${P}_tb`, "d_b1", "mail.acme.com", "Super Admin confirmed the split");
  await domain("d_a2", `${P}_ta`, "s_a", "news.acme.com");
  await own(`${P}_ta`, "d_a2", "news.acme.com");
  await rejectsWith(db.query(`update "CommunicationDomainOwnership" set "tenantId" = '${P}_tb' where domain = 'news.acme.com'`), /DOMAIN_OWNERSHIP_IMMUTABLE/, "ownership can't move");
  await rejectsWith(own(null, null, "acme.com"), /DOMAIN_OVERLAP_ELSEWHERE|duplicate key/, "a platform row can't take a client's name");
  await rejectsWith(db.query(`update "CommunicationDomain" set state = 'ACTIVE' where id = 'd_a1'`), /check constraint/, "no ACTIVE state in the slice");
  await rejectsWith(db.query(`update "CommunicationDomain" set state = 'VERIFIED' where id = 'd_a1'`), /CommunicationDomain_verified_has_time/, "VERIFIED needs verifiedAt and verifiedForSending");
  await rejectsWith(domain("d_bad", `${P}_ta`, "s_a", "other.com", "bounce.acme.com"), /mail_from_subdomain/, "MAIL FROM under the domain");
  await rejectsWith(domain("d_dup", `${P}_ta`, "s_a", "acme.com"), /CommunicationDomain_tenant_domain_live/, "one live row per domain");
  await rejectsWith(domain("d_cross", `${P}_tb`, "s_a", "cross.com"), /CommunicationDomain_ses_tenant_fk/, "a domain can't use another workspace's SES tenant");
  await db.query(`insert into "CommunicationProvisioningJob" (id, "tenantId", "domainId", kind, "idempotencyKey") values ('j1', '${P}_ta', 'd_a1', 'PROVISION', 'provision:d_a1')`);
  await rejectsWith(db.query(`insert into "CommunicationProvisioningJob" (id, "tenantId", "domainId", kind, "idempotencyKey") values ('j2', '${P}_ta', 'd_a1', 'CHECK', 'check:d_a1:1')`), /one_open_per_domain/, "one open job per domain");
  await rejectsWith(db.query(`insert into "CommunicationProvisioningJob" (id, "tenantId", "domainId", kind, "idempotencyKey", repairs) values ('j3', '${P}_ta', 'd_a2', 'REPAIR', 'repair:d_a2', array['DELETE_IDENTITY'])`), /check constraint/, "only safe repairs");
  await db.query(`insert into "CommunicationDomainCheck" (id, "tenantId", "domainId", kind, outcome) values ('c1', '${P}_ta', 'd_a1', 'CHECK', 'SUCCEEDED')`);
  await rejectsWith(db.query(`update "CommunicationDomainCheck" set outcome = 'FAILED'`), /COMM_APPEND_ONLY/, "history can't change");
  await rejectsWith(db.query(`delete from "CommunicationDomainCheck"`), /COMM_APPEND_ONLY/, "history can't be deleted directly");
  await rejectsWith(db.query(`truncate "CommunicationDomainCheck"`), /COMM_APPEND_ONLY/, "history can't be truncated");
  await rejectsWith(db.query(`delete from "Tenant" where id = '${P}_ta'`), /violates foreign key|restrict/i, "a workspace that still owns domains can't be deleted silently");
  // Cleanup of the schema-check rows (cascades remove the history through the FK, which the trigger allows).
  await db.query(`delete from "CommunicationDomainOwnership" where "tenantId" in ('${P}_ta', '${P}_tb')`);
  await db.query(`delete from "Tenant" where id in ('${P}_ta', '${P}_tb')`);
  assert.equal(Number((await db.query(`select count(*) from "CommunicationDomainCheck" where "tenantId" in ('${P}_ta', '${P}_tb')`)).rows[0].count), 0, "cascade from the workspace removes its history");
  const functions = (await db.query(`select proname, prosecdef, array_to_string(proconfig, ',') as config, has_function_privilege('public', oid, 'EXECUTE') as public_exec from pg_proc where proname like 'comm_domain_%' order by 1`)).rows;
  assert.equal(functions.length, 3);
  for (const fn of functions) {
    assert.equal(fn.prosecdef, false, `${fn.proname} is SECURITY INVOKER`);
    assert.match(fn.config ?? "", /search_path=/, `${fn.proname} has a fixed search_path`);
    assert.equal(fn.public_exec, false, `${fn.proname}: EXECUTE revoked from PUBLIC`);
  }
}

async function rlsChecks(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  for (const table of ["CommunicationDomainSettings", "CommunicationSesTenant", "CommunicationDomain", "CommunicationProvisioningJob", "CommunicationDomainCheck", "CommunicationDomainOwnership", "Tenant"]) {
    await admin.query(`grant select, insert, update, delete on public."${table}" to "${names.runtime}"`);
  }
  await admin.query(`insert into "Tenant" (id, name, "updatedAt") values ('${P}_r1', 'R1', now()), ('${P}_r2', 'R2', now())`);
  await admin.query(`insert into "CommunicationSesTenant" (id, "tenantId", "awsAccountId", region, "opaqueId", "sesTenantName") values
    ('rs1', '${P}_r1', '433464105528', 'ap-south-1', 'rrrrrrrrrrr1', 'unnatify-prod-tenant-rrrrrrrrrrr1'), ('rs2', '${P}_r2', '433464105528', 'ap-south-1', 'rrrrrrrrrrr2', 'unnatify-prod-tenant-rrrrrrrrrrr2')`);
  await admin.query(`insert into "CommunicationDomain" (id, "tenantId", "sesTenantId", "awsAccountId", region, domain, "displayDomain", "mailFromDomain", "createdBy") values
    ('rd1', '${P}_r1', 'rs1', '433464105528', 'ap-south-1', 'r1.com', 'r1.com', 'bounce.r1.com', 'u'), ('rd2', '${P}_r2', 'rs2', '433464105528', 'ap-south-1', 'r2.com', 'r2.com', 'bounce.r2.com', 'u')`);
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', '${P}_r1', true)`);
    const seen = (await rt.query(`select id from "CommunicationDomain"`)).rows.map(r => r.id);
    assert.deepEqual(seen, ["rd1"], "a workspace sees only its own domains");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationSesTenant"`)).rows[0].n, 1);
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationDomainOwnership"`)).rows[0].n, 0, "the ownership registry is invisible to the restricted login");
    assert.equal((await rt.query(`update "CommunicationDomain" set "displayDomain" = 'x' where id = 'rd2'`)).rowCount, 0, "another workspace's row can't be updated");
    await rt.query("savepoint s");
    await rejectsWith(rt.query(`insert into "CommunicationDomainSettings" ("tenantId", enabled) values ('${P}_r2', true)`), /row-level security/, "can't write another workspace's switch");
    await rt.query("rollback to savepoint s");
    await rejectsWith(rt.query(`insert into "CommunicationDomainOwnership" ("awsAccountId", region, domain, scope, "tenantId", "domainId") values ('433464105528', 'ap-south-1', 'r1.com', 'TENANT', '${P}_r1', 'rd1')`), /row-level security/, "the restricted login can't write the registry");
    await rt.query("rollback");
    await rt.query("begin");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationDomain"`)).rows[0].n, 0, "no workspace context: nothing");
    await rt.query("rollback");
  });
  await admin.query(`delete from "Tenant" where id in ('${P}_r1', '${P}_r2')`);
}

async function serviceChecks(db: Client) {
  const tA = `${P}_sa`, tB = `${P}_sb`;
  const role = randomUUID(), uA = randomUUID(), uB = randomUUID(), uP = randomUUID();
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Service A', now()), ($2, 'Service B', now())`, [tA, tB]);
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Admin', '{"modules":{"admin":"full"}}', now())`, [role]);
  for (const [id, tenant] of [[uA, tA], [uB, tB], [uP, null]] as const) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [id, tenant, `${id}@test.invalid`, role]);
  }
  await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), uP]);
  const senderBefore = (await db.query(`select count(*)::int as n, count(*) filter (where "isVerified")::int as v from "SenderIdentity"`)).rows[0];

  const domains = await import("../src/lib/server/comm-domains");
  const provisioning = await import("../src/lib/server/comm-domain-provisioning");
  const { startSesStandin } = await import("../tests/communications-service/ses-standin");
  const { createSesv2ProvisioningApi } = await import("../apps/communications/src/provisioning/ses-client");
  const { createProvisioningAdapter } = await import("../apps/communications/src/provisioning/adapter");
  const { runProvisioningJob } = await import("../apps/communications/src/provisioning/workload");
  const A = { id: uA, tenantId: tA, isTenantAdmin: true };
  const B = { id: uB, tenantId: tB, isTenantAdmin: true };
  const admin = { id: uP, tenantId: null, isPlatformAdmin: true };

  await rejectsWith(domains.addDomainForTenant(A, { domain: "service-a.com" }), /FEATURE_DISABLED/, "off until the Super Admin turns it on");
  assert.deepEqual(await domains.setDomainSettingsForPlatform(admin, { tenantId: tA, enabled: true }), { tenantId: tA, enabled: true, domainLimit: 3 });
  await domains.setDomainSettingsForPlatform(admin, { tenantId: tB, enabled: true, domainLimit: 2 });
  const platformAudit = (await db.query(`select count(*)::int as n from "PlatformAuditLog" where action = 'COMMUNICATION_EMAIL_DOMAINS_CHANGED' and "targetTenantId" in ($1, $2)`, [tA, tB])).rows[0].n;
  assert.equal(platformAudit, 2, "each switch change is in PlatformAuditLog");
  assert.equal((await db.query(`select count(*)::int as n from "AuditLog" where action = 'COMMUNICATION_EMAIL_DOMAINS_CHANGED' and "tenantId" = $1`, [tA])).rows[0].n, 1, "and in the workspace's own audit log");

  const added = await domains.addDomainForTenant(A, { domain: "Service-A.com" });
  assert.equal(added.state, "REQUESTED");
  await rejectsWith(domains.addDomainForTenant(B, { domain: "mail.service-a.com" }), /DOMAIN_OVERLAP_ELSEWHERE/, "child of A's domain refused for B");
  await rejectsWith(domains.addDomainForTenant(B, { domain: "service-a.com" }), /DOMAIN_OWNED_ELSEWHERE/, "A's domain refused for B");
  await rejectsWith(domains.addDomainForTenant(A, { domain: "service-a.com" }), /DOMAIN_ALREADY_ADDED/, "repeat add");
  await rejectsWith(domains.addDomainForTenant(A, { domain: "notify.unnatify.com" }), /DOMAIN_PLATFORM_RESERVED/, "platform domain");
  await domains.addDomainForTenant(A, { domain: "mail.service-a.com", mailFromPrefix: "mailer" });
  await domains.addDomainForTenant(A, { domain: "service-a2.com" });
  await rejectsWith(domains.addDomainForTenant(A, { domain: "service-a3.com" }), /QUOTA_EXCEEDED/, "limit 3 (I2)");
  // Parallel adds of the same new name by both workspaces: exactly one wins.
  await domains.setDomainSettingsForPlatform(admin, { tenantId: tA, enabled: true, domainLimit: 5 });
  const race = await Promise.allSettled([domains.addDomainForTenant(B, { domain: "contested.com" }), domains.addDomainForTenant(A, { domain: "contested.com" })]);
  assert.equal(race.filter(r => r.status === "fulfilled").length, 1, "one owner for a contested name");
  const loser = race.find(r => r.status === "rejected") as PromiseRejectedResult;
  assert.match(String(loser.reason?.message ?? loser.reason), /DOMAIN_OWNED_ELSEWHERE/, "the loser gets the stable code");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationDomainOwnership" where domain = 'contested.com'`)).rows[0].n, 1);
  // Parallel adds by one workspace at its limit (B: 2): never more than the limit.
  await Promise.allSettled([domains.addDomainForTenant(B, { domain: "b-one.com" }), domains.addDomainForTenant(B, { domain: "b-two.com" }), domains.addDomainForTenant(B, { domain: "b-three.com" })]);
  assert.ok((await db.query(`select count(*)::int as n from "CommunicationDomain" where "tenantId" = $1 and state <> 'REMOVED'`, [tB])).rows[0].n <= 2, "parallel adds never pass the limit");
  const addAudits = (await db.query(`select count(*)::int as n from "AuditLog" where action = 'COMMUNICATION_DOMAIN_ADDED' and "tenantId" = $1`, [tA])).rows[0].n;
  assert.equal(addAudits, 3 + (race[1].status === "fulfilled" ? 1 : 0), "every add is audited");

  // Workspace B's admin can't read A's domain by id.
  await domains.setDomainSettingsForPlatform(admin, { tenantId: tB, enabled: true, domainLimit: 3 });
  await rejectsWith(domains.getDomainForTenant(B, added.id), /DOMAIN_NOT_FOUND/, "foreign id is not found");
  await rejectsWith(domains.recheckDomainForTenant(B, added.id), /DOMAIN_NOT_FOUND/, "foreign id can't be re-checked");
  await rejectsWith(domains.requestDomainRemovalForTenant(B, added.id), /DOMAIN_NOT_FOUND/, "foreign id can't be removed");

  // Claim under concurrency: two claimers, each job claimed once.
  const [c1, c2] = await Promise.all([provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 10 }), provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 10 })]);
  const claimed = [...c1.jobs, ...c2.jobs].map(job => job.jobId);
  assert.equal(new Set(claimed).size, claimed.length, "no job is claimed twice");
  const pending = (await db.query(`select count(*)::int as n from "CommunicationProvisioningJob" where state = 'PENDING' and "tenantId" in ($1, $2)`, [tA, tB])).rows[0].n;
  assert.equal(pending, 0, "every due job was claimed by one of the two");
  for (const job of [...c1.jobs, ...c2.jobs]) assert.ok(!JSON.stringify(job).includes(tA) && !JSON.stringify(job).includes(tB), "claims never carry a CRM tenant id");

  const standin = await startSesStandin("433464105528");
  try {
    const api = createSesv2ProvisioningApi({ region: "ap-south-1", endpoint: standin.endpoint, commEnv: "test" }, async () => ({ accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }));
    const adapter = createProvisioningAdapter({ api, expectedAccountId: "433464105528", sleep: async () => undefined });
    const jobA = [...c1.jobs, ...c2.jobs].find(job => job.target.domain === "service-a.com")!;
    const report = await runProvisioningJob(jobA, adapter);
    // A stale claim (wrong generation) is refused; the real one applies once; a repeat is a NOOP.
    const stale = await provisioning.handleProvisioningOperation("report", { ...report, claimGeneration: report.claimGeneration + 1 });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.body, { error: "CLAIM_SUPERSEDED" });
    const applied = await provisioning.handleProvisioningOperation("report", report);
    assert.equal(applied.status, 200);
    assert.equal((applied.body as { domainState: string }).domainState, "AWAITING_DNS");
    const repeat = await provisioning.handleProvisioningOperation("report", report);
    assert.equal((repeat.body as { result: string }).result, "NOOP");
    assert.equal((await provisioning.handleProvisioningOperation("report", { ...report, tenantId: tB })).status, 400, "strict body: no tenant override");

    const detail = await domains.getDomainForTenant(A, added.id);
    assert.equal(detail.records.length, 5, "3 DKIM CNAMEs + MX + SPF on the bounce subdomain");
    assert.ok(detail.records.every(record => record.name.endsWith(".service-a.com") && record.name !== "service-a.com"));
    const sesRow = (await db.query(`select state, "sesTenantArn" from "CommunicationSesTenant" where "tenantId" = $1`, [tA])).rows[0];
    assert.equal(sesRow.state, "ACTIVE");
    assert.match(sesRow.sesTenantArn, /^arn:aws:ses:ap-south-1:433464105528:tenant\/unnatify-prod-tenant-[a-z0-9]{12}\//);

    // The next CHECK is scheduled durably in SQL; make it due, poll, then verify.
    const nextJob = (await db.query(`select kind, "nextRunAt" from "CommunicationProvisioningJob" where "domainId" = $1 and state = 'PENDING'`, [added.id])).rows[0];
    assert.equal(nextJob.kind, "CHECK");
    const runDue = async (expect: string) => {
      await db.query(`update "CommunicationProvisioningJob" set "nextRunAt" = now() - interval '1 second' where "domainId" = $1 and state = 'PENDING'`, [added.id]);
      const claim = await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 10 });
      const job = claim.jobs.find(j => j.target.domain === "service-a.com");
      assert.ok(job, "the due check was claimed");
      const result = await provisioning.reportProvisioningResult(await runProvisioningJob(job, adapter));
      assert.equal(result.domainState, expect);
      return job;
    };
    await runDue("AWAITING_DNS");
    standin.verify("service-a.com");
    await runDue("VERIFIED");
    // Drift: the association disappears and MAIL FROM is changed outside the app -> DRIFTED, then a safe REPAIR is queued.
    standin.state.associations.forEach(set => set.clear());
    standin.state.identities.get("service-a.com")!.mailFrom!.MailFromDomain = "elsewhere.service-a.com";
    await runDue("DRIFTED");
    const repairJob = (await db.query(`select kind, repairs from "CommunicationProvisioningJob" where "domainId" = $1 and state = 'PENDING'`, [added.id])).rows[0];
    assert.deepEqual({ kind: repairJob.kind, repairs: [...repairJob.repairs].sort() }, { kind: "REPAIR", repairs: ["REASSOCIATE", "REPUT_MAIL_FROM"] });
    // Re-putting MAIL FROM makes SES check it again: the repair reports DRIFTED, then a CHECK (not
    // another repair) follows and finds it verified once SES confirms.
    const repaired = await runDue("DRIFTED");
    assert.equal(repaired.kind, "REPAIR");
    assert.equal((await db.query(`select kind from "CommunicationProvisioningJob" where "domainId" = $1 and state = 'PENDING'`, [added.id])).rows[0].kind, "CHECK", "no repair loop");
    standin.verify("service-a.com");
    await runDue("VERIFIED");
    assert.equal(standin.state.identities.size >= 1 && standin.state.tenants.size, 1, "one SES tenant for the workspace");
    assert.ok(!standin.state.requests.some(r => r.method === "DELETE"), "never a delete");
    const history = (await db.query(`select kind, outcome, "toState" from "CommunicationDomainCheck" where "domainId" = $1 order by "recordedAt"`, [added.id])).rows.map(r => `${r.kind}:${r.outcome}:${r.toState}`);
    assert.deepEqual(history, ["PROVISION:REQUESTED:REQUESTED", "PROVISION:SUCCEEDED:AWAITING_DNS", "CHECK:SUCCEEDED:AWAITING_DNS", "CHECK:SUCCEEDED:VERIFIED", "CHECK:SUCCEEDED:DRIFTED", "REPAIR:SUCCEEDED:DRIFTED", "CHECK:SUCCEEDED:VERIFIED"]);

    // "Retry setup" (15 Dec 2026): the first production setup failed SES_ACCESS_DENIED on GetTenant
    // (SES authorises it against "*" for a tenant that doesn't exist yet). A FAILED domain must be
    // retryable once the permission is fixed, bounded and audited.
    const deniedApi = { ...api, getTenant: async () => { throw Object.assign(new Error("not authorized"), { name: "AccessDeniedException", $metadata: { httpStatusCode: 403 } }); } };
    const deniedAdapter = createProvisioningAdapter({ api: deniedApi, expectedAccountId: "433464105528", sleep: async () => undefined });
    const mailJob = [...c1.jobs, ...c2.jobs].find(job => job.target.domain === "mail.service-a.com")!;
    const mailId = (await db.query(`select id from "CommunicationDomain" where "tenantId" = $1 and domain = 'mail.service-a.com'`, [tA])).rows[0].id as string;
    const failed = await provisioning.reportProvisioningResult(await runProvisioningJob(mailJob, deniedAdapter));
    assert.equal(failed.domainState, "FAILED", "an AccessDenied setup ends FAILED");
    assert.equal((await db.query(`select "lastErrorCode" from "CommunicationDomain" where id = $1`, [mailId])).rows[0].lastErrorCode, "SES_ACCESS_DENIED");
    await rejectsWith(domains.recheckDomainForTenant(A, mailId), /DOMAIN_NOT_CHECKABLE/, "a FAILED domain can't be checked");
    await rejectsWith(domains.retryDomainSetupForTenant(B, mailId), /DOMAIN_NOT_FOUND/, "another workspace can't retry it");
    await rejectsWith(domains.retryDomainSetupForTenant(A, added.id), /DOMAIN_NOT_RETRYABLE/, "only FAILED domains are retried");
    await rejectsWith(domains.retryDomainSetupForTenant({ ...A, isTenantAdmin: false }, mailId), /FORBIDDEN/, "only admins retry");
    const retried = await domains.retryDomainSetupForTenant(A, mailId);
    assert.equal(retried.state, "REQUESTED", "retry moves the domain back to REQUESTED");
    const retryJobs = (await db.query(`select kind, state from "CommunicationProvisioningJob" where "domainId" = $1 and state in ('PENDING', 'CLAIMED')`, [mailId])).rows;
    assert.deepEqual(retryJobs, [{ kind: "PROVISION", state: "PENDING" }], "one fresh PROVISION job");
    await rejectsWith(domains.retryDomainSetupForTenant(A, mailId), /DOMAIN_NOT_RETRYABLE|SETUP_IN_PROGRESS/, "no second retry while setup is queued");
    assert.equal((await db.query(`select count(*)::int as n from "AuditLog" where action = 'COMMUNICATION_DOMAIN_SETUP_RETRIED' and "tenantId" = $1 and "entityId" = $2`, [tA, mailId])).rows[0].n, 1, "the retry is audited");
    const retryHistory = (await db.query(`select outcome, "fromState", "toState", observed->>'previousErrorCode' as prev from "CommunicationDomainCheck" where "domainId" = $1 and observed ? 'retry'`, [mailId])).rows;
    assert.deepEqual(retryHistory, [{ outcome: "REQUESTED", fromState: "FAILED", toState: "REQUESTED", prev: "SES_ACCESS_DENIED" }], "recorded in the history");
    // A retry that fails again can't be repeated within 5 minutes; after that it can.
    const again = await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 10 });
    const againJob = again.jobs.find(job => job.target.domain === "mail.service-a.com")!;
    assert.ok(againJob, "the retried setup is claimed");
    assert.equal((await provisioning.reportProvisioningResult(await runProvisioningJob(againJob, deniedAdapter))).domainState, "FAILED");
    await rejectsWith(domains.retryDomainSetupForTenant(A, mailId), /RETRY_TOO_SOON/, "at most once per 5 minutes");
    await domains.retryDomainSetupForTenant(A, mailId, { now: new Date(Date.now() + 6 * 60_000) });
    // With the permission fixed the same domain provisions normally and reuses nothing it shouldn't.
    await db.query(`update "CommunicationProvisioningJob" set "nextRunAt" = now() - interval '1 second' where "domainId" = $1 and state = 'PENDING'`, [mailId]);
    const fixedClaim = await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 10 });
    const fixedJob = fixedClaim.jobs.find(job => job.target.domain === "mail.service-a.com")!;
    assert.ok(fixedJob, "the second retry is claimed");
    assert.equal((await provisioning.reportProvisioningResult(await runProvisioningJob(fixedJob, adapter))).domainState, "AWAITING_DNS", "after the fix setup completes");
    assert.equal((await domains.getDomainForTenant(A, mailId)).records.length, 5);
  } finally {
    await standin.close();
  }

  // Check now with a fake resolver: advisory stored, audited, limited.
  const fakeResolver = { resolveCname: async () => { throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); }, resolveMx: async () => [], resolveTxt: async () => [], resolve4: async () => [] };
  const checked = await domains.recheckDomainForTenant(A, added.id, { resolver: fakeResolver });
  assert.ok(checked.advisory && checked.advisory.records.length === 5);
  await rejectsWith(domains.recheckDomainForTenant(A, added.id, { resolver: fakeResolver }), /CHECK_TOO_SOON/, "once a minute per domain");
  assert.equal((await db.query(`select count(*)::int as n from "AuditLog" where action = 'COMMUNICATION_DOMAIN_RECHECKED' and "tenantId" = $1`, [tA])).rows[0].n, 1);

  await dkimRestartChecks(db, { A, tA, provisioning, domains, startSesStandin, createSesv2ProvisioningApi, createProvisioningAdapter, runProvisioningJob });

  // A verified domain changes no legacy sender.
  const senderAfter = (await db.query(`select count(*)::int as n, count(*) filter (where "isVerified")::int as v from "SenderIdentity"`)).rows[0];
  assert.deepEqual(senderAfter, senderBefore, "no SenderIdentity row created or marked verified");

  // Removal request: audited, checks stop, ownership kept until the manual AWS removal.
  const removed = await domains.requestDomainRemovalForTenant(A, added.id, { reason: "moving provider" });
  assert.equal(removed.state, "REMOVAL_REQUESTED");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationProvisioningJob" where "domainId" = $1 and state in ('PENDING', 'CLAIMED')`, [added.id])).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationDomainOwnership" where "domainId" = $1`, [added.id])).rows[0].n, 1, "ownership kept");

  // Feature turned off: the next claim cancels the workspace's jobs and makes no AWS call.
  await domains.setDomainSettingsForPlatform(admin, { tenantId: tA, enabled: false });
  // Every open job of A becomes due (the DKIM restart block leaves a PENDING 24 h drift check on service-a2.com).
  await db.query(`update "CommunicationProvisioningJob" set "nextRunAt" = now() - interval '1 second', state = 'PENDING', "leaseExpiresAt" = null where "tenantId" = $1 and state in ('CLAIMED', 'PENDING')`, [tA]);
  const afterOff = await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 10 });
  assert.ok(afterOff.jobs.every(job => !job.target.domain.includes("service-a")), "no job for a workspace with the feature off");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationProvisioningJob" where "tenantId" = $1 and state in ('PENDING', 'CLAIMED')`, [tA])).rows[0].n, 0);
  await rejectsWith(domains.listDomainsForTenant(A), /FEATURE_DISABLED/, "Tenant Admin routes refuse when off");

  const platformList = await domains.listDomainsForPlatform();
  assert.ok(platformList.domains.some(row => row.tenantId === tA) && platformList.domains.some(row => row.tenantId === tB));
  assert.ok(!JSON.stringify(platformList).match(/AKIA|aws_secret|password/i), "no credentials in the Super Admin list");

}

type Modules = {
  A: { id: string; tenantId: string; isTenantAdmin: boolean };
  tA: string;
  provisioning: typeof import("../src/lib/server/comm-domain-provisioning");
  domains: typeof import("../src/lib/server/comm-domains");
  startSesStandin: typeof import("../tests/communications-service/ses-standin").startSesStandin;
  createSesv2ProvisioningApi: typeof import("../apps/communications/src/provisioning/ses-client").createSesv2ProvisioningApi;
  createProvisioningAdapter: typeof import("../apps/communications/src/provisioning/adapter").createProvisioningAdapter;
  runProvisioningJob: typeof import("../apps/communications/src/provisioning/workload").runProvisioningJob;
};

/** DKIM verification restart end to end on the generated database (owner approval 14 Dec 2026, G-W6). */
async function dkimRestartChecks(db: Client, m: Modules) {
  const DOMAIN = "service-a2.com";
  const domainId = (await db.query(`select id from "CommunicationDomain" where "tenantId" = $1 and domain = $2`, [m.tA, DOMAIN])).rows[0].id as string;
  let dnsReady = false;
  const resolver = {
    resolveCname: async (name: string) => {
      if (!dnsReady) throw Object.assign(new Error("nx"), { code: "ENOTFOUND" });
      return [`${name.split(".")[0]}.dkim.amazonses.com`];
    },
  };
  const standin = await m.startSesStandin("433464105528");
  try {
    const api = m.createSesv2ProvisioningApi({ region: "ap-south-1", endpoint: standin.endpoint, commEnv: "test" }, async () => ({ accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }));
    const adapter = m.createProvisioningAdapter({ api, expectedAccountId: "433464105528", sleep: async () => undefined, dkimResolver: resolver });
    const runDue = async (expectState: string, check?: (job: Awaited<ReturnType<typeof m.provisioning.claimProvisioningJobs>>["jobs"][number]) => void) => {
      // Make this domain's open job due (a PENDING one, or a CLAIMED one whose lease is then over).
      await db.query(`update "CommunicationProvisioningJob" set "nextRunAt" = now() - interval '1 second', "leaseExpiresAt" = case when state = 'CLAIMED' then now() - interval '1 second' else "leaseExpiresAt" end
                       where "domainId" = $1 and state in ('PENDING', 'CLAIMED')`, [domainId]);
      const claim = await m.provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 10 });
      const job = claim.jobs.find(j => j.target.domain === DOMAIN);
      assert.ok(job, `the due job for ${DOMAIN} was claimed`);
      check?.(job);
      const result = await m.provisioning.reportProvisioningResult(await m.runProvisioningJob(job, adapter));
      assert.equal(result.domainState, expectState);
      return job;
    };
    const domainRow = async () => (await db.query(`select state, "dkimStatus", "verificationStartedAt", "checkCount", "nextCheckAt" from "CommunicationDomain" where id = $1`, [domainId])).rows[0];
    const putRequests = () => standin.state.requests.filter(r => r.path.endsWith("/dkim"));

    await runDue("AWAITING_DNS", job => assert.equal(job.kind, "PROVISION"));
    // SES gives up (72 h) -> the next CHECK times the domain out and schedules a read-only check in 6 h.
    standin.failDkim(DOMAIN);
    await runDue("VERIFICATION_TIMED_OUT", job => assert.equal(job.dkimRestart, undefined, "no restart field before the timeout"));
    const probe = (await db.query(`select kind, "nextRunAt", "idempotencyKey" from "CommunicationProvisioningJob" where "domainId" = $1 and state = 'PENDING'`, [domainId])).rows[0];
    assert.equal(probe.kind, "CHECK");
    const probeDelay = new Date(probe.nextRunAt).getTime() - Date.now();
    assert.ok(probeDelay > 5.9 * 3_600_000 && probeDelay <= 6 * 3_600_000 + 5_000, "scheduled check every 6 h after the timeout");

    // 1. Scheduled check, records not in DNS yet: carries IF_DKIM_RECORDS_FOUND, restarts nothing.
    await runDue("VERIFICATION_TIMED_OUT", job => assert.equal(job.dkimRestart, "IF_DKIM_RECORDS_FOUND"));
    assert.equal(putRequests().length, 0, "no restart without the DKIM records");

    // 2. The Tenant Admin chooses "Check again": a restart job, the pending check cancelled, history + audit.
    const fakeResolver = { resolveCname: async () => { throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); }, resolveMx: async () => [], resolveTxt: async () => [], resolve4: async () => [] };
    const first = await m.domains.recheckDomainForTenant(m.A, domainId, { resolver: fakeResolver });
    assert.equal(first.state, "VERIFICATION_TIMED_OUT");
    assert.equal(first.dkimRestart?.requested, true);
    assert.equal(first.sesCheckScheduled, true);
    const jobs = (await db.query(`select state, kind, "idempotencyKey", "lastErrorCode" from "CommunicationProvisioningJob" where "domainId" = $1 and "createdAt" > now() - interval '1 hour' order by "createdAt"`, [domainId])).rows;
    assert.ok(jobs.some(j => j.state === "CANCELLED" && j.lastErrorCode === "SUPERSEDED_BY_DKIM_RESTART"), "the pending scheduled check gave way");
    const restartJob = jobs.find(j => j.state === "PENDING");
    assert.ok(restartJob && restartJob.kind === "CHECK" && restartJob.idempotencyKey.startsWith("dkim-restart:"), "one restart job");
    assert.equal((await db.query(`select count(*)::int as n from "AuditLog" where action = 'COMMUNICATION_DOMAIN_DKIM_RESTART_REQUESTED' and "tenantId" = $1 and "entityId" = $2`, [m.tA, domainId])).rows[0].n, 1, "the request is audited");

    // 3. A second "Check again" (past the 1-minute Check now limit) inside 6 h queues nothing.
    const second = await m.domains.recheckDomainForTenant(m.A, domainId, { resolver: fakeResolver, now: new Date(Date.now() + 2 * 60_000) });
    assert.equal(second.dkimRestart?.requested, false);
    assert.equal(second.dkimRestart?.code, "DKIM_RESTART_TOO_SOON");
    assert.ok(second.dkimRestart?.nextAllowedAt, "the wizard can say when");
    assert.equal((await db.query(`select count(*)::int as n from "CommunicationProvisioningJob" where "domainId" = $1 and state in ('PENDING', 'CLAIMED')`, [domainId])).rows[0].n, 1, "still one open job");

    // 4. The provisioner restarts DKIM verification once; the domain waits for DNS again with a fresh window.
    const before = await domainRow();
    await runDue("AWAITING_DNS", job => assert.equal(job.dkimRestart, "REQUESTED"));
    assert.equal(standin.state.dkimRestarts, 1);
    assert.deepEqual(putRequests().map(r => [r.method, r.path, r.body]), [["PUT", `/v2/email/identities/${DOMAIN}/dkim`, { SigningEnabled: true }]]);
    const restartedRow = await domainRow();
    assert.equal(restartedRow.dkimStatus, "PENDING");
    assert.equal(restartedRow.checkCount, 0);
    assert.ok(new Date(restartedRow.verificationStartedAt).getTime() > new Date(before.verificationStartedAt).getTime(), "a fresh verification window");
    const nextDelay = new Date(restartedRow.nextCheckAt).getTime() - Date.now();
    assert.ok(nextDelay > 60_000 && nextDelay <= 2 * 60_000 + 5_000, "the 2-minute check of the new window");
    const audit = (await db.query(`select "actorType", "actorLabel", "targetTenantId", "targetId", before, after, metadata from "PlatformAuditLog" where action = 'COMMUNICATION_DOMAIN_DKIM_RESTARTED'`)).rows;
    assert.equal(audit.length, 1, "one SYSTEM audit row for the restart");
    assert.deepEqual([audit[0].actorType, audit[0].actorLabel, audit[0].targetTenantId, audit[0].targetId], ["SYSTEM", "communications-provisioner", m.tA, domainId]);
    assert.deepEqual([audit[0].before.state, audit[0].after.state, audit[0].metadata.trigger], ["VERIFICATION_TIMED_OUT", "AWAITING_DNS", "TENANT"]);

    // 5. Timed out again at once: a scheduled check inside the 6 h carries no restart.
    standin.failDkim(DOMAIN);
    await runDue("VERIFICATION_TIMED_OUT");
    dnsReady = true;
    await runDue("VERIFICATION_TIMED_OUT", job => assert.equal(job.dkimRestart, undefined, "bounded: no second restart within 6 h"));
    assert.equal(standin.state.dkimRestarts, 1);

    // 6. SES confirms (records found) -> VERIFIED straight from the timed-out state.
    standin.verify(DOMAIN);
    await runDue("VERIFIED");
    assert.ok(!standin.state.requests.some(r => r.method === "DELETE" || /delete/i.test(r.path)), "never a delete");

    const history = (await db.query(`select kind, outcome, "toState", observed->'dkimRestart' as r from "CommunicationDomainCheck" where "domainId" = $1 order by "recordedAt"`, [domainId])).rows
      .map(row => `${row.kind}:${row.outcome}:${row.toState}${row.r ? `:${row.r.trigger}/${row.r.outcome}${row.r.code ? `/${row.r.code}` : ""}` : ""}`);
    assert.deepEqual(history, [
      "PROVISION:REQUESTED:REQUESTED",
      "PROVISION:SUCCEEDED:AWAITING_DNS",
      "CHECK:SUCCEEDED:VERIFICATION_TIMED_OUT",
      "CHECK:SUCCEEDED:VERIFICATION_TIMED_OUT:SCHEDULED/SKIPPED/DKIM_RECORDS_NOT_FOUND",
      "MANUAL_RECHECK:REQUESTED:VERIFICATION_TIMED_OUT:TENANT/REQUESTED",
      "MANUAL_RECHECK:REQUESTED:VERIFICATION_TIMED_OUT:TENANT/NOT_REQUESTED/DKIM_RESTART_TOO_SOON",
      "CHECK:SUCCEEDED:AWAITING_DNS:TENANT/RESTARTED",
      "CHECK:SUCCEEDED:VERIFICATION_TIMED_OUT",
      "CHECK:SUCCEEDED:VERIFICATION_TIMED_OUT",
      "CHECK:SUCCEEDED:VERIFIED",
    ]);
    const detail = await m.domains.getDomainForTenant(m.A, domainId);
    assert.equal(detail.state, "VERIFIED");
    console.log("DKIM restart checks passed");
  } finally {
    await standin.close();
  }
}

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map(row => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${names.other}"`);
    createdDatabases.push(names.other);
    await admin.query(`create database "${names.db}" owner "${names.app}"`);
    createdDatabases.push(names.db);

    tree = buildPreTree();
    const boot = migrate(tree, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-2000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    assert.equal(hardened().last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");

    rmSync(tree, { recursive: true, force: true });
    tree = buildUpgradeTree();
    const upgrade = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0173 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const upgradeFiles = readdirSync(join(ROOT, "migrations")).filter(file => file.endsWith(".sql") && file >= MIGRATION).sort();
    for (const file of upgradeFiles) assert.match(upgrade.stdout, new RegExp(`^Applied ${file}$`, "m"), `${file} applied by the owner`);
    console.log(`upgrade tree: ${upgradeFiles[0]} .. ${upgradeFiles.at(-1)} (${upgradeFiles.length} migrations) applied by the non-superuser owner`);
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0173..latest keep the database HARDENED");
    const again = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    for (const file of upgradeFiles) assert.match(again.stdout, new RegExp(`^Skipped ${file}$`, "m"), `${file} skipped on the rerun`);

    await withClient(urlFor(null, null, names.db), async db => {
      const owner = (await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = 'CommunicationDomain'`)).rows[0].o;
      assert.equal(owner, names.owner, "the owner's migration owns the new tables");
      await schemaChecks(db);
      await rlsChecks(db);
    });
    console.log("schema + RLS checks passed");

    // The CRM service on the generated database, through its owner pool (the hardened app login, as on the VPS).
    process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
    process.env.ENFORCE_TENANT_RLS = "false";
    delete process.env.TENANT_DATABASE_URL;
    const { getPool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db));
    } finally {
      await getPool().end().catch(() => undefined);
    }
    console.log(`PASS: 0173 applied by the non-superuser owner after hardening (still HARDENED, rerun skipped); registry constraints and ownership trigger; append-only history; restricted-login RLS isolation; service: switch audited, add audited, limit 3, ownership across workspaces, parallel adds, concurrent claims (no double claim), full provision/poll/verify/drift/repair loop with the SES stand-in, fence refusals and NOOP repeats, Check now limits, DKIM verification restart (timeout, scheduled check without DNS, Check again, 6 h bound, one PutEmailIdentityDkimAttributes, audit, fresh window, VERIFIED), removal request, feature-off cancellation, Retry setup after a FAILED (AccessDenied) setup (bounded, audited, then completes), no SenderIdentity change. No secret printed.`);
  } finally {
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) {
      // Grants on other (already dropped) databases are gone; drop owned objects in the cluster db.
      await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    }
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`]).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end();
    if (tree) rmSync(tree, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
