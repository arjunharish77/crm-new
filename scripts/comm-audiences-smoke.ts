// Communications P3 WP-3D: migration 0189 and the audience service/jobs on a generated PostgreSQL 16 database
// (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster; never production, never
// DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55651/postgres PSQL_PATH=... npx tsx scripts/comm-audiences-smoke.ts
//
// 1. The chain below 0189 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH + db-migrate-local.js,
//    DATABASE_URL/DIRECT_DATABASE_URL explicit and asserted), hardened with deploy/vps/sql/harden-db-roles.sql,
//    then 0189 is applied by db-migrate-local.js --upgrade as the NON-superuser migration owner. The database
//    stays HARDENED (check-db-roles.sql, incl. the new append-only tables); a rerun skips 0189; the body re-runs.
// 2. The audience service and jobs, once with ENFORCE_TENANT_RLS=false (owner pool) and once with
//    ENFORCE_TENANT_RLS=true (restricted NOBYPASSRLS runtime pool, current_user asserted), each on two fresh
//    workspaces: 10,000 synthetic leads expanded in bounded 500-record chunks with per-address dedupe and every
//    reason checked against an independent JS computation; snapshot vs dynamic (Q9); the approved-cap hold;
//    field-permission refusals (freeze, preview, run); the preview API (masked); two-workspace isolation.
// 3. Database rules as the restricted runtime login: append-only guards, the READY snapshot freeze, row
//    security across workspaces, the app login's privileges.
// Everything generated is dropped at the end and the leftover count is printed. Nothing sends.
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0189_communication_campaign_audiences.sql";
// The shared modules this smoke calls read tables from 0190/0191 (comm-gates.ts reads WP-3K's 0191 table).
// Final gate 2026-12-15: the default "all" tree carries every later migration (the shared modules now also read
// 0200's "abTest" and later columns); P3D_LATER_UPTO still narrows it for a focused run.
const LATER_UPTO = process.env.P3D_LATER_UPTO || "9999";
const hex = randomBytes(4).toString("hex");
const P = `p3d_${hex}`;
const LEADS = 10_000;
const CHUNK = 500;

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

function buildTree(upgrade: boolean | "all") {
  const dir = mkdtempSync(join(tmpdir(), `comm-p3d-${upgrade === "all" ? "all" : upgrade ? "up" : "pre"}-`));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    // 0189 is proved on its own first; later files (other agents' 0190+) are applied afterwards, because the
    // current shared modules (comm-gates.ts reads WP-3K's 0191 table) need them.
    // Only below LATER_UPTO: files after it are other agents' work in progress.
    // Owner decision 14 Dec 2026: the do-not-contact flags migration (0197) is read by the eligibility loader, so
    // the "all" tree carries it too.
    if (file.endsWith(".sql") && (upgrade === "all" ? file < LATER_UPTO || file === "0197_lead_do_not_contact_flags.sql" : upgrade ? file <= MIGRATION : file < MIGRATION)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}

/** The migration target is asserted before every run: loopback, the admin URL's port, the generated database. */
function assertTarget(url: string) {
  const parsed = new URL(url);
  const admin = adminBaseUrl();
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname), "migration target must be loopback");
  assert.equal(parsed.port, admin.port, "migration target must be the disposable cluster's port");
  assert.equal(parsed.pathname, `/${names.db}`, "migration target must be the generated database");
}

function migrate(cwd: string, appPassword: string, direct: string, upgrade: boolean) {
  // (the tree decides which files exist; `upgrade` passes --upgrade)
  const databaseUrl = urlFor(names.app, appPassword, names.db);
  assertTarget(databaseUrl);
  assertTarget(direct);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: join(ROOT, "db-bootstrap/base-schema.sql"), TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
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
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")), ownerCheck: lines.some(line => /^ok\s+owner keeps SELECT and UPDATE/.test(line)) };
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
  await assert.rejects(promise.then(value => {
    const count = (value as { rowCount?: number } | null)?.rowCount;
    throw new Error(`no error (rowCount ${count ?? "n/a"})`);
  }, error => { throw error; }), (error: unknown) => {
    const text = error instanceof Error ? `${error.message} ${(error as { code?: string }).code ?? ""}` : String(error);
    if (!pattern.test(text)) console.error(`${label}: got ${text.slice(0, 200)}`);
    return pattern.test(text);
  }, label);
}

async function createRuntimeLogin(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  // As scripts/db-setup-tenant-role-local.js: DML on every table, RLS and triggers decide.
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
}

// ---------------------------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------------------------
type LeadSpec = { id: string; email: string | null; updatedAt: string; source: string };

/** 10,000 leads: every 50th without email, every 97th invalid, addresses repeating every 7,000 (mixed case). */
function leadSpecs(prefix: string, count: number): LeadSpec[] {
  return Array.from({ length: count }, (_, k) => {
    const i = k + 1;
    const email = i % 50 === 0 ? null : i % 97 === 0 ? "not-an-email" : i % 2 ? `user${i % 7000}@example.com` : `USER${i % 7000}@Example.COM`;
    // (i * 7919) mod 10000 is a permutation of 0..9999: every activity time is distinct.
    const updatedAt = new Date(Date.UTC(2026, 0, 1) + ((i * 7919) % 10_000) * 60_000).toISOString();
    return { id: `${prefix}-${String(i).padStart(5, "0")}`, email, updatedAt, source: i % 4 === 0 ? "web" : "ads" };
  });
}

async function insertLeads(db: Client, tenantId: string, objectId: string, ownerId: string, leads: LeadSpec[]) {
  for (let i = 0; i < leads.length; i += 5000) {
    const batch = leads.slice(i, i + 5000);
    await db.query(
      `insert into "Lead" (id, "tenantId", "objectId", name, email, source, status, "ownerId", "createdAt", "updatedAt")
       select x.id, $1, $2, 'Lead ' || x.id, x.email, x.source, 'NEW', $3, x.updated, x.updated
         from unnest($4::text[], $5::text[], $6::text[], $7::timestamptz[]) as x(id, email, source, updated)`,
      [tenantId, objectId, ownerId, batch.map(l => l.id), batch.map(l => l.email), batch.map(l => l.source), batch.map(l => l.updatedAt)]);
  }
}

type World = {
  tenant: string; other: string; manager: string; mgrRole: string; hiddenSource: string; hiddenSourceRole: string; hiddenEmail: string; hiddenEmailRole: string;
  otherManager: string; otherRole: string; allList: string; webList: string; otherList: string; leads: LeadSpec[]; otherLeads: LeadSpec[]; platform: string; leadObject: string;
};

async function seed(db: Client, tag: string): Promise<World> {
  const w: World = {
    tenant: `${P}_${tag}_a`, other: `${P}_${tag}_b`, manager: randomUUID(), mgrRole: randomUUID(), hiddenSource: randomUUID(), hiddenSourceRole: randomUUID(),
    hiddenEmail: randomUUID(), hiddenEmailRole: randomUUID(), otherManager: randomUUID(), otherRole: randomUUID(), allList: randomUUID(), webList: randomUUID(), otherList: randomUUID(),
    leads: leadSpecs(`${tag}-a`, LEADS), otherLeads: leadSpecs(`${tag}-b`, 300), platform: randomUUID(), leadObject: randomUUID(),
  };
  await db.query(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, $3, 'ACTIVE', now()), ($2, $4, 'ACTIVE', now())`, [w.tenant, w.other, `${tag} A`, `${tag} B`]);
  await db.query(
    `insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values
       ($1, $2, 'Campaign manager', '{"modules":{},"emailCampaignsManage":true}', now()),
       ($3, $2, 'Source hidden', '{"modules":{},"emailCampaignsManage":true,"fieldPermissions":{"leads":{"source":"hidden"}}}', now()),
       ($4, $2, 'Email hidden', '{"modules":{},"emailCampaignsManage":true,"fieldPermissions":{"leads":{"email":"hidden"}}}', now()),
       ($5, $6, 'Campaign manager', '{"modules":{},"emailCampaignsManage":true}', now())`,
    [w.mgrRole, w.tenant, w.hiddenSourceRole, w.hiddenEmailRole, w.otherRole, w.other]);
  for (const [id, tenant, role] of [[w.manager, w.tenant, w.mgrRole], [w.hiddenSource, w.tenant, w.hiddenSourceRole], [w.hiddenEmail, w.tenant, w.hiddenEmailRole], [w.otherManager, w.other, w.otherRole]] as const) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [id, tenant, `${id}@test.invalid`, role]);
  }
  const platformRole = randomUUID();
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, null, $2, 'P', 'x', $3, now())`, [w.platform, `${w.platform}@test.invalid`, platformRole]);
  await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), w.platform]);
  const otherObject = randomUUID();
  await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "updatedAt") values ($1, $2, 'lead', 'Lead', false, now()), ($3, $4, 'lead', 'Lead', false, now())`, [w.leadObject, w.tenant, otherObject, w.other]);
  await insertLeads(db, w.tenant, w.leadObject, w.manager, w.leads);
  await insertLeads(db, w.other, otherObject, w.otherManager, w.otherLeads);
  await db.query(
    `insert into "LeadList" (id, "tenantId", name, type, filters) values
       ($1, $2, 'Everyone', 'SMART', '{"logic":"AND","conditions":[]}'),
       ($3, $2, 'Web leads', 'SMART', '{"logic":"AND","conditions":[{"field":"source","operator":"equals","value":"web"}]}'),
       ($4, $5, 'B everyone', 'SMART', '{"logic":"AND","conditions":[]}')`,
    [w.allList, w.tenant, w.webList, w.otherList, w.other]);
  // An opt-out-basis marketing purpose (Q8 override, with its statement) so the run is not all CONSENT_REQUIRED.
  for (const tenant of [w.tenant, w.other]) {
    await db.query(
      `insert into "CommunicationConsentPurpose" (id, "tenantId", key, label, category, "consentMode", "lawfulBasis", "lawfulBasisStatement", "lawfulBasisSetBy", "lawfulBasisSetAt", "sortOrder")
       values ($1, $2, 'promo', 'Promotions', 'MARKETING', 'OPT_OUT', 'LEGITIMATE_INTEREST', 'Existing enquirers asked about courses; smoke fixture only.', $3, now(), 5)`,
      [randomUUID(), tenant, w.platform]);
  }
  return w;
}

// ---------------------------------------------------------------------------------------------
// Service checks (both ENFORCE_TENANT_RLS modes)
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "owner" | "restricted") {
  const w = await seed(db, mode === "owner" ? "own" : "rls");
  const campaigns = await import("../src/lib/server/communication-campaigns");
  const gates = await import("../src/lib/server/comm-gates");
  const audiences = await import("../src/lib/server/communication-audiences");
  const expansion = await import("../src/lib/server/communication-audience-expansion");
  const preferences = await import("../src/lib/server/comm-preferences");
  const { normalizeRecipientForHash } = await import("../src/lib/server/comm-suppression");
  const { getCurrentUserById } = await import("../src/lib/repositories/auth-admin-postgres");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const load = async (id: string) => (await getCurrentUserById(id)) as any;
  const manager = await load(w.manager);
  const hiddenSource = await load(w.hiddenSource);
  const otherManager = await load(w.otherManager);
  const as = <T>(user: { id: string; tenantId: string; roleId?: string | null }, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null, requestId: null }, work);
  const inTx = <T>(user: { id: string; tenantId: string; roleId?: string | null }, work: (tx: any) => Promise<T>) => withTransaction({ id: user.id, tenantId: user.tenantId, roleId: user.roleId ?? null }, work);

  const who = await inTx(manager, async tx => (await tx.query("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "restricted" ? names.runtime : names.app, `${mode}: scoped transactions use the expected login`);

  for (const tenant of [w.tenant, w.other]) {
    for (const key of ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_CAMPAIGNS"]) {
      await gates.setCommunicationFeatureForPlatform({ id: w.platform, isPlatformAdmin: true }, tenant, { featureKey: key, status: "ENABLED", reason: "P3 WP-3D smoke" });
    }
  }

  // Suppressions (user1..user20) and record-level opt-outs (the lead with user21..user40) in workspace A. Owner
  // decision 14 Dec 2026: a record-level opt-out is the lead's Do not Email flag now (migration 0197 turned the
  // old record consent events into it), so the flag is set here; the expected OPTED_OUT exclusions are unchanged.
  const norm = (raw: string) => normalizeRecipientForHash(raw)!;
  await inTx(manager, async tx => {
    for (let n = 1; n <= 20; n += 1) await preferences.addTenantSuppression(tx, { tenantId: w.tenant, recipient: norm(`user${n}@example.com`), reason: "HARD_BOUNCE", source: "ADMIN" });
    await tx.query(`update "Lead" set "doNotEmail" = true where "tenantId" = $1 and id = any($2::text[])`, [w.tenant, w.leads.slice(20, 40).map(lead => lead.id)]);
    // Recorded consent for the opt-in purpose on two leads (for the CONSENT_REQUIRED preview).
    for (const n of [101, 103]) {
      await preferences.recordConsentEvent(tx, { tenantId: w.tenant, subject: { entity: { entityType: "LEAD", entityId: w.leads[n - 1].id } }, channel: "EMAIL", scopeKey: "purpose:newsletter", status: "OPTED_IN", source: "ADMIN", actor: { kind: "USER", userId: w.manager } });
    }
  });

  // Independent expectation for the 10k dynamic run (purpose 'promo', opt-out basis).
  const groups = new Map<string, LeadSpec[]>();
  const expectedReasons: Record<string, number> = { NO_EMAIL: 0, INVALID_ADDRESS: 0, DUPLICATE_ADDRESS: 0, SUPPRESSED: 0, OPTED_OUT: 0 };
  for (const lead of w.leads) {
    if (!lead.email) { expectedReasons.NO_EMAIL += 1; continue; }
    const address = normalizeRecipientForHash(lead.email);
    if (!address) { expectedReasons.INVALID_ADDRESS += 1; continue; }
    groups.set(address.normalized, [...(groups.get(address.normalized) ?? []), lead]);
  }
  const suppressed = new Set(Array.from({ length: 20 }, (_, k) => `user${k + 1}@example.com`));
  const optedOut = new Set(Array.from({ length: 20 }, (_, k) => normalizeRecipientForHash(w.leads[20 + k].email!)!.normalized));
  const expectedWinner = new Map<string, string>();
  for (const [address, members] of groups) {
    expectedReasons.DUPLICATE_ADDRESS += members.length - 1;
    expectedWinner.set(address, [...members].sort((a, b) => (a.updatedAt === b.updatedAt ? (a.id < b.id ? -1 : 1) : a.updatedAt > b.updatedAt ? -1 : 1))[0].id);
    if (suppressed.has(address)) expectedReasons.SUPPRESSED += 1;
    else if (optedOut.has(address)) expectedReasons.OPTED_OUT += 1;
  }
  const expectedEligible = groups.size - expectedReasons.SUPPRESSED - expectedReasons.OPTED_OUT;

  // An approved engine campaign. WP-3A's submit now also calls WP-3H's approval policies (migration 0193, which
  // did not apply on 14 Dec), so the submit is done here as its SQL equivalent, through the scoped pool (the app
  // login, or the restricted runtime login): campaign DRAFT -> frozen version + variant A (foreign keys into
  // "MarketingCampaignVersion", checked as the owner) -> VALIDATING -> APPROVED (NO_POLICY, Q4); content and hash
  // from WP-3A's version.ts. The audience is then frozen as WP-3A's submit should (report).
  const { campaignVersionContent, campaignContentHash } = await import("../src/lib/communication-campaigns/version");
  async function approvedCampaign(user: any, body: { name: string; audience: { type: string; leadListId: string }; audiencePolicy: string; maxRecipients?: number }) {
    const id = randomUUID(), versionId = randomUUID();
    const content = campaignVersionContent({ category: "MARKETING", subject: "Courses", body: "Hello {{name}}", audienceType: body.audience.type, audienceConfig: { leadListId: body.audience.leadListId }, audiencePolicy: body.audiencePolicy, maxRecipients: body.maxRecipients ?? null });
    await inTx(user, async tx => {
      await tx.query(
        `insert into "MarketingCampaign" (id, "tenantId", name, engine, channel, "campaignType", "audienceType", "audienceConfig", "audiencePolicy", "maxRecipients", subject, body, "createdBy")
         values ($1, $2, $3, 'COMM_V1', 'EMAIL', 'BROADCAST', $4, $5::jsonb, $6, $7, 'Courses', 'Hello {{name}}', $8)`,
        [id, user.tenantId, body.name, body.audience.type, JSON.stringify({ leadListId: body.audience.leadListId }), body.audiencePolicy, body.maxRecipients ?? null, user.id]);
      await tx.query(`insert into "MarketingCampaignVersion" (id, "tenantId", "campaignId", "versionNumber", "contentHash", content, "createdBy") values ($1, $2, $3, 1, $4, $5::jsonb, $6)`,
        [versionId, user.tenantId, id, campaignContentHash(content), JSON.stringify(content), user.id]);
      await tx.query(`insert into "MarketingCampaignVariant" (id, "tenantId", "campaignId", "versionId", "variantKey", weight, subject) values ($1, $2, $3, $4, 'A', 100, 'Courses')`,
        [randomUUID(), user.tenantId, id, versionId]);
      await tx.query(`update "MarketingCampaign" set status = 'VALIDATING', "currentVersionId" = $2, "submittedBy" = $3, "submittedAt" = now() where id = $1`, [id, versionId, user.id]);
      await tx.query(`update "MarketingCampaign" set status = 'APPROVED', "approvedVersionId" = "currentVersionId", "approvedAt" = now(), "approvalBasis" = 'NO_POLICY' where id = $1`, [id]);
    });
    return { id, versionId };
  }
  // WP-3A's own submit service, when WP-3H's 0193 is in this world (the default; P3D_LATER_UPTO=0193 leaves it out).
  if ((await db.query(`select to_regclass('public."CommunicationApprovalPolicy"') is not null as present`)).rows[0].present) {
    const created = (await as(manager, () => campaigns.createCampaign(manager, { name: "Service submit", subject: "Courses", body: "Hello", audience: { type: "LEAD_LIST", leadListId: w.allList }, audiencePolicy: "DYNAMIC", maxRecipients: 20_000 }))).campaign;
    const submitted = await as(manager, () => campaigns.requestCampaignTransition(manager, created.id, { action: "submit", expectedLockVersion: 0 }));
    assert.equal(submitted.campaign.status, "APPROVED", `${mode}: WP-3A submit (FK into MarketingCampaignVersion) works`);
    console.log(`${mode}: WP-3A service submit worked (version + variant written)`);
  } else {
    console.log(`${mode}: WP-3A service submit skipped (0193 not in this world); the SQL submit below writes the same version + variant rows through the scoped pool`);
  }
  const freeze = (user: any, campaign: { id: string; versionId: string }, purposeKey: string | null = "promo") =>
    as(user, () => inTx(user, tx => audiences.freezeAudienceDefinition(tx, user, { campaignId: campaign.id, versionId: campaign.versionId, purposeKey })));
  async function startRun(campaign: { id: string; versionId: string }, tenant: string, ownerId: string) {
    // RUNNING is refused by the WP-3A service until WP-3F; the database table allows it, which stands in for 3F here.
    await db.query(`update "MarketingCampaign" set status = 'RUNNING' where id = $1`, [campaign.id]);
    const runId = randomUUID();
    await db.query(
      `insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", kind, "occurrenceKey", "idempotencyKey", "executionOwnerId")
       values ($1, $2, $3, $4, 'ONE_TIME', $5, $6, $7)`, [runId, tenant, campaign.id, campaign.versionId, `occ-${runId}`, `run-${runId}`, ownerId]);
    return runId;
  }
  async function expand(tenantId: string, runId: string) {
    const steps: Array<{ state: string; records?: number }> = [];
    let previous = 0;
    for (let i = 0; i < 200; i += 1) {
      const result = await expansion.expandRunChunk({ tenantId, runId, leaseOwner: `smoke-${mode}`, chunkSize: CHUNK });
      if (result.state === "EXPANDING") {
        assert.ok(result.records - previous <= CHUNK, `${mode}: a chunk reads at most ${CHUNK} records`);
        previous = result.records;
      }
      steps.push(result as never);
      if (result.state !== "EXPANDING") break;
    }
    return steps;
  }

  // 1. Dynamic: 10,000 leads in bounded chunks, dedupe and reasons.
  const dynamic = await approvedCampaign(manager, { name: "All leads", audience: { type: "LEAD_LIST", leadListId: w.allList }, audiencePolicy: "DYNAMIC", maxRecipients: 20_000 });
  const frozen = await freeze(manager, dynamic);
  assert.equal(frozen.created, true);
  assert.equal(frozen.recordCount, LEADS, `${mode}: exact record count at freeze`);
  assert.equal(frozen.definition.policy, "DYNAMIC");
  assert.equal(frozen.snapshotId, null);
  const runA = await startRun(dynamic, w.tenant, w.manager);
  const steps = await expand(w.tenant, runA);
  assert.equal(steps.at(-1)!.state, "EXPANDED", `${mode}: run expanded (${JSON.stringify(steps.at(-1))})`);
  assert.equal(steps.length, LEADS / CHUNK + 1, `${mode}: ${LEADS / CHUNK} full chunks + the closing one`);
  const run = (await db.query(`select status, cursor, counts, reasons, "leaseOwner" from "MarketingCampaignRun" where id = $1`, [runA])).rows[0];
  assert.equal(run.status, "EXPANDING");
  assert.equal(run.cursor.phase, "EXPANDED");
  assert.equal(run.leaseOwner, null);
  assert.equal(run.counts.records, LEADS);
  assert.equal(run.counts.recipients, groups.size, "one row per normalised address");
  assert.equal(run.counts.eligible, expectedEligible);
  for (const [reason, n] of Object.entries(expectedReasons)) assert.equal(run.reasons[reason], n, `${mode}: ${reason}`);
  const rows = (await db.query(`select "normalizedAddress", "entityId", eligibility, "exclusionReason", "tenantId", status from "MarketingCampaignRecipient" where "runId" = $1`, [runA])).rows;
  const exclusions = (await db.query(`select "entityId", reason, "addressHash", "tenantId" from "MarketingCampaignAudienceExclusion" where "runId" = $1`, [runA])).rows;
  assert.equal(rows.length + exclusions.length, LEADS, "records = rows + exclusions");
  assert.equal(new Set(rows.map(r => r.normalizedAddress)).size, rows.length);
  assert.equal(new Set([...rows.map(r => r.entityId), ...exclusions.map(x => x.entityId)]).size, LEADS, "each record in exactly one place");
  for (const row of rows) {
    assert.equal(row.entityId, expectedWinner.get(row.normalizedAddress), "the most recent record is linked");
    assert.equal(row.tenantId, w.tenant);
    assert.equal(row.status, row.eligibility === "ELIGIBLE" ? "READY" : "EXCLUDED");
  }
  assert.ok(exclusions.every(x => x.tenantId === w.tenant && x.entityId.startsWith(`${mode === "owner" ? "own" : "rls"}-a-`)), "no other workspace's record");
  assert.ok(exclusions.filter(x => x.reason === "DUPLICATE_ADDRESS").every(x => /^[0-9a-f]{64}$/.test(x.addressHash)));
  assert.ok(exclusions.filter(x => x.reason !== "DUPLICATE_ADDRESS").every(x => x.addressHash === null));
  // Parity with WP-H's single-recipient loader on single-record addresses.
  const singles = rows.filter(r => groups.get(r.normalizedAddress)!.length === 1).slice(0, 40);
  for (const row of singles) {
    const decision = await inTx(manager, tx => preferences.evaluateRecipientEligibility({ scope: "TENANT", tenantId: w.tenant, address: row.normalizedAddress, purposeKey: "promo", entity: { entityType: "LEAD", entityId: row.entityId } }, tx));
    assert.equal(decision.allowed, row.eligibility === "ELIGIBLE", `${mode}: bulk eligibility equals WP-H's loader`);
  }
  // Nothing was sent or queued.
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1`, [w.tenant])).rows[0].n, 0);
  console.log(`${mode}: 10,000 leads expanded in ${steps.length} chunks of <= ${CHUNK}: ${groups.size} address rows (${expectedEligible} eligible), reasons ${JSON.stringify(expectedReasons)}`);

  // 2. The approved-cap recheck: held, never truncated.
  const capped = await approvedCampaign(manager, { name: "Capped", audience: { type: "LEAD_LIST", leadListId: w.allList }, audiencePolicy: "DYNAMIC", maxRecipients: 100 });
  await freeze(manager, capped);
  const runCap = await startRun(capped, w.tenant, w.manager);
  const capSteps = await expand(w.tenant, runCap);
  assert.deepEqual(capSteps.at(-1), { state: "HELD", reason: "AUDIENCE_CAP_EXCEEDED" });
  assert.equal(capSteps.length, 1, "held at the first chunk that crossed the cap");
  const capRun = (await db.query(`select status, "statusReason", cursor from "MarketingCampaignRun" where id = $1`, [runCap])).rows[0];
  assert.equal(capRun.status, "HELD");
  assert.equal(capRun.statusReason, "AUDIENCE_CAP_EXCEEDED");
  assert.equal(capRun.cursor.approvedCap, 100);

  // 3. Field permissions (P3-F4): freeze, preview and run time.
  const hiddenCampaign = await approvedCampaign(hiddenSource, { name: "Hidden", audience: { type: "LEAD_LIST", leadListId: w.webList }, audiencePolicy: "SNAPSHOT" });
  await rejectsWith(freeze(hiddenSource, hiddenCampaign), /FIELD_NOT_PERMITTED/, "freeze refuses a filter field the author can't see");
  assert.equal((await db.query(`select count(*)::int as n from "MarketingCampaignAudienceDefinition" where "versionId" = $1`, [hiddenCampaign.versionId])).rows[0].n, 0);
  await rejectsWith(as(hiddenSource, () => audiences.previewAudience(hiddenSource, { source: { type: "LEAD_LIST", leadListId: w.webList } })), /FIELD_NOT_PERMITTED/, "preview refuses it too");
  const ownerHidden = await approvedCampaign(manager, { name: "Owner hides email", audience: { type: "LEAD_LIST", leadListId: w.allList }, audiencePolicy: "DYNAMIC", maxRecipients: 20_000 });
  await freeze(manager, ownerHidden);
  const runHidden = await startRun(ownerHidden, w.tenant, w.hiddenEmail);
  assert.deepEqual(await expansion.expandRunChunk({ tenantId: w.tenant, runId: runHidden, leaseOwner: "smoke" }), { state: "HELD", reason: "FIELD_NOT_PERMITTED" });
  assert.equal((await db.query(`select count(*)::int as n from "MarketingCampaignRecipient" where "runId" = $1`, [runHidden])).rows[0].n, 0);

  // 4. Snapshot (one-time default, Q9): built in chunks, READY frozen; the run reads the frozen members.
  const snap = await approvedCampaign(manager, { name: "Web snapshot", audience: { type: "LEAD_LIST", leadListId: w.webList }, audiencePolicy: "SNAPSHOT" });
  const snapFrozen = await freeze(manager, snap);
  const webLeads = w.leads.filter(l => l.source === "web");
  assert.equal(snapFrozen.definition.policy, "SNAPSHOT");
  assert.equal(snapFrozen.recordCount, webLeads.length);
  assert.ok(snapFrozen.snapshotId);
  const runSnapWaiting = await startRun(snap, w.tenant, w.manager);
  assert.deepEqual(await expansion.expandRunChunk({ tenantId: w.tenant, runId: runSnapWaiting, leaseOwner: "smoke" }), { state: "WAITING", reason: "SNAPSHOT_NOT_READY" });
  let snapshotResult = { ready: 0 };
  for (let i = 0; i < 20 && !snapshotResult.ready; i += 1) snapshotResult = await expansion.processDueAudienceSnapshots({ limit: 10, timeBudgetMs: 60_000 });
  const snapshot = (await db.query(`select status, "memberCount", "membershipHash", chunks, "chunkSize" from "MarketingCampaignAudienceSnapshot" where id = $1`, [snapFrozen.snapshotId])).rows[0];
  assert.equal(snapshot.status, "READY");
  assert.equal(snapshot.memberCount, webLeads.length);
  assert.equal(snapshot.chunks, Math.floor(webLeads.length / snapshot.chunkSize) + 1);
  const memberIds = (await db.query(`select "entityId" from "MarketingCampaignAudienceSnapshotMember" where "snapshotId" = $1 order by "entityId"`, [snapFrozen.snapshotId])).rows.map(r => r.entityId as string);
  let chained: string | null = null;
  for (let i = 0; i < memberIds.length; i += snapshot.chunkSize) chained = expansion.chainMembershipHash(chained, memberIds.slice(i, i + snapshot.chunkSize));
  assert.equal(snapshot.membershipHash, chained, "chained membership hash recomputes");
  // After the snapshot: a new matching lead appears and one snapshot member is merged away.
  const newLead = `${mode === "owner" ? "own" : "rls"}-a-99999`;
  await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, source, status, "ownerId", "updatedAt") values ($1, $2, $3, 'Late', 'late.joiner@example.com', 'web', 'NEW', $4, now())`, [newLead, w.tenant, w.leadObject, w.manager]);
  await db.query(`update "Lead" set "mergedIntoId" = $2 where id = $1`, [memberIds[0], memberIds[1]]);
  const snapSteps = await expand(w.tenant, runSnapWaiting);
  assert.equal(snapSteps.at(-1)!.state, "EXPANDED");
  const snapRun = (await db.query(`select counts, reasons from "MarketingCampaignRun" where id = $1`, [runSnapWaiting])).rows[0];
  assert.equal(snapRun.counts.records, webLeads.length, "snapshot: exactly the frozen records");
  assert.equal(snapRun.reasons.NOT_VISIBLE, 1, "snapshot: the merged record is excluded as not visible");
  assert.equal((await db.query(`select count(*)::int as n from "MarketingCampaignRecipient" where "runId" = $1 and "entityId" = $2`, [runSnapWaiting, newLead])).rows[0].n, 0, "snapshot: the later lead is not added");
  // The same list as a dynamic audience re-evaluates now: the late lead is in, the merged one is gone.
  const dyn2 = await approvedCampaign(manager, { name: "Web dynamic", audience: { type: "LEAD_LIST", leadListId: w.webList }, audiencePolicy: "DYNAMIC", maxRecipients: 20_000 });
  await freeze(manager, dyn2);
  const runDyn2 = await startRun(dyn2, w.tenant, w.manager);
  assert.equal((await expand(w.tenant, runDyn2)).at(-1)!.state, "EXPANDED");
  const dyn2Run = (await db.query(`select counts, reasons from "MarketingCampaignRun" where id = $1`, [runDyn2])).rows[0];
  assert.equal(dyn2Run.counts.records, webLeads.length, "dynamic: +1 late lead, -1 merged lead");
  assert.equal(dyn2Run.reasons.NOT_VISIBLE, 0);
  assert.equal((await db.query(`select count(*)::int as n from "MarketingCampaignRecipient" where "runId" = $1 and "entityId" = $2`, [runDyn2, newLead])).rows[0].n, 1, "dynamic: the later lead is added");
  // A recurring version is always dynamic (Q9): exercised through the definition rule (WP-3A refuses recurrence until WP-3E).
  const { resolveAudiencePolicy } = await import("../src/lib/communication-audiences/definition");
  assert.deepEqual(resolveAudiencePolicy("SNAPSHOT", true), { policy: "DYNAMIC", forced: true });

  // 5. Preview API: exact total, bounded masked sample; an opt-in purpose no longer needs recorded consent
  // (owner decision 14 Dec 2026, supersedes Q8: this replaces the old "CONSENT_REQUIRED > 0" expectation).
  const preview = await as(manager, () => audiences.previewAudience(manager, { source: { type: "LEAD_LIST", leadListId: w.allList }, purposeKey: "newsletter" }));
  assert.equal(preview.totalRecords, LEADS, "preview total is exact (the late lead is 'web', merged one gone: net same)");
  assert.equal(preview.sample.records, 200);
  assert.equal(preview.sample.byReason.CONSENT_REQUIRED, 0, "marketing without recorded consent is not excluded any more");
  assert.ok(preview.samples.length <= 5);
  const previewJson = JSON.stringify(preview);
  assert.doesNotMatch(previewJson, /user\d+@example\.com/i, "preview samples are masked");
  const filterPreview = await as(manager, () => audiences.previewAudience(manager, { source: { type: "FILTER", filters: [{ conditions: [{ field: "source", operator: "equals", value: "web" }] }] }, purposeKey: "promo" }));
  assert.equal(filterPreview.totalRecords, webLeads.length, "filter AST source");

  // 6. Two workspaces: B's run sees only B's leads; B can't preview or read A's audience.
  const bCampaign = await approvedCampaign(otherManager, { name: "B all", audience: { type: "LEAD_LIST", leadListId: w.otherList }, audiencePolicy: "DYNAMIC", maxRecipients: 1000 });
  await freeze(otherManager, bCampaign);
  const runB = await startRun(bCampaign, w.other, w.otherManager);
  const job = await expansion.processDueAudienceExpansions({ limit: 50, timeBudgetMs: 60_000, chunkSize: 100 });
  assert.ok(job.expanded >= 1, `${mode}: the job expanded B's run (${JSON.stringify(job)})`);
  const bRun = (await db.query(`select cursor, counts from "MarketingCampaignRun" where id = $1`, [runB])).rows[0];
  assert.equal(bRun.cursor.phase, "EXPANDED");
  assert.equal(bRun.counts.records, w.otherLeads.length);
  const bRows = (await db.query(`select "tenantId", "entityId" from "MarketingCampaignRecipient" where "runId" = $1`, [runB])).rows;
  assert.ok(bRows.every(r => r.tenantId === w.other && r.entityId.includes("-b-")), "B's rows hold B's records only");
  await rejectsWith(as(otherManager, () => audiences.previewAudience(otherManager, { source: { type: "LEAD_LIST", leadListId: w.allList } })), /AUDIENCE_SOURCE_NOT_FOUND/, "B can't use A's list");
  await rejectsWith(as(otherManager, () => audiences.getCampaignAudience(otherManager, dynamic.id)), /CAMPAIGN_NOT_FOUND/, "B can't read A's campaign audience");
  const read = await as(manager, () => audiences.getCampaignAudience(manager, dynamic.id));
  assert.equal(read.definition?.policy, "DYNAMIC");
  assert.equal(read.runs[0].counts.records, LEADS);
  assert.doesNotMatch(JSON.stringify(read), /@example\.com/i, "the audience read carries no address");
  return { w, runA, snapshotId: snapFrozen.snapshotId as string, definitionVersion: dynamic.versionId, snapCampaign: snap.id };
}

// ---------------------------------------------------------------------------------------------
// Database rules as the restricted runtime login
// ---------------------------------------------------------------------------------------------
async function databaseChecks(db: Client, world: Awaited<ReturnType<typeof serviceChecks>>) {
  const { w, runA, snapshotId, snapCampaign } = world;
  // A campaign removal (workspace wipe) cascades through every append-only audience table without a refusal.
  await db.query("begin");
  const removed = await db.query(`delete from "MarketingCampaign" where id = $1`, [snapCampaign]);
  assert.equal(removed.rowCount, 1);
  assert.equal((await db.query(`select count(*)::int as n from "MarketingCampaignAudienceSnapshotMember" where "snapshotId" = $1`, [snapshotId])).rows[0].n, 0, "cascade removed the members");
  await db.query("rollback");
  // The app login: append-only tables are SELECT + INSERT only; the snapshot header is full DML.
  for (const table of ["MarketingCampaignAudienceDefinition", "MarketingCampaignAudienceSnapshotMember", "MarketingCampaignAudienceExclusion"]) {
    const priv = (await db.query(`select has_table_privilege($1, $2, 'SELECT') s, has_table_privilege($1, $2, 'INSERT') i, has_table_privilege($1, $2, 'UPDATE') u, has_table_privilege($1, $2, 'DELETE') d`, [names.app, `public."${table}"`])).rows[0];
    assert.deepEqual(priv, { s: true, i: true, u: false, d: false }, `${table}: app login SELECT + INSERT only`);
    assert.equal((await db.query(`select relrowsecurity from pg_class where relname = $1`, [table])).rows[0].relrowsecurity, true);
    assert.equal((await db.query(`select has_table_privilege('public', $1, 'SELECT') as p`, [`public."${table}"`])).rows[0].p, false, "nothing for PUBLIC");
  }
  assert.equal((await db.query(`select has_table_privilege($1, 'public."MarketingCampaignAudienceSnapshot"', 'UPDATE') as u`, [names.app])).rows[0].u, true);
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    assert.equal((await rt.query("select current_user as u")).rows[0].u, names.runtime);
    let sp = 0;
    const refuse = async (sql: string, params: unknown[], pattern: RegExp, label: string) => {
      const name = `s${sp++}`;
      await rt.query(`savepoint ${name}`);
      await rejectsWith(rt.query(sql, params), pattern, label);
      await rt.query(`rollback to savepoint ${name}`);
    };
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [w.tenant]);
    assert.ok((await rt.query(`select count(*)::int as n from "MarketingCampaignAudienceExclusion" where "runId" = $1`, [runA])).rows[0].n > 0);
    await refuse(`update "MarketingCampaignAudienceDefinition" set "purposeKey" = 'newsletter' where "tenantId" = $1`, [w.tenant], /AUDIENCE_ROW_IMMUTABLE/, "definitions never change");
    await refuse(`delete from "MarketingCampaignAudienceDefinition" where "tenantId" = $1`, [w.tenant], /AUDIENCE_ROW_IMMUTABLE/, "definitions aren't deleted on their own");
    await refuse(`update "MarketingCampaignAudienceExclusion" set reason = 'NO_EMAIL' where "runId" = $1`, [runA], /AUDIENCE_ROW_IMMUTABLE/, "exclusions never change");
    await refuse(`delete from "MarketingCampaignAudienceExclusion" where "runId" = $1`, [runA], /AUDIENCE_ROW_IMMUTABLE/, "exclusions aren't deleted on their own");
    await refuse(`update "MarketingCampaignAudienceSnapshotMember" set "leadId" = null where "snapshotId" = $1`, [snapshotId], /AUDIENCE_ROW_IMMUTABLE/, "members never change");
    await refuse(`insert into "MarketingCampaignAudienceSnapshotMember" (id, "tenantId", "snapshotId", "entityType", "entityId") values ($1, $2, $3, 'LEAD', 'late')`, [randomUUID(), w.tenant, snapshotId], /AUDIENCE_SNAPSHOT_NOT_BUILDING/, "a READY snapshot takes no members");
    await refuse(`update "MarketingCampaignAudienceSnapshot" set "memberCount" = 1 where id = $1`, [snapshotId], /AUDIENCE_SNAPSHOT_FROZEN/, "a READY snapshot is frozen");
    await refuse(`insert into "MarketingCampaignAudienceExclusion" (id, "tenantId", "campaignId", "runId", "entityType", "entityId", reason) select $1, "tenantId", "campaignId", id, 'LEAD', 'x', 'SUPPRESSED' from "MarketingCampaignRun" where id = $2`, [randomUUID(), runA], /check constraint|violates/, "address-level reasons don't belong in the exclusion table");
    await rt.query("commit");
    // Row security: workspace B sees none of A's audience rows and can't write into A.
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [w.other]);
    for (const [table, column, value] of [["MarketingCampaignRecipient", "runId", runA], ["MarketingCampaignAudienceExclusion", "runId", runA], ["MarketingCampaignAudienceSnapshotMember", "snapshotId", snapshotId], ["MarketingCampaignAudienceSnapshot", "id", snapshotId], ["MarketingCampaignAudienceDefinition", "tenantId", w.tenant]] as const) {
      assert.equal((await rt.query(`select count(*)::int as n from "${table}" where "${column}" = $1`, [value])).rows[0].n, 0, `RLS: ${table} hidden from the other workspace`);
    }
    await refuse(`insert into "MarketingCampaignAudienceSnapshot" (id, "tenantId", "campaignId", "versionId", "definitionId", "recordModule") values ($1, $2, 'c', 'v', 'd', 'LEAD')`, [randomUUID(), w.tenant], /row-level security|violates/, "RLS: no write into another workspace");
    await rt.query("rollback");
    // No workspace set: nothing visible.
    await rt.query("begin");
    assert.equal((await rt.query(`select count(*)::int as n from "MarketingCampaignAudienceExclusion"`)).rows[0].n, 0, "RLS: no workspace, no rows");
    await rt.query("rollback");
  });
}

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    assert.match((await admin.query("show server_version")).rows[0].server_version, /^16\./, "PostgreSQL 16");
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map(row => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${names.other}"`);
    createdDatabases.push(names.other);
    await admin.query(`create database "${names.db}" owner "${names.app}"`);
    createdDatabases.push(names.db);

    tree = buildTree(false);
    const boot = migrate(tree, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-2000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    const bootHardened = hardened();
    assert.equal(bootHardened.last, "HARDENED");
    assert.equal(bootHardened.ownerCheck, true, "bootstrapped-then-hardened: check 20 (owner keeps SELECT and UPDATE) passes");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");

    rmSync(tree, { recursive: true, force: true });
    tree = buildTree(true);
    const upgrade = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0189 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0189 keeps the database HARDENED");
    assert.equal(after.ownerCheck, true, "check 20 still passes after 0189");
    const again = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    assert.equal(hardened().last, "HARDENED", "still HARDENED after the rerun");
    console.log("migration 0189: applied by the non-superuser owner, HARDENED kept (check-db-roles.sql incl. the new append-only tables), rerun skipped");
    rmSync(tree, { recursive: true, force: true });
    tree = buildTree("all");
    const later = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(later.status, 0, `later migrations (other agents') failed: ${later.stderr.slice(-3000)}`);
    const laterApplied = later.stdout.split("\n").filter(line => line.startsWith("Applied ")).map(line => line.slice(8));
    assert.match(later.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    assert.equal(hardened().last, "HARDENED", "HARDENED with the later migrations too");
    console.log(`later migrations applied for the current shared modules: ${laterApplied.join(", ") || "none"}`);

    await withClient(urlFor(null, null, names.db), async db => {
      for (const table of ["MarketingCampaignAudienceDefinition", "MarketingCampaignAudienceSnapshot", "MarketingCampaignAudienceSnapshotMember", "MarketingCampaignAudienceExclusion"]) {
        assert.equal((await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = $1`, [table])).rows[0].o, names.owner, `${table} owned by the migration owner`);
      }
      // Idempotent body: running the file's statements again as the owner changes nothing and fails nothing.
      const body = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8");
      await db.query("begin");
      await db.query(`set local role "${names.owner}"`);
      await db.query(body);
      await db.query("rollback");
      await createRuntimeLogin(db);
      // The bootstrap path created 0186's append-only tables while the app login owned them; the owner must
      // still hold UPDATE there, or foreign-key checks into them (FOR KEY SHARE, run as the owner) fail.
      for (const table of ["MarketingCampaignVersion", "MarketingCampaignVariant"]) {
        assert.equal((await db.query(`select has_table_privilege($1, $2, 'UPDATE') as u`, [names.owner, `public."${table}"`])).rows[0].u, true, `${table}: the owner keeps UPDATE (db-migrate-local.js owner fix)`);
        assert.equal((await db.query(`select has_table_privilege($1, $2, 'UPDATE') as u`, [names.app, `public."${table}"`])).rows[0].u, false, `${table}: the app login has no UPDATE`);
      }
    });

    process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
    assertTarget(process.env.DATABASE_URL);
    process.env.ENFORCE_TENANT_RLS = "false";
    delete process.env.TENANT_DATABASE_URL;
    delete process.env.REDIS_URL;
    const { getPool, getRuntimePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    try {
      const ownerWorld = await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "owner"));
      process.env.TENANT_DATABASE_URL = urlFor(names.runtime, pw.runtime, names.db);
      assertTarget(process.env.TENANT_DATABASE_URL);
      process.env.ENFORCE_TENANT_RLS = "true";
      getRuntimePool().on("error", () => undefined);
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "restricted"));
      await withClient(urlFor(null, null, names.db), db => databaseChecks(db, ownerWorld));
    } finally {
      await getRuntimePool().end().catch(() => undefined);
      await getPool().end().catch(() => undefined);
    }
    assert.equal(hardened().last, "HARDENED", "HARDENED at the end");
    const digest = createHash("sha256").update(P).digest("hex").slice(0, 8);
    console.log(`PASS (${digest}): 0189 applied by the non-superuser owner after hardening (still HARDENED, rerun skipped, body re-runnable); in both ENFORCE_TENANT_RLS modes: 10,000 leads expanded in bounded ${CHUNK}-record chunks with per-address dedupe (most recent record linked) and every reason matching an independent computation, records = rows + exclusions, bulk eligibility equal to WP-H's loader, approved-cap hold, field-permission refusals at freeze/preview/run, snapshot built in chunks (chained hash, READY frozen, later leads not added, merged member NOT_VISIBLE) vs dynamic re-evaluation, masked preview, two-workspace isolation, nothing queued; database rules as the restricted login (append-only guards, READY freeze, RLS across workspaces, app login SELECT+INSERT on append-only tables). No secret printed.`);
  } finally {
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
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
