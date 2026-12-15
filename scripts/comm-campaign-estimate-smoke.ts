// Communications P3 WP-3O / WP-3G: the read-only campaign estimate API (and WP-3O's schedule additions to the
// WP-3A service) on a generated PostgreSQL 16 database (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a
// DISPOSABLE cluster; never production, never DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55801/postgres PSQL_PATH=... npx tsx scripts/comm-campaign-estimate-smoke.ts
//
// 1. The chain below 0186 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH + db-migrate-local.js,
//    URLs explicit and asserted), hardened with deploy/vps/sql/harden-db-roles.sql, then the P3 chain is applied
//    by the NON-superuser migration owner with --upgrade (as production will). WP-3O adds no migration; the
//    database must stay HARDENED. Other agents' in-progress migrations (0201 routing rules, 0202 automation
//    engagement) are left out.
// 2. In both ENFORCE_TENANT_RLS modes, two fresh workspaces: estimateCampaign (WP-3A read + WP-3D preview +
//    WP-I price/account + WP-L balance) returns the exact eligibility on a small list (NO_EMAIL, INVALID_ADDRESS,
//    DUPLICATE_ADDRESS, Do not Email under OPTED_OUT, SUPPRESSED, checked against an independent count), a
//    scaled estimate on a larger list, credits = 1 per recipient, the budget limit, the amount at the price
//    version (workspace admins only), the balance check; it writes NOTHING (row counts of every table it could
//    touch are unchanged, and no audit row); an approver-only person is refused; another workspace's campaign
//    is not found.
// 3. WP-3O's schedule model through the real WP-3A service: a recurring weekly draft is saved, submitted
//    (validated by WP-3E's rules) and scheduled; nextOccurrenceAt is the first occurrence; quiet hours and late
//    send round-trip; an invalid rule is refused at submit with RECURRENCE_INVALID.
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
const FIRST_P3 = "0186_communication_campaign_foundation.sql";
const EXCLUDED = new Set(["0201_communication_routing_rules.sql", "0202_automation_engagement.sql"]);
const hex = randomBytes(4).toString("hex");
const P = `p3o_${hex}`;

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

function buildTree(stage: "pre" | "all") {
  const dir = mkdtempSync(join(tmpdir(), `comm-p3o-${stage}-`));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (!file.endsWith(".sql") || EXCLUDED.has(file)) continue;
    if (stage === "pre" ? file < FIRST_P3 : true) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}

function assertTarget(url: string) {
  const parsed = new URL(url);
  const admin = adminBaseUrl();
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname), "target must be loopback");
  assert.equal(parsed.port, admin.port, "target must be the disposable cluster's port");
  assert.equal(parsed.pathname, `/${names.db}`, "target must be the generated database");
}

function migrate(cwd: string, appPassword: string, direct: string, upgrade: boolean) {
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
async function createRuntimeLogin(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
}

// ---------------------------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------------------------
type LeadSpec = { id: string; email: string | null; source: string; doNotEmail: boolean };

/**
 * The small list (150, source "small"): every 10th has no email; #33 an invalid address; the even ones up to 18
 * (not 10) share the previous lead's address; #25, #75, #125 are Do not Email; #31's address is suppressed.
 * Expected: NO_EMAIL 15, INVALID_ADDRESS 1, DUPLICATE_ADDRESS 8, OPTED_OUT 3, SUPPRESSED 1, eligible 122.
 */
function smallList(prefix: string): LeadSpec[] {
  return Array.from({ length: 150 }, (_, k) => {
    const i = k + 1;
    const email = i % 10 === 0 ? null : i === 33 ? "not-an-email" : i <= 18 && i % 2 === 0 ? `p${i - 1}@example.com` : `p${i}@example.com`;
    return { id: `${prefix}-s${String(i).padStart(3, "0")}`, email, source: "small", doNotEmail: i % 25 === 0 };
  });
}
/** The larger list (400, source "big"): all distinct valid addresses, so the preview's 200-record sample scales to 400. */
function bigList(prefix: string): LeadSpec[] {
  return Array.from({ length: 400 }, (_, k) => ({ id: `${prefix}-b${String(k + 1).padStart(3, "0")}`, email: `b${k + 1}@example.org`, source: "big", doNotEmail: false }));
}

async function insertLeads(db: Client, tenantId: string, objectId: string, ownerId: string, leads: LeadSpec[]) {
  await db.query(
    `insert into "Lead" (id, "tenantId", "objectId", name, email, source, status, "ownerId", "doNotEmail", "createdAt", "updatedAt")
     select x.id, $1, $2, 'Lead ' || x.id, x.email, x.source, 'NEW', $3, x.dne, now(), now()
       from unnest($4::text[], $5::text[], $6::text[], $7::boolean[]) as x(id, email, source, dne)`,
    [tenantId, objectId, ownerId, leads.map(l => l.id), leads.map(l => l.email), leads.map(l => l.source), leads.map(l => l.doNotEmail)]);
}

type World = { tenant: string; other: string; admin: string; manager: string; approver: string; otherManager: string; platform: string; smallList: string; bigList: string; otherList: string };

async function seed(db: Client, tag: string): Promise<World> {
  const w: World = {
    tenant: `${P}_${tag}_a`, other: `${P}_${tag}_b`, admin: randomUUID(), manager: randomUUID(), approver: randomUUID(), otherManager: randomUUID(), platform: randomUUID(),
    smallList: randomUUID(), bigList: randomUUID(), otherList: randomUUID(),
  };
  await db.query(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, $3, 'ACTIVE', now()), ($2, $4, 'ACTIVE', now())`, [w.tenant, w.other, `${tag} A`, `${tag} B`]);
  const roles = { admin: randomUUID(), manager: randomUUID(), approver: randomUUID(), other: randomUUID() };
  await db.query(
    `insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values
       ($1, $2, 'Admin', '{"modules":{"admin":"full"}}', now()),
       ($3, $2, 'Campaign manager', '{"modules":{},"emailCampaignsManage":true}', now()),
       ($4, $2, 'Campaign approver', '{"modules":{},"emailCampaignsApprove":true}', now()),
       ($5, $6, 'Campaign manager', '{"modules":{},"emailCampaignsManage":true}', now())`,
    [roles.admin, w.tenant, roles.manager, roles.approver, roles.other, w.other]);
  for (const [id, tenant, role] of [[w.admin, w.tenant, roles.admin], [w.manager, w.tenant, roles.manager], [w.approver, w.tenant, roles.approver], [w.otherManager, w.other, roles.other]] as const) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [id, tenant, `${id}@test.invalid`, role]);
  }
  const platformRole = randomUUID();
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, null, $2, 'P', 'x', $3, now())`, [w.platform, `${w.platform}@test.invalid`, platformRole]);
  await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), w.platform]);
  const objects = { a: randomUUID(), b: randomUUID() };
  await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "updatedAt") values ($1, $2, 'lead', 'Lead', false, now()), ($3, $4, 'lead', 'Lead', false, now())`, [objects.a, w.tenant, objects.b, w.other]);
  await insertLeads(db, w.tenant, objects.a, w.manager, [...smallList(`${tag}a`), ...bigList(`${tag}a`)]);
  await insertLeads(db, w.other, objects.b, w.otherManager, smallList(`${tag}b`).slice(0, 20));
  await db.query(
    `insert into "LeadList" (id, "tenantId", name, type, filters) values
       ($1, $2, 'Small', 'SMART', '{"logic":"AND","conditions":[{"field":"source","operator":"equals","value":"small"}]}'),
       ($3, $2, 'Big', 'SMART', '{"logic":"AND","conditions":[{"field":"source","operator":"equals","value":"big"}]}'),
       ($4, $5, 'B everyone', 'SMART', '{"logic":"AND","conditions":[]}')`,
    [w.smallList, w.tenant, w.bigList, w.otherList, w.other]);
  // A marketing purpose (opt-out basis, with its statement) so the preview's purpose resolves; Do not Email and
  // suppression decide eligibility (owner decision 14 Dec 2026).
  for (const tenant of [w.tenant, w.other]) {
    await db.query(
      `insert into "CommunicationConsentPurpose" (id, "tenantId", key, label, category, "consentMode", "lawfulBasis", "lawfulBasisStatement", "lawfulBasisSetBy", "lawfulBasisSetAt", "sortOrder")
       values ($1, $2, 'promo', 'Promotions', 'MARKETING', 'OPT_OUT', 'LEGITIMATE_INTEREST', 'Existing enquirers asked about courses; smoke fixture only.', $3, now(), 1)`,
      [randomUUID(), tenant, w.platform]);
  }
  // Credits: an account with 1,000 included credits a month and a platform price of 3,500 minor units per 1,000.
  await db.query(`insert into "CommunicationCreditAccount" ("tenantId", currency, "includedQuotaPerPeriod") values ($1, 'INR', 1000)`, [w.tenant]);
  return w;
}

const WATCHED = ["MarketingCampaignVersion", "MarketingCampaignRun", "MarketingCampaignRecipient", "MarketingCampaignAudienceDefinition", "MarketingCampaignAudienceSnapshot",
  "CommunicationOutbox", "CommunicationCreditEntry", "CommunicationCreditReservation", "CommunicationCreditBucket", "CommunicationRecipient", "CommunicationSuppressionEntry", "AuditLog"];
async function counts(db: Client) {
  const out: Record<string, number> = {};
  for (const table of WATCHED) {
    if (!(await db.query(`select to_regclass($1) is not null as present`, [`public."${table}"`])).rows[0].present) continue;
    out[table] = (await db.query(`select count(*)::int as n from "${table}"`)).rows[0].n;
  }
  return out;
}

async function serviceChecks(db: Client, mode: "owner" | "restricted") {
  const w = await seed(db, mode === "owner" ? "own" : "rls");
  const campaigns = await import("../src/lib/server/communication-campaigns");
  const gates = await import("../src/lib/server/comm-gates");
  const estimates = await import("../src/lib/server/communication-campaign-estimate");
  const preferences = await import("../src/lib/server/comm-preferences");
  const { normalizeRecipientForHash } = await import("../src/lib/server/comm-suppression");
  const { getCurrentUserById } = await import("../src/lib/repositories/auth-admin-postgres");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const load = async (id: string) => (await getCurrentUserById(id)) as any;
  const [admin, manager, approver, otherManager] = await Promise.all([load(w.admin), load(w.manager), load(w.approver), load(w.otherManager)]);
  assert.equal(admin.isTenantAdmin, true);
  assert.equal(manager.isTenantAdmin, false);
  const as = <T>(user: { id: string; tenantId: string; roleId?: string | null }, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null, requestId: null }, work);
  const inTx = <T>(user: { id: string; tenantId: string; roleId?: string | null }, work: (tx: any) => Promise<T>) => withTransaction({ id: user.id, tenantId: user.tenantId, roleId: user.roleId ?? null }, work);
  const who = await inTx(manager, async tx => (await tx.query("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "restricted" ? names.runtime : names.app, `${mode}: scoped transactions use the expected login`);

  for (const tenant of [w.tenant, w.other]) {
    for (const key of ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_CAMPAIGNS"]) {
      await gates.setCommunicationFeatureForPlatform({ id: w.platform, isPlatformAdmin: true }, tenant, { featureKey: key, status: "ENABLED", reason: "P3 WP-3O smoke" });
    }
  }
  await db.query(`insert into "CommunicationPriceVersion" (id, "tenantId", currency, "unitPriceMinor", "unitCredits", "effectiveFrom", reason, "createdBy") values ($1, null, 'INR', 3500, 1000, now() - interval '1 day', 'smoke price', $2) on conflict do nothing`, [`smoke-price-${mode}-${hex}`, w.platform]);
  await inTx(manager, tx => preferences.addTenantSuppression(tx, { tenantId: w.tenant, recipient: normalizeRecipientForHash("p31@example.com")!, reason: "HARD_BOUNCE", source: "ADMIN" }));

  // Independent expectation for the small list.
  const small = smallList("x");
  const expected = { NO_EMAIL: 0, INVALID_ADDRESS: 0, DUPLICATE_ADDRESS: 0, OPTED_OUT: 0, SUPPRESSED: 0 };
  const groups = new Map<string, LeadSpec[]>();
  for (const lead of small) {
    if (!lead.email) { expected.NO_EMAIL += 1; continue; }
    const normalized = normalizeRecipientForHash(lead.email)?.normalized;
    if (!normalized) { expected.INVALID_ADDRESS += 1; continue; }
    groups.set(normalized, [...(groups.get(normalized) ?? []), lead]);
  }
  for (const [address, members] of groups) {
    expected.DUPLICATE_ADDRESS += members.length - 1;
    if (address === "p31@example.com") expected.SUPPRESSED += 1;
    else if (members.some(member => member.doNotEmail)) expected.OPTED_OUT += 1;
  }
  const expectedEligible = groups.size - expected.SUPPRESSED - expected.OPTED_OUT;
  assert.deepEqual(expected, { NO_EMAIL: 15, INVALID_ADDRESS: 1, DUPLICATE_ADDRESS: 8, OPTED_OUT: 3, SUPPRESSED: 1 });
  assert.equal(expectedEligible, 122);

  const create = (user: any, body: Record<string, unknown>) => as(user, () => campaigns.createCampaign(user, body));
  const smallCampaign = (await create(manager, { name: "Small", subject: "Hello", body: "Hi there", audience: { type: "LEAD_LIST", leadListId: w.smallList }, audiencePolicy: "SNAPSHOT", budgetCredits: 100, purposeKey: "promo" })).campaign;
  const bigCampaign = (await create(manager, { name: "Big", subject: "Hello", body: "Hi there", audience: { type: "LEAD_LIST", leadListId: w.bigList }, audiencePolicy: "SNAPSHOT", purposeKey: "promo",
    abTest: { variants: [{ key: "B", subject: "Hello B", templateId: null, senderIdentityId: null }], testPercent: 20, metric: "CLICKS", windowHours: 24, winnerRule: "MANUAL" } })).campaign;

  const before = await counts(db);
  const asAdmin = await as(admin, () => estimates.estimateCampaign(admin, smallCampaign.id));
  assert.equal(asAdmin.records, 150, `${mode}: exact record count`);
  assert.equal(asAdmin.eligibility.exact, true);
  assert.equal(asAdmin.eligibleEstimate, expectedEligible, `${mode}: eligible equals the independent count`);
  for (const [reason, count] of Object.entries(expected)) assert.equal(asAdmin.eligibility.byReason[reason as keyof typeof asAdmin.eligibility.byReason] ?? 0, count, `${mode}: ${reason}`);
  assert.equal(asAdmin.recipientsToSend, 100, `${mode}: the budget limits the send`);
  assert.deepEqual(asAdmin.problems, ["BUDGET_BELOW_AUDIENCE"]);
  assert.deepEqual(asAdmin.credits, { estimated: 100, perRecipient: 1, firstSend: 100 });
  assert.deepEqual(asAdmin.amount, { minor: "350", currency: "INR", priceVersionId: `smoke-price-${mode}-${hex}`, scope: "PLATFORM" });
  assert.deepEqual(asAdmin.balance, { availableNow: 1000, sufficient: true });
  const asManager = await as(manager, () => estimates.estimateCampaign(manager, smallCampaign.id));
  assert.equal(asManager.amount, null, `${mode}: no amount for a person who isn't a workspace admin`);
  assert.deepEqual(asManager.balance, { availableNow: null, sufficient: true });
  const big = await as(manager, () => estimates.estimateCampaign(manager, bigCampaign.id));
  assert.equal(big.records, 400);
  assert.equal(big.eligibility.exact, false, `${mode}: a larger audience is sampled`);
  assert.equal(big.eligibility.sampledRecords, 200);
  assert.equal(big.eligibleEstimate, 400);
  assert.deepEqual(big.ab, { testRecipients: 80, perVariant: 40, held: 320, testPercent: 20, variants: 2 });
  assert.deepEqual(big.problems, [], `${mode}: 400 credits fit the 1,000 included`);
  assert.doesNotMatch(JSON.stringify([asAdmin, big]), /@example\.(com|org)/i, "no address in an estimate");
  assert.deepEqual(await counts(db), before, `${mode}: the estimate wrote nothing (no version, run, recipient, outbox, credit or audit row)`);

  await assert.rejects(as(approver, () => estimates.estimateCampaign(approver, smallCampaign.id)), (error: any) => error?.code === "FORBIDDEN", `${mode}: approver-only is refused`);
  await assert.rejects(as(otherManager, () => estimates.estimateCampaign(otherManager, smallCampaign.id)), (error: any) => error?.code === "CAMPAIGN_NOT_FOUND", `${mode}: another workspace's campaign is not found`);
  console.log(`${mode}: estimate exact (150 records → ${expectedEligible} eligible, reasons match), scaled (400), budget, amount (admin only), balance, A/B split; nothing written; approver refused; other workspace 404`);

  // WP-3O's schedule model through the WP-3A service.
  const recurrence = { freq: "WEEKLY", time: "10:00", byWeekday: ["MO", "TH"], startDate: "2027-01-04", count: 10 };
  const repeating = (await create(manager, { name: "Weekly", subject: "Hi", body: "Hello", audience: { type: "LEAD_LIST", leadListId: w.smallList }, audiencePolicy: "DYNAMIC", maxRecipients: 1000, purposeKey: "promo",
    scheduleTimezone: "Asia/Kolkata", recurrence, missedRunPolicy: { lateSend: true, lateSendMaxMinutes: 120 }, quietHours: { enabled: true, start: "22:00", end: "08:00" } })).campaign;
  assert.deepEqual(repeating.recurrence, recurrence);
  assert.deepEqual(repeating.missedRunPolicy, { lateSend: true, lateSendMaxMinutes: 120 });
  assert.deepEqual(repeating.quietHours, { enabled: true, start: "22:00", end: "08:00" });
  assert.equal(repeating.scheduledAt, null);
  const submitted = await as(manager, () => campaigns.requestCampaignTransition(manager, repeating.id, { action: "submit", expectedLockVersion: repeating.lockVersion }));
  assert.equal(submitted.campaign.status, "APPROVED", `${mode}: a recurring draft passes WP-3E's validation at submit`);
  const scheduled = await as(manager, () => campaigns.requestCampaignTransition(manager, repeating.id, { action: "schedule", expectedLockVersion: submitted.campaign.lockVersion }));
  assert.equal(scheduled.campaign.status, "SCHEDULED");
  assert.equal(scheduled.campaign.nextOccurrenceAt, "2027-01-04T04:30:00.000Z", `${mode}: nextOccurrenceAt is the first occurrence (Mon 10:00 Kolkata)`);
  const bad = (await create(manager, { name: "Bad rule", subject: "Hi", body: "Hello", audience: { type: "LEAD_LIST", leadListId: w.smallList }, audiencePolicy: "DYNAMIC", maxRecipients: 10, purposeKey: "promo" })).campaign;
  // A rule the strict API schema would refuse, written straight to the row (as an old or tampered draft), is
  // still refused by submit's validation.
  const badLock = (await db.query(`update "MarketingCampaign" set recurrence = '{"freq":"WEEKLY","time":"10:00","startDate":"2027-01-04"}'::jsonb where id = $1 returning "lockVersion"`, [bad.id])).rows[0].lockVersion;
  await assert.rejects(as(manager, () => campaigns.requestCampaignTransition(manager, bad.id, { action: "submit", expectedLockVersion: badLock })),
    (error: any) => error?.code === "VALIDATION_FAILED" && error?.details?.errors?.includes("RECURRENCE_INVALID"), `${mode}: an invalid rule is refused at submit`);
  console.log(`${mode}: recurring weekly campaign saved (late send, quiet hours), submitted, scheduled with nextOccurrenceAt = first occurrence; invalid rule refused (RECURRENCE_INVALID)`);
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

    tree = buildTree("pre");
    const boot = migrate(tree, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-2000)}`);
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    assert.equal(hardened().last, "HARDENED");
    rmSync(tree, { recursive: true, force: true });
    tree = buildTree("all");
    const upgrade = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `P3 chain as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    const applied = upgrade.stdout.split("\n").filter(line => line.startsWith("Applied ")).map(line => line.slice(8));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "the P3 chain keeps the database HARDENED (WP-3O adds no migration)");
    console.log(`P3 chain applied by the non-superuser owner (${applied.length} files: ${applied[0]} … ${applied.at(-1)}), HARDENED; left out: ${[...EXCLUDED].join(", ")}`);
    await withClient(urlFor(null, null, names.db), createRuntimeLogin);

    process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
    assertTarget(process.env.DATABASE_URL);
    process.env.ENFORCE_TENANT_RLS = "false";
    delete process.env.TENANT_DATABASE_URL;
    delete process.env.REDIS_URL;
    const { getPool, getRuntimePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "owner"));
      process.env.TENANT_DATABASE_URL = urlFor(names.runtime, pw.runtime, names.db);
      assertTarget(process.env.TENANT_DATABASE_URL);
      process.env.ENFORCE_TENANT_RLS = "true";
      getRuntimePool().on("error", () => undefined);
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "restricted"));
    } finally {
      await getRuntimePool().end().catch(() => undefined);
      await getPool().end().catch(() => undefined);
    }
    assert.equal(hardened().last, "HARDENED", "HARDENED at the end");
    const digest = createHash("sha256").update(P).digest("hex").slice(0, 8);
    console.log(`PASS (${digest}): P3 chain by the non-superuser owner (HARDENED); in both ENFORCE_TENANT_RLS modes the read-only estimate (exact and scaled eligibility against an independent count, budget, amount for admins only, balance, A/B split, nothing written, approver refused, workspace isolation) and the recurring schedule through the WP-3A service. No secret printed.`);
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
