// Communications P3 WP-3L: migration 0199, the CRM's own click/open tracking, rollups, backfill,
// reconciliation, attribution, datasets and retention on a generated PostgreSQL 16 database
// (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster; never production, never
// DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55751/postgres PSQL_PATH=... npx tsx scripts/comm-analytics-smoke.ts
//
// 1. The chain below 0199 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH +
//    db-migrate-local.js, DATABASE_URL/DIRECT_DATABASE_URL explicit and asserted), hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0199 is applied by db-migrate-local.js --upgrade as the
//    NON-superuser migration owner. The database stays HARDENED (check-db-roles.sql incl. check 20); a rerun
//    skips 0199; the body re-runs as the owner.
// 2. Database rules as a generated restricted runtime login (NOBYPASSRLS): row security on every new table
//    across two workspaces, the append-only catalogue, immutable dimension snapshots, privileges.
// 3. The CRM service, once with ENFORCE_TENANT_RLS=false and once with =true: real tracking tokens from the
//    delivery pipeline, the redirect route (no open redirect), synthetic sends, clicks (idempotent, scanner,
//    burst), opens and conversions; rollups reconcile with an independent count of the outbox, the events
//    and the credit ledger; replays, backfill and repair; attribution (7 and 30 days, "attributed, not
//    caused"); datasets with permissions and two-workspace isolation; retention.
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
const MIGRATION = "0199_communication_analytics.sql";
// P3 WP-3I's migration, applied after 0199 in the same upgrade (coordinator: "applies 0199 and 0200 in order").
const NEXT_MIGRATION = "0200_communication_campaign_ab_resend.sql";
const hex = randomBytes(4).toString("hex");
const P = `p3l_${hex}`;
const DAY = 86_400_000;
// Final-gate R1 fixture: the synthetic sends are queued 00:00–00:30 in the workspace's zone (Asia/Kolkata, the
// default, +05:30), whatever the wall clock. Their UTC hour (18:00) starts at 23:30 IST the day before, so the
// daily rollup is right only if every local day an hour overlaps is recomputed (it used to pass or fail by
// the time of day the smoke ran).
const IST_OFFSET_MS = 330 * 60_000;
function istEarlyMorning(now: Date, daysAgo: number, minute: number): Date {
  const istDay = Math.floor((now.getTime() + IST_OFFSET_MS) / DAY) - daysAgo;
  return new Date(istDay * DAY - IST_OFFSET_MS + minute * 60_000);
}
const istDate = (at: Date) => new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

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

function buildTree(upgrade: boolean) {
  const dir = mkdtempSync(join(tmpdir(), `comm-p3l-${upgrade ? "up" : "pre"}-`));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (file.endsWith(".sql") && (upgrade ? file <= NEXT_MIGRATION : file < MIGRATION)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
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
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")), lines };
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
  await assert.rejects(promise, (error: unknown) => pattern.test(error instanceof Error ? `${error.message} ${(error as { code?: string }).code ?? ""}` : String(error)), label);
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

const NEW_TABLES = ["CommunicationMessageDimension", "CommunicationLinkCatalogue", "CommunicationTrackingEvent", "CommunicationRollupHourly", "CommunicationRollupDaily", "CommunicationRollupDirty", "CommunicationRollupReconciliation"];

// ---------------------------------------------------------------------------------------------
// Seed: two workspaces, a campaign with a tracked block template, synthetic sends and credits.
// ---------------------------------------------------------------------------------------------
type World = {
  tag: string; a: string; b: string; adminA: string; adminB: string; viewerA: string; approverA: string; roleA: string; roleB: string; roleViewer: string; roleApprover: string; platform: string;
  leads: Record<string, string>; leadB: string; campaign: string; version: string; run: string; template: string; campaignB: string; versionB: string; runB: string; templateB: string;
  msgs: Record<string, string>; msgB: string; msgTx: string; opps: Record<string, string>; t3: Date; t12: Date; now: Date;
};

async function seed(db: Client, tag: string): Promise<World> {
  const { campaignVersionContent, campaignContentHash } = await import("../src/lib/communication-campaigns/version");
  const { renderBlockDocument } = await import("../src/lib/communication-html/render");
  const { parseBlockDocument } = await import("../src/lib/communication-templates/block-document");
  const now = new Date();
  const id = () => randomUUID();
  const w: World = {
    tag, a: `${P}_${tag}_a`, b: `${P}_${tag}_b`, adminA: id(), adminB: id(), viewerA: id(), approverA: id(), roleA: id(), roleB: id(), roleViewer: id(), roleApprover: id(), platform: id(),
    leads: {}, leadB: id(), campaign: id(), version: id(), run: id(), template: id(), campaignB: id(), versionB: id(), runB: id(), templateB: id(),
    msgs: {}, msgB: id(), msgTx: id(), opps: {}, t3: istEarlyMorning(now, 3, 10), t12: istEarlyMorning(now, 12, 25), now,
  };
  await db.query(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, 'Analytics A', 'ACTIVE', now()), ($2, 'Analytics B', 'ACTIVE', now())`, [w.a, w.b]);
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"modules":{"admin":"full"}}', now()), ($3, $4, 'Admin', '{"modules":{"admin":"full"}}', now()),
    ($5, $2, 'Viewer', '{}', now()), ($6, $2, 'Approver', '{"emailCampaignsApprove": true}', now())`, [w.roleA, w.a, w.roleB, w.b, w.roleViewer, w.roleApprover]);
  const platformRole = id();
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
  for (const [user, tenant, role] of [[w.adminA, w.a, w.roleA], [w.adminB, w.b, w.roleB], [w.viewerA, w.a, w.roleViewer], [w.approverA, w.a, w.roleApprover], [w.platform, null, platformRole]] as const) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [user, tenant, `${user}@test.invalid`, role]);
  }
  await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [id(), w.platform]);
  // CRM objects: leads, an opportunity type with an open and a won stage.
  const objects: Record<string, Record<string, string>> = {};
  for (const tenant of [w.a, w.b]) {
    objects[tenant] = {};
    for (const name of ["lead", "opportunity"]) {
      objects[tenant][name] = id();
      await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, now(), now())`, [objects[tenant][name], tenant, name]);
    }
  }
  for (const key of ["L1", "L2", "L3", "L4", "L5", "L6"]) {
    w.leads[key] = id();
    await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "updatedAt") values ($1, $2, $3, $4, 'NEW', $5, now())`, [w.leads[key], w.a, objects[w.a].lead, `Lead ${key}`, w.adminA]);
  }
  await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, status, "updatedAt") values ($1, $2, $3, 'Lead B1', 'NEW', now())`, [w.leadB, w.b, objects[w.b].lead]);
  const oppType = id(), stageNew = id(), stageWon = id();
  await db.query(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [oppType, w.a, objects[w.a].opportunity]);
  await db.query(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $3, $4, 'New', 1, false, false, now()), ($2, $3, $4, 'Won', 2, true, true, now())`, [stageNew, stageWon, w.a, oppType]);

  // A block template (3 tracked buttons + the compliance footer) for each workspace.
  const parsed = parseBlockDocument({ schemaVersion: 1, type: "email", blocks: [
    { type: "button", id: "b1", label: "Sale", href: "https://shop.example.com/sale" },
    { type: "button", id: "b2", label: "Blog", href: "https://shop.example.com/blog" },
    { type: "button", id: "b3", label: "About", href: "https://shop.example.com/about" },
    { type: "footer", id: "f" },
  ] });
  if (!parsed.ok) throw new Error("block document");
  const rendered = renderBlockDocument(parsed.value);
  for (const [tenant, template] of [[w.a, w.template], [w.b, w.templateB]] as const) {
    await db.query(
      `insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "editorType", "designJson", "designSchemaVersion", "htmlBody", "textBody", purpose, "variableSchema", "sanitizerVersion")
       values ($1, $2, 'EMAIL', $3, 'Sale', $4, 'APPROVED', 'blocks', $5::jsonb, 1, $6, $4, 'MARKETING', '[]'::jsonb, $7)`,
      [template, tenant, `Sale ${template.slice(0, 6)}`, rendered.text, JSON.stringify(parsed.value), rendered.html, rendered.sanitizerVersion]);
  }
  // Approved engine campaigns with tracking on and UTM defaults, and one running run each.
  for (const [tenant, campaign, version, run, template, author] of [[w.a, w.campaign, w.version, w.run, w.template, w.adminA], [w.b, w.campaignB, w.versionB, w.runB, w.templateB, w.adminB]] as const) {
    const content = campaignVersionContent({ category: "MARKETING", subject: "Sale", templateId: template, body: "", audienceType: "LEAD_LIST", audienceConfig: { leadListId: "x" }, audiencePolicy: "SNAPSHOT", trackingMode: "ON", utmDefaults: { utm_source: "news", utm_campaign: "diwali" } });
    await db.query(
      `insert into "MarketingCampaign" (id, "tenantId", name, engine, channel, "campaignType", "audienceType", "audienceConfig", "audiencePolicy", subject, body, "createdBy")
       values ($1, $2, $3, 'COMM_V1', 'EMAIL', 'BROADCAST', 'LEAD_LIST', '{"leadListId":"x"}'::jsonb, 'SNAPSHOT', 'Sale', '', $4)`,
      [campaign, tenant, tenant === w.a ? "=HYPERLINK(\"http://evil.example\",\"Diwali\")" : "B campaign", author]);
    await db.query(`insert into "MarketingCampaignVersion" (id, "tenantId", "campaignId", "versionNumber", "contentHash", content, "createdBy") values ($1, $2, $3, 1, $4, $5::jsonb, $6)`,
      [version, tenant, campaign, campaignContentHash(content), JSON.stringify(content), author]);
    await db.query(`insert into "MarketingCampaignVariant" (id, "tenantId", "campaignId", "versionId", "variantKey", weight, subject, "templateId") values ($1, $2, $3, $4, 'A', 100, 'Sale', $5)`, [id(), tenant, campaign, version, template]);
    await db.query(`update "MarketingCampaign" set status = 'VALIDATING', "currentVersionId" = $2, "submittedBy" = $3, "submittedAt" = now() where id = $1`, [campaign, version, author]);
    await db.query(`update "MarketingCampaign" set status = 'APPROVED', "approvedVersionId" = "currentVersionId", "approvedAt" = now(), "approvalBasis" = 'NO_POLICY' where id = $1`, [campaign]);
    await db.query(`update "MarketingCampaign" set status = 'RUNNING' where id = $1`, [campaign]);
    // The run predates its (back-dated) messages, as in real life.
    await db.query(`insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", kind, "occurrenceKey", "idempotencyKey", "executionOwnerId", status, counts, "createdAt")
                    values ($1, $2, $3, $4, 'ONE_TIME', $5, $6, $7, 'DISPATCHING', '{"eligible": 7}'::jsonb, $8)`, [run, tenant, campaign, version, `occ-${run}`, `run-${run}`, author, new Date(w.t12.getTime() - 3_600_000)]);
  }
  // Credits: an account and a price for workspace A.
  const price = `pv_${randomBytes(8).toString("hex")}`;
  await db.query(`insert into "CommunicationCreditAccount" ("tenantId", currency) values ($1, 'INR')`, [w.a]);
  await db.query(`insert into "CommunicationPriceVersion" (id, "tenantId", currency, "unitPriceMinor", "unitCredits", "effectiveFrom", reason, "createdBy") values ($1, $2, 'INR', 3500, 1000, now() - interval '30 days', 'smoke price', 'smoke')`, [price, w.a]);
  // Synthetic sends (campaign run, variant A): m1-m5 three days ago, m6 cancelled, m7 twelve days ago. "entryPoint"
  // stays null: the 0188 check ties it to a full send-intent row (snapshot, sender, domain...), not needed here.
  const plan: Array<[string, string, Date, string, string | null, string]> = [
    ["m1", "L1", w.t3, "SENT", "DELIVERED", "CAPTURED"], ["m2", "L2", w.t3, "SENT", "DELIVERED", "CAPTURED"], ["m3", "L3", w.t3, "SENT", "DELIVERED", "CAPTURED"],
    ["m4", "L4", w.t3, "SENT", "BOUNCED", "CAPTURED"], ["m5", "L5", w.t3, "SENT", "DELIVERED", "CAPTURED"], ["m6", "L6", w.t3, "CANCELLED", null, "RELEASED"],
    ["m7", "L2", w.t12, "SENT", "DELIVERED", "CAPTURED"],
  ];
  for (const [key, lead, at, status, delivery, credit] of plan) {
    const msg = id();
    w.msgs[key] = msg;
    const reservation = `res_${randomBytes(8).toString("hex")}`;
    await db.query(
      `insert into "CommunicationCreditReservation" (id, "tenantId", "intentRef", category, "priceVersionId", "requestedCredits", "capturedCredits", "releasedCredits", state, "finalizedAt")
       values ($1, $2, $3, 'MARKETING', $4, 1, $5, $6, $7, now())`,
      [reservation, w.a, msg, price, credit === "CAPTURED" ? 1 : 0, credit === "RELEASED" ? 1 : 0, credit]);
    await db.query(
      `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, dispatcher, category, status, "acceptedAt", "deliveryState", "createdAt", "updatedAt",
         "templateId", "entityType", "entityId", "campaignRunId", "campaignVariantKey", "creditReservationId")
       values ($1, $2, 'EMAIL', $3, '', 'COMM_SERVICE', 'MARKETING', $4, $5, $6, $7, clock_timestamp(), $8, 'LEAD', $9, $10, 'A', $11)`,
      [msg, w.a, `${key}@example.test`, status, status === "SENT" ? new Date(at.getTime() + 60_000) : null, delivery, at, w.template, w.leads[lead], w.run, reservation]);
  }
  await db.query(
    `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, dispatcher, category, status, "acceptedAt", "deliveryState", "createdAt", "updatedAt", "templateId", "entityType", "entityId", "campaignRunId", "campaignVariantKey")
     values ($1, $2, 'EMAIL', 'b1@example.test', '', 'COMM_SERVICE', 'MARKETING', 'SENT', $3, 'DELIVERED', $4, clock_timestamp(), $5, 'LEAD', $6, $7, 'A')`,
    [w.msgB, w.b, new Date(w.t3.getTime() + 60_000), w.t3, w.templateB, w.leadB, w.runB]);
  await db.query(
    `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, dispatcher, category, status, "acceptedAt", "deliveryState", "createdAt", "updatedAt", "templateId", "entityType", "entityId")
     values ($1, $2, 'EMAIL', 'tx@example.test', '', 'COMM_SERVICE', 'TRANSACTIONAL', 'SENT', $3, 'DELIVERED', $4, clock_timestamp(), $5, 'LEAD', $6)`,
    [w.msgTx, w.a, new Date(w.t3.getTime() + 60_000), w.t3, w.template, w.leads.L5]);
  // Opportunities for conversions.
  for (const [key, lead, stage, amount] of [["O1", "L1", stageWon, 25000], ["O2", "L2", stageNew, 10000], ["O3", "L3", stageWon, 50000]] as const) {
    w.opps[key] = id();
    await db.query(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())`,
      [w.opps[key], w.a, objects[w.a].opportunity, w.leads[lead], oppType, stage, `Deal ${key}`, amount, w.adminA]);
  }
  const t1 = new Date(now.getTime() - DAY);
  // Conversions one day ago: L1 lead converted + O1 won; L2 opportunity created (O2); L3 O3 won; L5 lead converted.
  for (const lead of ["L1", "L5"]) {
    await db.query(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, "createdAt") values ($1, $2, $3, 'UPDATE', 'LEAD', $4, '{"status":"NEW"}', '{"status":"CONVERTED"}', '{"status":{"before":"NEW","after":"CONVERTED"}}', $5)`,
      [id(), w.a, w.adminA, w.leads[lead], t1]);
  }
  for (const opp of ["O1", "O3"]) {
    await db.query(`insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById", "changedAt") values ($1, $2, $3, $4, $5, $6, $7)`, [id(), w.a, w.opps[opp], stageNew, stageWon, w.adminA, t1]);
  }
  await db.query(`insert into "MarketingAttributionTouch" (id, "tenantId", "recordType", "recordId", channel, "touchType", metadata, "occurredAt") values ($1, $2, 'LEAD', $3, 'OTHER', 'CONVERSION', $4::jsonb, $5)`,
    [id(), w.a, w.leads.L2, JSON.stringify({ opportunityId: w.opps.O2 }), t1]);
  return w;
}

// ---------------------------------------------------------------------------------------------
// 2. Database rules as the restricted runtime login.
// ---------------------------------------------------------------------------------------------
async function databaseChecks(db: Client) {
  const w = await seed(db, "sql");
  await db.query(`insert into "CommunicationLinkCatalogue" (id, "tenantId", "scopeKind", "scopeId", "variantKey", "linkKey", kind, label, "sanitizedUrl", "redirectBase", tracked, decision)
                  values ($1, $2, 'TEMPLATE', $3, '-', 'link-1', 'web', 'Sale', 'https://shop.example.com/sale', 'https://shop.example.com/sale', true, 'TRACKED')`, [`lc_${hex}aaaaaaaa`, w.a, w.template]);
  await db.query(`insert into "CommunicationMessageDimension" ("tenantId", "messageId", "queuedAt", category, "variantKey") values ($1, $2, now(), 'MARKETING', 'E'), ($3, $4, now(), 'MARKETING', 'A')`, [w.a, w.msgs.m1, w.b, w.msgB]);
  await rejectsWith(db.query(`insert into "CommunicationMessageDimension" ("tenantId", "messageId", "queuedAt", "variantKey") values ($1, $2, now(), 'F')`, [w.a, w.msgs.m2]), /CommunicationMessageDimension_variantKey_check|check constraint/, "variant keys A-E only (WP-3I's fifth variant accepted)");
  await db.query(`insert into "CommunicationTrackingEvent" (id, "tenantId", "messageId", kind, "linkKey", "occurredAt", "dedupeKey") values ($1, $2, $3, 'CLICK', 'link-1', now(), $4)`, [`te_${hex}bbbbbbbb`, w.a, w.msgs.m1, "a".repeat(64)]);
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    assert.equal((await rt.query("select current_user as u")).rows[0].u, names.runtime);
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [w.b]);
    let sp = 0;
    const refuse = async (sql: string, params: unknown[], pattern: RegExp, label: string) => {
      const name = `s${sp++}`;
      await rt.query(`savepoint ${name}`);
      await rejectsWith(rt.query(sql, params), pattern, label);
      await rt.query(`rollback to savepoint ${name}`);
    };
    for (const table of ["CommunicationLinkCatalogue", "CommunicationTrackingEvent"]) {
      assert.equal((await rt.query(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [w.a])).rows[0].n, 0, `RLS hides workspace A's ${table} from B`);
    }
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationMessageDimension"`)).rows[0].n, 1, "B sees only its own snapshot");
    await refuse(`insert into "CommunicationTrackingEvent" (id, "tenantId", "messageId", kind, "linkKey", "occurredAt", "dedupeKey") values ($1, $2, $3, 'CLICK', 'link-1', now(), $4)`, [`te_${hex}cccccccc`, w.a, w.msgs.m1, "b".repeat(64)], /row-level security/, "B can't write A's events");
    await refuse(`insert into "CommunicationRollupDirty" ("tenantId", "bucketStart") values ($1, date_trunc('hour', now()))`, [w.a], /row-level security/, "B can't mark A's buckets");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationAnalyticsState"`)).rows[0].n, 0, "platform state: the runtime reads nothing");
    await refuse(`update "CommunicationMessageDimension" set "teamId" = 'x' where "tenantId" = $1`, [w.b], /COMM_MESSAGE_DIMENSION_IMMUTABLE/, "snapshots never change");
    await refuse(`insert into "CommunicationTrackingEvent" (id, "tenantId", "messageId", kind, "linkKey", "occurredAt", "dedupeKey", "suspectedAutomated") values ($1, $2, $3, 'CLICK', 'link-1', now(), $4, true)`, [`te_${hex}dddddddd`, w.b, w.msgB, "c".repeat(64)], /reasons_shape/, "a flag needs a reason");
    await refuse(`insert into "CommunicationTrackingEvent" (id, "tenantId", "messageId", kind, "linkKey", "occurredAt", "dedupeKey") values ($1, $2, $3, 'OPEN', 'link-1', now(), $4)`, [`te_${hex}eeeeeeee`, w.b, w.msgB, "d".repeat(64)], /link_shape/, "opens have no link");
    await rt.query("rollback");
  });
  // Owner path (superuser here): the catalogue is append-only; the tracked shape is enforced.
  await rejectsWith(db.query(`update "CommunicationLinkCatalogue" set "redirectBase" = 'https://evil.example/' where "tenantId" = $1`, [w.a]), /COMM_LINK_CATALOGUE_APPEND_ONLY/, "catalogue can't change");
  await rejectsWith(db.query(`delete from "CommunicationLinkCatalogue" where "tenantId" = $1`, [w.a]), /COMM_LINK_CATALOGUE_APPEND_ONLY/, "catalogue can't be deleted");
  await rejectsWith(db.query(`insert into "CommunicationLinkCatalogue" (id, "tenantId", "scopeKind", "scopeId", "variantKey", "linkKey", kind, label, "sanitizedUrl", "redirectBase", tracked, decision)
                  values ($1, $2, 'TEMPLATE', $3, '-', 'link-2', 'unsubscribe', 'U', 'x', 'https://evil.example/', true, 'TRACKED')`, [`lc_${hex}ffffffff`, w.a, w.template]), /tracked_shape/, "an unsubscribe link can never be a redirect target");
  const priv = (table: string, p: string) => db.query(`select has_table_privilege($1, $2, $3) as ok`, [names.app, `public."${table}"`, p]).then(r => r.rows[0].ok as boolean);
  assert.deepEqual([await priv("CommunicationLinkCatalogue", "SELECT"), await priv("CommunicationLinkCatalogue", "INSERT"), await priv("CommunicationLinkCatalogue", "UPDATE"), await priv("CommunicationLinkCatalogue", "DELETE")], [true, true, false, false], "catalogue: SELECT/INSERT only for the app login");
  for (const table of [...NEW_TABLES.filter(t => t !== "CommunicationLinkCatalogue"), "CommunicationAnalyticsState"]) {
    assert.deepEqual([await priv(table, "UPDATE"), await priv(table, "DELETE")], [true, true], `${table}: app DML`);
  }
  for (const table of [...NEW_TABLES, "CommunicationAnalyticsState"]) {
    const rls = (await db.query(`select relrowsecurity, relforcerowsecurity from pg_class where relname = $1`, [table])).rows[0];
    assert.equal(rls.relrowsecurity, true, `${table} has row security`);
    if (table !== "CommunicationAnalyticsState") assert.equal(rls.relforcerowsecurity, true, `${table} forces row security`);
    assert.equal(await db.query(`select has_table_privilege('public', $1, 'SELECT') as ok`, [`public."${table}"`]).then(r => r.rows[0].ok), false, `${table}: nothing for PUBLIC`);
  }
  const fns = (await db.query(`select proname, prosecdef, has_function_privilege('public', oid, 'EXECUTE') as pub from pg_proc where proname in ('comm_link_catalogue_append_only', 'comm_message_dimension_immutable') order by 1`)).rows;
  assert.deepEqual(fns.map(f => [f.proname, f.prosecdef, f.pub]), [["comm_link_catalogue_append_only", false, false], ["comm_message_dimension_immutable", false, false]]);
  console.log("database rules passed (restricted runtime login: RLS forced on every new table across workspaces; append-only catalogue; immutable snapshots; event shape checks; privileges)");
}

// ---------------------------------------------------------------------------------------------
// 3. The service in one ENFORCE_TENANT_RLS mode.
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "owner" | "restricted") {
  const label = mode === "owner" ? "ENFORCE_TENANT_RLS=false" : "ENFORCE_TENANT_RLS=true";
  const w = await seed(db, mode === "owner" ? "own" : "rls");
  const gates = await import("../src/lib/server/comm-gates");
  const tokenLib = await import("../src/lib/server/comm-tracking-token");
  const tracking = await import("../src/lib/server/comm-tracking");
  const rollups = await import("../src/lib/server/comm-analytics-rollups");
  const datasets = await import("../src/lib/server/comm-analytics-datasets");
  const pipeline = await import("../src/lib/communication-html/template-pipeline");
  const clickRoute = await import("../src/app/t/c/[token]/route");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const { analyticsTenantScope } = await import("../src/lib/server/comm-analytics-scope");
  const who = await withTransaction({ id: w.adminB, tenantId: w.b, roleId: w.roleB }, async tx => (await tx.query<{ u: string }>("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "restricted" ? names.runtime : names.app, `${mode}: scoped transactions use the expected login`);
  const platform = { id: w.platform, tenantId: null, isPlatformAdmin: true };
  for (const tenant of [w.a, w.b]) {
    for (const key of ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_WORKFLOW", "COMMUNICATIONS_EMAIL_API", "COMMUNICATIONS_EMAIL_CAMPAIGNS"]) {
      await gates.setCommunicationFeatureForPlatform(platform, tenant, { featureKey: key, status: "ENABLED", reason: "P3L smoke" });
    }
  }
  process.env.COMM_CLICK_TRACKING = "on";

  // --- Real tokens from the delivery pipeline (WP-3C hook), per message.
  const templateRow = (await db.query(`select "editorType", "htmlBody", "textBody" from "CommunicationTemplate" where id = $1`, [w.template])).rows[0];
  const templateHtml = pipeline.templateHtmlForDelivery(templateRow)!;
  const system = { "system.unsubscribe_url": "https://crm.example/api/public/comm/unsubscribe/x", "system.preference_url": "https://crm.example/preferences/x", "system.postal_address": "1 Road" };
  // Tokens are minted when the message is written (its send time), as the send path does.
  const tokensFor = (tenantId: string, messageId: string, purpose = "MARKETING", mintedAt: Date = w.t3) => {
    const hook = tokenLib.buildClickTrackingHook({ tenantId, messageId, baseUrl: "https://crm.example", now: mintedAt });
    const sent = pipeline.prepareEmailForDelivery({ templateHtml, textBody: templateRow.textBody, subject: "Sale", purpose, tracking: true, utm: { utm_source: "news", utm_campaign: "diwali" }, variables: [], values: {}, mode: "send", system, clickTracking: hook });
    const clicks = [...sent.html.matchAll(/href="https:\/\/crm\.example\/t\/c\/([^"]+)"/g)].map(m => m[1]);
    const open = sent.html.match(/src="https:\/\/crm\.example\/t\/o\/([^"]+)"/)?.[1] ?? null;
    return { sent, clicks, open };
  };
  const t1 = tokensFor(w.a, w.msgs.m1);
  assert.equal(t1.clicks.length, 3, "three tracked buttons rewritten");
  assert.ok(t1.open, "open pixel added");
  assert.ok(t1.sent.html.includes('href="https://crm.example/api/public/comm/unsubscribe/x"') && t1.sent.html.includes('href="https://crm.example/preferences/x"'), "unsubscribe and preference links never rewritten");
  assert.equal(t1.sent.linkPlan.clickRewrite, "REDIRECT");
  for (const id of [w.a, w.msgs.m1, "shop.example.com"]) assert.ok(!t1.clicks.join(" ").includes(id), "no id or URL in clear in the tokens");
  const tx = tokensFor(w.a, w.msgTx, "TRANSACTIONAL");
  assert.equal(tx.clicks.length + (tx.open ? 1 : 0), 0, "transactional mail is never rewritten");

  // --- Synthetic clicks and opens through the service with explicit times (idempotent; scanner; burst).
  const browser = { method: "GET", userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Safari/605.1.15", ip: "203.0.113.10" };
  const at = (base: Date, seconds: number) => new Date(base.getTime() + seconds * 1000);
  const d2 = new Date(w.now.getTime() - 2 * DAY);
  const r1 = await tracking.recordClick(t1.clicks[0], browser, d2);
  assert.deepEqual(r1, { outcome: "REDIRECT", destination: "https://shop.example.com/sale?utm_source=news&utm_campaign=diwali", recorded: true, suspectedAutomated: false }, `${label}: human click redirected to the catalogued destination`);
  assert.equal((await tracking.recordClick(t1.clicks[0], browser, at(d2, 3))).outcome, "REDIRECT");
  assert.equal((await tracking.recordClick(t1.clicks[0], browser, at(d2, 3))) && (await db.query(`select count(*)::int as n from "CommunicationTrackingEvent" where "messageId" = $1`, [w.msgs.m1])).rows[0].n, 1, "repeats within the window are one event");
  await tracking.recordClick(t1.clicks[1], browser, at(d2, 60));
  const t2 = tokensFor(w.a, w.msgs.m2);
  const scanner = await tracking.recordClick(t2.clicks[0], { method: "GET", userAgent: "Mozilla/5.0 (compatible; Proofpoint URL Defense)", ip: "198.51.100.1" }, d2);
  assert.equal(scanner.outcome === "REDIRECT" && scanner.suspectedAutomated, true, "scanner redirected but flagged");
  const t3 = tokensFor(w.a, w.msgs.m3);
  for (let i = 0; i < 3; i += 1) await tracking.recordClick(t3.clicks[i], { ...browser, ip: "198.51.100.2" }, at(d2, i));
  const t7 = tokensFor(w.a, w.msgs.m7, "MARKETING", w.t12);
  await tracking.recordClick(t7.clicks[0], browser, new Date(w.now.getTime() - 10 * DAY));
  assert.equal((await tracking.recordOpen(t1.open!, browser, d2)).outcome, "RECORDED");
  assert.equal((await tracking.recordOpen(t1.open!, browser, at(d2, 20))).outcome, "DUPLICATE", "an open repeat in the same minute is one event");
  assert.equal((await tracking.recordOpen(t2.open!, { method: "GET", userAgent: "Mozilla/5.0 (via ggpht.com GoogleImageProxy)", ip: "66.249.1.1" }, d2)).outcome, "RECORDED");
  const burst = (await db.query(`select bool_and("suspectedAutomated" and 'LINK_BURST' = any("automationReasons")) as ok, count(*)::int as n from "CommunicationTrackingEvent" where "messageId" = $1`, [w.msgs.m3])).rows[0];
  assert.deepEqual(burst, { ok: true, n: 3 }, `${label}: a three-link burst is flagged whole`);
  const touches = (await db.query(`select "recordId", "campaignId", "runId", metadata->>'linkKey' as link from "MarketingAttributionTouch" where "tenantId" = $1 and channel = 'COMMUNICATION_CLICK' order by "occurredAt"`, [w.a])).rows;
  assert.deepEqual(touches, [
    { recordId: w.leads.L2, campaignId: w.campaign, runId: w.run, link: "link-1" },
    { recordId: w.leads.L1, campaignId: w.campaign, runId: w.run, link: "link-1" },
    { recordId: w.leads.L1, campaignId: w.campaign, runId: w.run, link: "link-2" },
  ], "touches only for human-like clicks (the scanner and the burst wrote none)");
  const timeline = (await db.query(`select "eventType", count(*)::int as n, bool_and("inboxId" in (select id from "CommunicationTrackingEvent")) as keyed from "CommunicationMessageEvent" where "tenantId" = $1 and source = 'PROVIDER' group by 1 order by 1`, [w.a])).rows;
  assert.deepEqual(timeline, [{ eventType: "CLICK", n: 7, keyed: true }, { eventType: "OPEN", n: 2, keyed: true }], `${label}: every tracking event is a PROVIDER OPEN/CLICK row in the message timeline (WP-3I reads them)`);
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationLinkCatalogue" where "tenantId" = $1 and "scopeKind" = 'CAMPAIGN_VARIANT' and "scopeId" = $2`, [w.a, w.version])).rows[0].n, 5, "catalogue built once for the campaign variant (3 buttons + unsubscribe + preference)");

  // --- The public route: redirect, and no open redirect even with a valid key.
  const tb = tokensFor(w.b, w.msgB);
  const call = (token: string, method = "GET") => clickRoute[method === "HEAD" ? "HEAD" : "GET"](new Request(`https://crm.example/t/c/${token}`, { method, headers: { "user-agent": browser.userAgent } }), { params: Promise.resolve({ token }) });
  const ok = await call(tb.clicks[2]);
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get("location"), "https://shop.example.com/about?utm_source=news&utm_campaign=diwali", `${label}: route redirects to exactly the catalogued URL`);
  const forged = [
    tokenLib.mintClickToken({ tenantId: w.b, messageId: w.msgB, linkKey: "link-3", destination: "https://evil.example/about" }),
    tokenLib.mintClickToken({ tenantId: w.b, messageId: w.msgB, linkKey: "link-4", destination: "https://shop.example.com/sale" }),
    tokenLib.mintClickToken({ tenantId: w.b, messageId: w.msgs.m1, linkKey: "link-1", destination: "https://shop.example.com/sale" }),
    tokenLib.mintClickToken({ tenantId: w.a, messageId: w.msgTx, linkKey: "link-1", destination: "https://shop.example.com/sale" }),
    `${tb.clicks[0].slice(0, -3)}AAA`,
  ];
  for (const token of forged) {
    const res = await call(token);
    assert.equal(res.status, 404, `${label}: forged/foreign token refused`);
    assert.equal(res.headers.get("location"), null, "never a redirect");
  }
  const head = await call(tb.clicks[0], "HEAD");
  assert.equal(head.status, 302);
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationTrackingEvent" where "tenantId" = $1`, [w.b])).rows[0].n, 1, "B: one event (HEAD and forged tokens recorded nothing)");

  // --- Rollups: the incremental job.
  const run1 = await rollups.processCommunicationAnalytics({ limit: 5000, maxBuckets: 500, timeBudgetMs: 60_000 });
  assert.equal(run1.failed, 0, `${label}: no bucket failed`);
  const dims = (await db.query(`select count(*)::int as n, count(*) filter (where "clickTracking")::int as tracked, count(distinct "ownerUserId")::int as owners from "CommunicationMessageDimension" where "tenantId" = $1`, [w.a])).rows[0];
  assert.deepEqual(dims, { n: 8, tracked: 7, owners: 1 }, "dimension snapshot per message (the transactional one untracked)");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationRollupDirty" where "tenantId" in ($1, $2)`, [w.a, w.b])).rows[0].n, 0, "no bucket left dirty");

  type Totals = Record<string, number>;
  const sumRollups = async (table: "CommunicationRollupHourly" | "CommunicationRollupDaily", rowKind = "MESSAGE", campaignId = w.campaign): Promise<Totals> =>
    (await db.query(`select ${["messages", "accepted", "delivered", "bounced", "cancelled", "deliveredClickTracked", "opensTotal", "opensUnique", "clicksTotal", "clicksUnique", "clicksHumanTotal", "clicksHumanUnique", "clicksAutomated", "creditsCaptured", "creditsReleased"].map(k => `coalesce(sum("${k}"), 0)::int as "${k}"`).join(", ")}
      from "${table}" where "tenantId" = $1 and "rowKind" = $2 and "campaignId" = $3`, [w.a, rowKind, campaignId])).rows[0];
  // Independent expectation straight from the outbox, the raw events and the credit ledger.
  const independent: Totals = (await db.query(
    `select count(*)::int as messages, count(o."acceptedAt")::int as accepted,
            count(*) filter (where o."deliveryState" in ('DELIVERED', 'COMPLAINED'))::int as delivered,
            count(*) filter (where o."deliveryState" = 'BOUNCED')::int as bounced, count(*) filter (where o.status = 'CANCELLED')::int as cancelled,
            count(*) filter (where o."deliveryState" in ('DELIVERED', 'COMPLAINED'))::int as "deliveredClickTracked",
            (select count(*) from "CommunicationTrackingEvent" e where e."tenantId" = $1 and e.kind = 'OPEN' and e."messageId" in (select id from "CommunicationOutbox" where "campaignRunId" = $2))::int as "opensTotal",
            (select count(distinct e."messageId") from "CommunicationTrackingEvent" e where e."tenantId" = $1 and e.kind = 'OPEN' and e."messageId" in (select id from "CommunicationOutbox" where "campaignRunId" = $2))::int as "opensUnique",
            (select count(*) from "CommunicationTrackingEvent" e where e."tenantId" = $1 and e.kind = 'CLICK' and e."messageId" in (select id from "CommunicationOutbox" where "campaignRunId" = $2))::int as "clicksTotal",
            (select count(distinct e."messageId") from "CommunicationTrackingEvent" e where e."tenantId" = $1 and e.kind = 'CLICK' and e."messageId" in (select id from "CommunicationOutbox" where "campaignRunId" = $2))::int as "clicksUnique",
            (select count(*) from "CommunicationTrackingEvent" e where e."tenantId" = $1 and e.kind = 'CLICK' and not e."suspectedAutomated" and e."messageId" in (select id from "CommunicationOutbox" where "campaignRunId" = $2))::int as "clicksHumanTotal",
            (select count(distinct e."messageId") from "CommunicationTrackingEvent" e where e."tenantId" = $1 and e.kind = 'CLICK' and not e."suspectedAutomated" and e."messageId" in (select id from "CommunicationOutbox" where "campaignRunId" = $2))::int as "clicksHumanUnique",
            (select count(*) from "CommunicationTrackingEvent" e where e."tenantId" = $1 and e.kind = 'CLICK' and e."suspectedAutomated" and e."messageId" in (select id from "CommunicationOutbox" where "campaignRunId" = $2))::int as "clicksAutomated",
            (select coalesce(sum(r."capturedCredits"), 0) from "CommunicationCreditReservation" r where r."tenantId" = $1 and r."intentRef" in (select id from "CommunicationOutbox" where "campaignRunId" = $2))::int as "creditsCaptured",
            (select coalesce(sum(r."releasedCredits"), 0) from "CommunicationCreditReservation" r where r."tenantId" = $1 and r."intentRef" in (select id from "CommunicationOutbox" where "campaignRunId" = $2))::int as "creditsReleased"
       from "CommunicationOutbox" o where o."tenantId" = $1 and o."campaignRunId" = $2`, [w.a, w.run])).rows[0];
  assert.deepEqual(independent, { messages: 7, accepted: 6, delivered: 5, bounced: 1, cancelled: 1, deliveredClickTracked: 5, opensTotal: 2, opensUnique: 2, clicksTotal: 7, clicksUnique: 4, clicksHumanTotal: 3, clicksHumanUnique: 2, clicksAutomated: 4, creditsCaptured: 6, creditsReleased: 1 }, "the synthetic world is as planned");
  assert.deepEqual(await sumRollups("CommunicationRollupHourly"), independent, `${label}: hourly rollups reconcile with the outbox, the events and the ledger`);
  assert.deepEqual(await sumRollups("CommunicationRollupDaily"), independent, `${label}: daily rollups (workspace time zone) reconcile too`);
  const links = (await db.query(`select "linkKey", sum("clicksTotal")::int as total, sum("clicksUnique")::int as uniq, sum("clicksHumanUnique")::int as human from "CommunicationRollupDaily" where "tenantId" = $1 and "rowKind" = 'LINK' group by 1 order by 1`, [w.a])).rows;
  assert.deepEqual(links, [{ linkKey: "link-1", total: 4, uniq: 4, human: 2 }, { linkKey: "link-2", total: 2, uniq: 2, human: 1 }, { linkKey: "link-3", total: 1, uniq: 1, human: 0 }], "link rollups");
  const snapshot = async () => (await db.query(`select "bucketStart", "rowKind", "dimensionHash", messages, delivered, "clicksTotal", "clicksUnique", "creditsCaptured" from "CommunicationRollupHourly" where "tenantId" = $1 order by 1, 2, 3`, [w.a])).rows;
  const baseline = await snapshot();

  // Replays: the job again, the same click again, every bucket marked again — nothing changes.
  await rollups.processCommunicationAnalytics({ limit: 5000 });
  await tracking.recordClick(t1.clicks[0], browser, d2);
  await db.query(`insert into "CommunicationRollupDirty" ("tenantId", "bucketStart") select distinct "tenantId", "bucketStart" from "CommunicationRollupHourly" where "tenantId" = $1 on conflict do nothing`, [w.a]);
  await rollups.processDirtyBuckets({});
  assert.deepEqual(await snapshot(), baseline, `${label}: replays and re-marks change nothing (idempotent)`);

  // Every message changed at one moment (one statement), more than fit in a batch: the job still gets past them.
  await db.query(`update "CommunicationOutbox" set "updatedAt" = date_trunc('milliseconds', clock_timestamp()) + interval '321 microseconds' where "tenantId" = $1`, [w.a]);
  let rounds = 0;
  while ((await rollups.markChangedMessages({ limit: 2 })).scanned === 2) assert.ok(++rounds < 20, `${label}: the job reads the same messages for ever`);
  assert.ok(rounds >= 3, `${label}: several batches were needed`);
  await rollups.processDirtyBuckets({});
  assert.deepEqual(await snapshot(), baseline, `${label}: and the numbers stay the same`);

  // Backfill: wipe the workspace's rollups and dimension snapshots, rebuild.
  await db.query(`delete from "CommunicationRollupHourly" where "tenantId" = $1`, [w.a]);
  await db.query(`delete from "CommunicationRollupDaily" where "tenantId" = $1`, [w.a]);
  const filled = await rollups.backfillCommunicationRollups({ from: new Date(w.now.getTime() - 30 * DAY), to: new Date(w.now.getTime() + 3_600_000), tenantId: w.a });
  assert.equal(filled.failed, 0);
  assert.deepEqual(await snapshot(), baseline, `${label}: backfill rebuilds exactly the same buckets`);
  assert.deepEqual(await sumRollups("CommunicationRollupDaily"), independent, "daily rebuilt too");

  // Reconciliation: a tampered bucket is found, recorded and repaired; a clean run finds nothing.
  const victim = (await db.query(`select "bucketStart", "dimensionHash" from "CommunicationRollupHourly" where "tenantId" = $1 and "rowKind" = 'MESSAGE' and delivered > 0 limit 1`, [w.a])).rows[0];
  await db.query(`update "CommunicationRollupHourly" set delivered = delivered - 1, "clicksTotal" = "clicksTotal" + 5 where "tenantId" = $1 and "bucketStart" = $2 and "dimensionHash" = $3`, [w.a, victim.bucketStart, victim.dimensionHash]);
  const rec = await rollups.reconcileCommunicationRollups({ days: 30, tenantId: w.a });
  assert.equal(rec.mismatches, 2, `${label}: two metrics mismatched`);
  assert.equal(rec.repaired, 1);
  assert.deepEqual((await db.query(`select metric, expected - actual as delta, repaired from "CommunicationRollupReconciliation" where "reconciliationRunId" = $1 order by metric`, [rec.runId])).rows.map(r => [r.metric, Number(r.delta), r.repaired]), [["clicksTotal", -5, true], ["delivered", 1, true]]);
  assert.deepEqual(await snapshot(), baseline, "repaired");
  assert.equal((await rollups.reconcileCommunicationRollups({ days: 30, tenantId: w.a })).mismatches, 0, "a clean reconciliation finds nothing");
  // Final-gate R1: the sends sit at 00:10 and 00:25 IST, inside the 18:00 UTC hour of the day before.
  assert.equal(new Date(w.t3).getUTCHours(), 18, "fixture: t3 is in an hour that straddles IST midnight");
  assert.deepEqual((await db.query(`select to_char("bucketDate", 'YYYY-MM-DD') as day, sum(messages)::int as n from "CommunicationRollupDaily" where "tenantId" = $1 and "rowKind" = 'MESSAGE' and "campaignId" = $2 group by 1 order by 1`, [w.a, w.campaign])).rows,
    [{ day: istDate(w.t12), n: 1 }, { day: istDate(w.t3), n: 6 }], `${label}: 00:00–00:30 IST sends are counted on their own IST day`);
  // Daily rows are reconciled too: drop the IST day of the t3 sends; reconciliation finds and repairs it.
  await db.query(`delete from "CommunicationRollupDaily" where "tenantId" = $1 and "bucketDate" = $2::date`, [w.a, istDate(w.t3)]);
  const recDaily = await rollups.reconcileCommunicationRollups({ days: 30, tenantId: w.a });
  assert.ok(recDaily.mismatches > 0 && recDaily.repaired >= 1 && recDaily.failed === 0, `${label}: a missing daily bucket is found and repaired`);
  assert.ok((await db.query(`select bool_and(metric like 'daily.%') as ok from "CommunicationRollupReconciliation" where "reconciliationRunId" = $1`, [recDaily.runId])).rows[0].ok, "recorded as daily mismatches");
  assert.deepEqual(await sumRollups("CommunicationRollupDaily"), independent, `${label}: daily repaired`);
  assert.equal((await rollups.reconcileCommunicationRollups({ days: 30, tenantId: w.a })).mismatches, 0, "clean again");

  // Datasets: permissions, isolation, values, N/A, attribution labels.
  const adminA = { id: w.adminA, tenantId: w.a, roleId: w.roleA, isTenantAdmin: true };
  const range = { from: new Date(w.now.getTime() - 30 * DAY).toISOString().slice(0, 10), to: new Date(w.now.getTime() + DAY).toISOString().slice(0, 10) };
  const summary = await datasets.getAnalyticsDataset(adminA, "comm_campaign_summary", range);
  assert.equal(summary.rows.length, 1);
  assert.deepEqual(
    { ...Object.fromEntries(["campaignId", "messages", "accepted", "delivered", "bounced", "notSent", "clicksUnique", "clicksHumanUnique", "opensUnique", "creditsCaptured", "attributedConversions", "deliveryRate", "clickRate", "humanClickRate", "openRateEstimate"].map(k => [k, summary.rows[0][k]])) },
    { campaignId: w.campaign, messages: 7, accepted: 6, delivered: 5, bounced: 1, notSent: 1, clicksUnique: 4, clicksHumanUnique: 2, opensUnique: 2, creditsCaptured: 6, attributedConversions: 2, deliveryRate: 0.8333, clickRate: 0.8, humanClickRate: 0.4, openRateEstimate: 0.4 },
    `${label}: summary dataset`);
  assert.equal(summary.meta.attribution?.label, "Attributed, not caused");
  const attribution7 = await datasets.getAnalyticsDataset(adminA, "comm_campaign_attribution", range);
  assert.deepEqual(attribution7.rows.map(r => [r.linkKey, r.conversions, r.leadsConverted, r.opportunitiesWon, r.opportunitiesCreated, r.attributedValue]), [["link-2", 2, 1, 1, 0, 25000]],
    `${label}: 7 days: L1's conversion and won deal credited to its last human click; scanner/burst/old clicks and unclicked leads never`);
  assert.match(String(attribution7.rows[0].model), /^Last campaign email clicked in the 7 days before$/);
  // WP-3I: per-variant tallies of the run now carry attributed conversions (and opens/clicks from the timeline).
  const followups = await import("../src/lib/server/communication-campaign-followups");
  const tallies = await analyticsTenantScope(w.a, t => followups.loadVariantTallies(t, w.a, w.run, ["A"], new Date()));
  assert.deepEqual(tallies.map(x => [x.key, x.dispatched, x.delivered, x.uniqueOpens, x.uniqueClicks, x.conversions]), [["A", 6, 5, 2, 4, 2]], `${label}: loadVariantTallies: timeline opens/clicks and 2 attributed conversions`);
  const attribution30 = await datasets.getAnalyticsDataset(adminA, "comm_campaign_attribution", { ...range, windowDays: "30" });
  assert.equal(attribution30.rows.reduce((s, r) => s + Number(r.conversions), 0), 3, "30 days: L2's opportunity (clicked 9 days before) is credited too");
  const linksDs = await datasets.getAnalyticsDataset(adminA, "comm_campaign_links", range);
  assert.deepEqual(linksDs.rows.map(r => [r.linkKey, r.label, r.url, r.clicksTotal, r.clicksHumanUnique]), [
    ["link-1", "Sale", "https://shop.example.com/sale?utm_campaign&utm_source", 4, 2], ["link-2", "Blog", "https://shop.example.com/blog?utm_campaign&utm_source", 2, 1], ["link-3", "About", "https://shop.example.com/about?utm_campaign&utm_source", 1, 0]],
    "links dataset: labels and sanitized URLs from the catalogue, never query values");
  const runs = await datasets.getAnalyticsDataset(adminA, "comm_campaign_runs", range);
  assert.deepEqual([runs.rows[0].eligible, runs.rows[0].held, runs.rows[0].dispatched, runs.rows[0].accepted, runs.rows[0].runKind, runs.rows[0].parentRunId], [7, 0, 7, 6, "ONE_TIME", null], "runs: eligible, held, dispatched and accepted as separate denominators; kind and parent");
  const variants = await datasets.getAnalyticsDataset(adminA, "comm_campaign_variants", range);
  assert.deepEqual(variants.rows.map(r => [r.runId, r.variantKey, r.comparison, r.messages, r.attributedConversions]), [[w.run, "A", "Single variant", 7, 2]], "variants dataset: per run and variant");
  const financial = await datasets.getAnalyticsDataset(adminA, "comm_campaign_financial", range);
  assert.deepEqual(financial.rows.map(r => [r.currency, r.creditsCaptured, r.creditsReleased, r.amountCapturedMinor]), [["INR", 6, 1, 21]], "financial: from the ledger (6 credits at 3500 per 1000 = 21 paise, estimate)");
  const csv = (await import("../src/lib/communication-analytics/metrics")).datasetCsv(summary.columns, summary.rows, summary.meta.caveats);
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil.example"",""Diwali"")"`) && !/(^|,)"=/m.test(csv), "CSV neutralises the campaign name's formula");
  // Permissions.
  await rejectsWith(datasets.getAnalyticsDataset({ id: w.viewerA, tenantId: w.a, roleId: w.roleViewer, role: { permissions: {} } }, "comm_campaign_summary", range), /FORBIDDEN/, "no campaign right: refused");
  const approver = { id: w.approverA, tenantId: w.a, roleId: w.roleApprover, role: { permissions: { emailCampaignsApprove: true } } };
  assert.equal((await datasets.getAnalyticsDataset(approver, "comm_campaign_summary", range)).rows.length, 1, "the Approve right reads campaign analytics");
  await rejectsWith(datasets.getAnalyticsDataset(approver, "comm_campaign_financial", range), /FORBIDDEN/, "financial needs a Tenant Admin");
  // Isolation: B sees only its own campaign; A's campaign id under B's session returns nothing.
  const adminB = { id: w.adminB, tenantId: w.b, roleId: w.roleB, isTenantAdmin: true };
  const bSummary = await datasets.getAnalyticsDataset(adminB, "comm_campaign_summary", range);
  assert.deepEqual(bSummary.rows.map(r => r.campaignId), [w.campaignB], `${label}: workspace B sees only its campaign`);
  assert.equal((await datasets.getAnalyticsDataset(adminB, "comm_campaign_summary", { ...range, campaignId: w.campaign })).rows.length, 0, "A's campaign id under B: nothing");
  assert.equal((await datasets.getAnalyticsDataset(adminB, "comm_campaign_attribution", range)).rows.length, 0, "no cross-workspace attribution");
  const crossRead = await analyticsTenantScope(w.b, async t => (await t.query<{ n: number }>(`select count(*)::int as n from "CommunicationTrackingEvent" where "tenantId" = $1`, [w.a])).rows[0].n);
  assert.equal(crossRead, mode === "restricted" ? 0 : 7 + 2, `${label}: ${mode === "restricted" ? "RLS hides A's events from B's scope" : "owner pool reads all; every query filters by tenant"}`);

  // Retention: an event older than 90 days and a rollup older than 2 years go; everything recent stays.
  const eventsBefore = (await db.query(`select count(*)::int as n from "CommunicationTrackingEvent" where "tenantId" = $1`, [w.a])).rows[0].n;
  await db.query(`insert into "CommunicationTrackingEvent" (id, "tenantId", "messageId", kind, "linkKey", "occurredAt", "dedupeKey", "createdAt") values ($1, $2, $3, 'CLICK', 'link-1', now() - interval '100 days', $4, now() - interval '100 days')`,
    [`te_old_${hex}${mode}`, w.a, w.msgs.m5, randomBytes(32).toString("hex")]);
  await db.query(`insert into "CommunicationRollupHourly" ("tenantId", "bucketStart", "rowKind", "dimensionHash", "metricVersion", messages) values ($1, date_trunc('hour', (now() - interval '800 days') at time zone 'UTC') at time zone 'UTC', 'MESSAGE', $2, 1, 1)`, [w.a, "e".repeat(64)]);
  const kept = await rollups.processCommunicationAnalyticsRetention({});
  assert.ok(kept.trackingEvents >= 1 && kept.hourly >= 1, `${label}: retention removed the old raw event and the old aggregate`);
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationTrackingEvent" where "tenantId" = $1`, [w.a])).rows[0].n, eventsBefore, "recent events kept");
  assert.deepEqual(await snapshot(), baseline, "recent aggregates kept");
  delete process.env.COMM_CLICK_TRACKING;
  console.log(`service checks passed (${mode === "owner" ? "ENFORCE_TENANT_RLS=false, owner pool" : "ENFORCE_TENANT_RLS=true, restricted runtime pool"})`);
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
    assert.equal(hardened().last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");

    rmSync(tree, { recursive: true, force: true });
    tree = buildTree(true);
    const upgrade = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0199 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    assert.match(upgrade.stdout, new RegExp(`^Applied ${NEXT_MIGRATION}$`, "m"), "0200 (WP-3I) applied in the same upgrade");
    assert.ok(upgrade.stdout.indexOf(`Applied ${MIGRATION}`) < upgrade.stdout.indexOf(`Applied ${NEXT_MIGRATION}`), "0199 applied before 0200");
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0199 keeps the database HARDENED");
    assert.ok(after.lines.some(line => line.startsWith("ok") && line.includes("owner keeps SELECT and UPDATE")), "check 20 ok");
    assert.ok(after.lines.some(line => line.startsWith("ok") && line.includes("no UPDATE/DELETE on append-only tables")), "check 15 ok (catalogue append-only)");
    const again = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    assert.match(again.stdout, new RegExp(`^Skipped ${NEXT_MIGRATION}$`, "m"));
    assert.equal(hardened().last, "HARDENED", "still HARDENED after the rerun");
    console.log("migrations 0199 then 0200: applied by the non-superuser owner, HARDENED kept (check-db-roles.sql incl. checks 14/15/20), rerun skipped");

    await withClient(urlFor(null, null, names.db), async db => {
      for (const table of [...NEW_TABLES, "CommunicationAnalyticsState"]) {
        assert.equal((await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = $1`, [table])).rows[0].o, names.owner, `${table} owned by the migration owner`);
      }
      const body = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8");
      await db.query("begin");
      await db.query(`set local role "${names.owner}"`);
      await db.query(body);
      await db.query("rollback");
      console.log("0199 body re-runs as the owner (idempotent)");
      await createRuntimeLogin(db);
      await databaseChecks(db);
    });

    process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
    assertTarget(process.env.DATABASE_URL);
    process.env.ENFORCE_TENANT_RLS = "false";
    process.env.JWT_SECRET = randomBytes(32).toString("hex");
    delete process.env.SECRET_KEYRING_FILE;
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
    console.log("PASS: 0199 applied by the non-superuser owner after hardening (HARDENED incl. check 20, rerun skipped, body re-runnable); database rules as a restricted login; tracking tokens from the delivery pipeline (marketing only, never unsubscribe/preference/transactional); redirect route with no open redirect; idempotent clicks/opens with scanner and burst flags; rollups reconcile with an independent count of outbox, events and ledger; replays, backfill and repair; attribution 7/30 days labelled attributed, not caused; datasets with permissions and two-workspace isolation; retention; both ENFORCE_TENANT_RLS modes. No secret printed.");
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
