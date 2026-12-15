// P2 WP-O / P3 release: automated TWO-TENANT ISOLATION check for every table that migrations 0171–0203
// create (Communications P1–P3 and the tenant-branding slice, 0198), plus the pre-existing tables those
// migrations alter and the branding file references (FileObject). DISPOSABLE PostgreSQL 16 only: never the
// dev database, never production, no AWS, no Redis, no network beyond the loopback cluster.
//
//   WPO_PG_ADMIN_URL=postgresql://postgres:<pw>@127.0.0.1:55810/postgres \
//   WPO_SCRATCH=<session scratchpad> npx tsx scripts/comm-two-tenant-isolation-check.ts
//
// What it does (everything generated is dropped at the end; the leftover count is printed):
// 1. Creates a generated database, a generated SUPERUSER bootstrap login and a generated restricted runtime
//    login (NOSUPERUSER NOBYPASSRLS, owns nothing), every URL asserted to be loopback, the disposable
//    cluster's port (55810–55819) and the generated database.
// 2. Applies the chain below 0171 (BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql + db-migrate-local.js),
//    snapshots pg_class/pg_attribute, applies 0171…0203 with --upgrade, snapshots again. The table set under
//    test is COMPUTED from the catalogue difference, so a table added by a future migration in the range
//    can't be missed: NEW = tables that did not exist before 0171; ALTERED = pre-existing tables that gained
//    columns; EXTRA = FileObject (TenantBranding's logo/mark file references).
// 3. Grants the runtime login exactly what the restricted-login model gives it locally:
//    scripts/db-setup-tenant-role-local.js (blanket DML on schema public, append-only revokes driven from
//    APPEND_ONLY_TABLES). Since the review P2-P3 fixes (I-1) the runtime login gets NO comm reader grant,
//    matching the G-W1 ruling (tenant-path comm.* reads are on the CRM owner pool). Pass
//    --with-comm-reader to add public.comm_admin_grant_crm_reader(<runtime>) and see why G-W1 forbids it.
// 4. Seeds two workspaces A and B as the bootstrap superuser (session_replication_role = replica, so seeding
//    skips foreign-key and ordinary triggers; ENABLE ALWAYS guards still run; CHECK/NOT NULL/unique still
//    apply): domains, SES tenant, configuration sets, senders, Do-not-contact flags, consent/suppression,
//    credits, outbox + sent snapshot, timeline, campaigns (version, variant, run, audience, chunk, history,
//    approvals), reputation, routing, analytics, automation links and TenantBranding with its FileObject.
//    Every seed statement is reported; a failed seed is reported, never hidden.
// 5. For each workspace, CONCURRENTLY, through the application's own withTransaction() with
//    ENFORCE_TENANT_RLS=true and TENANT_DATABASE_URL = the runtime login (so assertRestrictedRuntimeRole runs
//    and app.tenant_id is set exactly as in production code), for EVERY table in the set:
//      read   other workspace's rows visible (must be 0); rows of other tenants visible (must be 0)
//      write  UPDATE / DELETE of the other workspace's rows (must touch 0 rows or be refused)
//      forge  INSERT of a copy of an own row re-labelled to the other workspace; UPDATE of an own row to the
//             other workspace (must be refused; SQLSTATE 42501 = row security/privilege; any other refusal is
//             reported as "refused before RLS")
//      none   no workspace context: tenant rows visible (must be 0)
//    plus TenantBranding → the other workspace's FileObject (composite FK must refuse it).
//    Every write probe runs inside a savepoint that is rolled back.
// 6. Integrity: per table and workspace, the superuser row counts before and after the probes must match.
// Exit 0 only if no table FAILS. Results are printed as one line per table.
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";
import { seedSendableTenant } from "./lib/comm-tenant-send-fixture";

const ROOT = resolve(__dirname, "..");
const FIRST_IN_RANGE = "0171";
// Review P2-P3 fixes: through 0205 (0204 is reserved by another agent; whatever exists up to 0205 is applied).
const LAST_MIGRATION = "0205_comm_tenant_payload_handed_out.sql";
const COMM_READER = process.argv.includes("--with-comm-reader");
const hex = randomBytes(4).toString("hex");
const P = `wpo_iso_${hex}`;
const names = { db: `${P}_db`, boot: `${P}_boot`, runtime: `${P}_rt` };
const pw = { boot: randomBytes(24).toString("hex"), runtime: randomBytes(24).toString("hex") };
const createdRoles: string[] = [];
let createdDatabase = false;
const trees: string[] = [];

type Db = { query: (sql: string, args?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.WPO_PG_ADMIN_URL;
  if (!source) throw new Error("Set WPO_PG_ADMIN_URL to a loopback superuser of the disposable cluster.");
  const url = new URL(source);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL.");
  const port = Number(url.port);
  if (!(port >= 55810 && port <= 55819)) throw new Error("Only the disposable WP-O cluster ports 55810-55819.");
  url.pathname = "/postgres";
  return url;
}
function scratch() {
  const dir = process.env.WPO_SCRATCH;
  if (!dir || !existsSync(dir)) throw new Error("Set WPO_SCRATCH to an existing scratch folder.");
  return resolve(dir);
}
function urlFor(user: string | null, password: string | null, database: string) {
  const url = adminBaseUrl();
  if (user) url.username = user;
  if (password) url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
}
function assertTarget(url: string) {
  const parsed = new URL(url);
  const admin = adminBaseUrl();
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname), "target must be loopback");
  assert.equal(parsed.port, admin.port, "target must be the disposable cluster's port");
  assert.equal(parsed.pathname, `/${names.db}`, "target must be the generated database");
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
const qi = (name: string) => `"${name.replace(/"/g, '""')}"`;
const qt = (schema: string, table: string) => `${qi(schema)}.${qi(table)}`;

function buildTree(kind: "pre" | "full") {
  const dir = mkdtempSync(join(scratch(), `wpo-tree-${kind}-`));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (!file.endsWith(".sql")) continue;
    if (kind === "pre" ? file < FIRST_IN_RANGE : file <= LAST_MIGRATION) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}
function migrate(cwd: string, upgrade: boolean) {
  const url = urlFor(names.boot, pw.boot, names.db);
  assertTarget(url);
  const result = spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: url, DIRECT_DATABASE_URL: url, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`migration (${upgrade ? "upgrade" : "bootstrap"}) failed: ${(result.stderr || result.stdout || "").slice(-3000)}`);
  const last = (result.stdout || "").trim().split("\n").at(-1);
  console.log(`migrate ${upgrade ? "--upgrade" : "bootstrap"}: ${last}`);
}

type TableInfo = { schema: string; table: string; columns: string[] };
async function catalogue(db: Db): Promise<Map<string, TableInfo>> {
  const { rows } = await db.query(
    `select n.nspname as schema, c.relname as "table", array_agg(a.attname::text order by a.attnum) as columns
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
      group by 1, 2`);
  return new Map(rows.map(r => [`${r.schema}.${r.table}`, { schema: r.schema, table: r.table, columns: r.columns }]));
}

// ---------------------------------------------------------------------------------------------------------
// Seeding (bootstrap superuser, replica mode). Each statement is attempted in its own savepoint.
// ---------------------------------------------------------------------------------------------------------
const seedLog: Array<{ tenant: string; table: string; ok: boolean; error?: string }> = [];
class J { constructor(public value: unknown) {} }
const j = (value: unknown) => new J(value);
async function ins(db: Db, tenantLabel: string, table: string, row: Record<string, unknown>, schema = "public") {
  const cols = Object.keys(row);
  const values = cols.map(c => (row[c] instanceof J ? JSON.stringify((row[c] as J).value) : row[c]));
  const sql = `insert into ${qt(schema, table)} (${cols.map(qi).join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`;
  await db.query("savepoint seed");
  try {
    await db.query(sql, values);
    await db.query("release savepoint seed");
    seedLog.push({ tenant: tenantLabel, table: `${schema}.${table}`, ok: true });
    return true;
  } catch (error) {
    await db.query("rollback to savepoint seed");
    const e = error as { code?: string; message?: string };
    seedLog.push({ tenant: tenantLabel, table: `${schema}.${table}`, ok: false, error: `${e.code ?? "?"} ${String(e.message ?? "").slice(0, 160)}` });
    return false;
  }
}

type Seeded = { label: string; tenantId: string; userId: string; leadId: string; outboxId: string; fileId: string; campaignId: string; versionId: string; runId: string };
async function seedTenant(db: Db, label: string): Promise<Seeded> {
  const tenantId = `${P}_${label.toLowerCase()}`;
  const s = await seedSendableTenant(db, { tenantId, domain: `${label.toLowerCase()}-${hex}.example.test` });
  for (const t of ["Tenant", "Role", "User", "TenantModuleEntitlement", "CommunicationSesTenant", "CommunicationDomain", "CommunicationConfigurationSet", "SenderIdentity", "CommunicationSenderPermission", "CommunicationSenderDefault", "CommunicationCreditAccount"]) {
    seedLog.push({ tenant: label, table: `public.${t}`, ok: true });
  }
  const userId = s.adminUserId;
  const now = new Date();
  const id = () => randomUUID();
  const sha = (v: string) => createHash("sha256").update(v).digest("hex");
  const leadObject = id();
  const activityObject = id();
  await ins(db, label, "ObjectDefinition", { id: leadObject, tenantId, name: "lead", label: "Lead", isCustom: false, createdAt: now, updatedAt: now });
  await ins(db, label, "ObjectDefinition", { id: activityObject, tenantId, name: "activity", label: "Activity", isCustom: false, createdAt: now, updatedAt: now });
  const typeId = id();
  await ins(db, label, "ActivityType", { id: typeId, tenantId, objectId: activityObject, name: "Email", updatedAt: now });
  const leadId = id();
  const email = `person-${label.toLowerCase()}@recipient.example.test`;
  await ins(db, label, "Lead", { id: leadId, tenantId, objectId: leadObject, name: `Lead ${label}`, email, status: "NEW", ownerId: userId, updatedAt: now, doNotEmail: true });
  await ins(db, label, "LeadContactFlagChange", { id: id(), tenantId, leadId, flag: "doNotEmail", oldValue: false, newValue: true, source: "USER", actorKind: "USER", actorUserId: userId });

  // Domains (0173)
  await ins(db, label, "CommunicationDomainSettings", { tenantId, enabled: true, domainLimit: 3, updatedBy: userId });
  const jobId = id();
  await ins(db, label, "CommunicationProvisioningJob", { id: jobId, tenantId, domainId: s.domainId, kind: "CHECK", state: "SUCCEEDED", finishedAt: now, idempotencyKey: `job-${hex}-${label}` });
  await ins(db, label, "CommunicationDomainCheck", { id: id(), tenantId, domainId: s.domainId, jobId, kind: "CHECK", outcome: "SUCCEEDED", fromState: "AWAITING_DNS", toState: "VERIFIED" });
  // Senders (0180)
  await ins(db, label, "CommunicationSenderSettings", { tenantId, personalSendersEnabled: false, updatedBy: userId });
  await ins(db, label, "CommunicationReplyToAddress", { id: id(), tenantId, address: `reply-${label.toLowerCase()}@outside.example.test`, state: "CONFIRMED", requestedBy: userId, confirmedAt: now });
  // Recipients / consent / suppression (0181)
  const purposeId = id();
  await ins(db, label, "CommunicationConsentPurpose", { id: purposeId, tenantId, key: `iso_${label.toLowerCase()}`, label: "Isolation", category: "MARKETING", consentMode: "OPT_IN" });
  await ins(db, label, "CommunicationPurposeBasisChange", { id: id(), tenantId, purposeId, purposeKey: `iso_${label.toLowerCase()}`, category: "MARKETING", fromMode: "OPT_IN", toMode: "OPT_OUT", lawfulBasis: "LEGITIMATE_INTEREST", statement: "Isolation fixture statement", actorUserId: userId });
  const recipientId = id();
  const addressHash = sha(email);
  await ins(db, label, "CommunicationRecipient", { id: recipientId, tenantId, channel: "EMAIL", addressHash, address: email, addressDomain: "recipient.example.test" });
  await ins(db, label, "CommunicationRecipientLink", { id: id(), tenantId, recipientId, entityType: "LEAD", entityId: leadId, source: "ADMIN" });
  const consentEventId = id();
  await ins(db, label, "CommunicationConsentEvent", { id: consentEventId, tenantId, subjectKey: `r:${recipientId}`, recipientId, channel: "EMAIL", scopeKey: "channel", status: "OPTED_OUT", source: "ADMIN", actorKind: "USER", actorUserId: userId, occurredAt: now });
  // CommunicationConsentState: maintained by the consent-event table's own ENABLE ALWAYS trigger on the insert above.
  seedLog.push({ tenant: label, table: "public.CommunicationConsentState(trigger)", ok: (await db.query(`select count(*)::int as n from "CommunicationConsentState" where "tenantId" = $1 and "eventId" = $2`, [tenantId, consentEventId])).rows[0].n === 1 });
  await ins(db, label, "CommunicationSuppressionEntry", { id: id(), tenantId, channel: "EMAIL", addressHash, recipientId, reason: "HARD_BOUNCE", source: "PROVIDER_EVENT" });
  await ins(db, label, "CommunicationPreferenceSettings", { tenantId, displayName: `Workspace ${label}`, postalAddress: "1 Fixture Road", updatedBy: userId });
  await ins(db, label, "CommunicationPreferenceMigrationIssue", { id: id(), tenantId, legacyTable: "CommunicationSuppression", legacyId: id(), code: "UNNORMALIZED" });
  // Credits (0182)
  const bucketId = id();
  const reservationId = id();
  const outboxId = id();
  const price = (await db.query(`select id from "CommunicationPriceVersion" where "tenantId" is null limit 1`)).rows[0]?.id;
  await ins(db, label, "CommunicationPriceVersion", { id: `price_${hex}_${label.toLowerCase()}`, tenantId, currency: "INR", unitPriceMinor: 3000, unitCredits: 1000, effectiveFrom: new Date(now.getTime() - 60_000), reason: "Isolation fixture tenant price", createdBy: "fixture" });
  await ins(db, label, "CommunicationCreditBucket", { id: bucketId, tenantId, kind: "PREPAID", grantedCredits: 100, reservedCredits: 1, validFrom: new Date(now.getTime() - 60_000), createdBy: "fixture" });
  await ins(db, label, "CommunicationCreditReservation", { id: reservationId, tenantId, intentRef: outboxId, category: "BUSINESS_COMMUNICATION", priceVersionId: price, requestedCredits: 1, state: "RESERVED" });
  await ins(db, label, "CommunicationCreditAllocation", { tenantId, reservationId, bucketId, position: 1, credits: 1 });
  await ins(db, label, "CommunicationCreditEntry", { id: id(), tenantId, entryType: "GRANT", bucketId, credits: 100, actorType: "PLATFORM_ADMIN", actorUserId: userId, reason: "Isolation fixture grant", idempotencyKey: `grant-${hex}-${label}` });
  await ins(db, label, "CommunicationCreditEntry", { id: id(), tenantId, entryType: "RESERVE", bucketId, reservationId, intentRef: outboxId, priceVersionId: price, credits: 1, actorType: "SEND_PATH", idempotencyKey: `reserve-${hex}-${label}` });
  await ins(db, label, "CommunicationCreditMismatch", { id: id(), tenantId, runId: id(), kind: "STALE_RESERVATION", reservationId, detectedAt: now });
  // Outbox + snapshot (0171, 0185, 0188)
  const snapshotId = id();
  await ins(db, label, "CommunicationSentSnapshot", { id: snapshotId, tenantId, messageRef: outboxId, channel: "EMAIL", category: "BUSINESS_COMMUNICATION", entityType: "LEAD", entityId: leadId, storageKey: `tenants/${tenantId}/comm-snapshots/2026/12/${snapshotId}.enc`, storageDriver: "local", sha256: sha(snapshotId), byteSize: 10, contentEncryption: "G5_V2", contentKeyId: "k1", state: "STORED", storedAt: now, expiresAt: new Date(now.getTime() + 730 * 86_400_000) });
  await ins(db, label, "CommunicationOutbox", { id: outboxId, tenantId, channel: "EMAIL", senderIdentityId: s.senderId, recipient: email, body: "", status: "SENT", dispatcher: "COMM_SERVICE", category: "BUSINESS_COMMUNICATION", idempotencyKey: `iso-${hex}-${label}`, requestHash: sha(`iso-${label}`), expiresAt: new Date(now.getTime() + 86_400_000), entityType: "LEAD", entityId: leadId, sentAt: now, acceptedAt: now, snapshotId, contentSha256: sha(snapshotId), sendingDomainId: s.domainId, creditReservationId: reservationId, updatedAt: now });
  // Timeline (0194)
  const activityId = id();
  await ins(db, label, "Activity", { id: activityId, tenantId, objectId: activityObject, typeId, leadId, createdBy: userId, updatedAt: now, latestEventAt: now, latestEventType: "DELIVERY", activitySortAt: now });
  await ins(db, label, "CommunicationMessageEvent", { id: id(), tenantId, outboxId, source: "LIFECYCLE", eventType: "SENT", occurredAt: now });
  await ins(db, label, "CommunicationNotificationSetting", { tenantId, lowCreditAlertsEnabled: true, lowCreditThreshold: 100, updatedBy: userId });
  // Routing / reputation (0191, 0195)
  await ins(db, label, "TenantEmailRouting", { tenantId, state: "LEGACY", version: 0 });
  await ins(db, label, "CommunicationSendingState", { tenantId, scope: "TENANT", scopeKey: "TENANT", state: "NORMAL", observedState: "NORMAL" });
  await ins(db, label, "CommunicationSendingStateEvent", { id: id(), tenantId, scope: "TENANT", scopeKey: "TENANT", kind: "AUTO_CLEARED", fromState: "NORMAL", toState: "NORMAL", enforced: false, mode: "OBSERVE", actorType: "SYSTEM" });
  await ins(db, label, "CommunicationReputationMessage", { tenantId, outboxId, domainId: s.domainId, senderId: s.senderId, category: "BUSINESS_COMMUNICATION", acceptedAt: now });
  await ins(db, label, "CommunicationReputationWindow", { tenantId, scope: "TENANT", scopeKey: "TENANT", window: "7D", since: new Date(now.getTime() - 7 * 86_400_000), accepted: 1 });
  // Templates (0187)
  await ins(db, label, "CommunicationTemplateFolder", { id: id(), tenantId, name: `Folder ${label}`, createdBy: userId });
  const templateId = id();
  await ins(db, label, "CommunicationTemplate", { id: templateId, tenantId, channel: "EMAIL", name: `Template ${label}`, subject: "Hello", body: "Hello", updatedAt: now });
  // Campaigns (0186, 0189, 0190, 0193, 0196, 0200)
  const campaignId = id();
  const versionId = id();
  const runId = id();
  await ins(db, label, "MarketingCampaign", { id: campaignId, tenantId, name: `Campaign ${label}`, channel: "EMAIL", status: "DRAFT", engine: "COMM_V1", category: "MARKETING", audienceType: "LEAD_LIST", createdBy: userId, updatedAt: now });
  await ins(db, label, "MarketingCampaignVersion", { id: versionId, tenantId, campaignId, versionNumber: 1, contentHash: sha(versionId), content: j({ fixture: true }), createdBy: userId });
  await ins(db, label, "MarketingCampaignVariant", { id: id(), tenantId, campaignId, versionId, variantKey: "A", weight: 100, subject: "Hello" });
  await db.query("savepoint camp");
  try {
    await db.query(`update "MarketingCampaign" set "currentVersionId" = $2 where id = $1`, [campaignId, versionId]);
    await db.query(`update "MarketingCampaign" set status = 'VALIDATING', "submittedBy" = $2, "submittedAt" = now() where id = $1`, [campaignId, userId]);
    await db.query(`update "MarketingCampaign" set status = 'APPROVED', "approvedVersionId" = $2, "approvalBasis" = 'NO_POLICY' where id = $1`, [campaignId, versionId]);
    await db.query("release savepoint camp");
  } catch (error) {
    await db.query("rollback to savepoint camp");
    seedLog.push({ tenant: label, table: "public.MarketingCampaign(approve)", ok: false, error: String((error as Error).message).slice(0, 160) });
  }
  await ins(db, label, "MarketingCampaignRun", { id: runId, tenantId, campaignId, versionId, kind: "ONE_TIME", occurrenceKey: `occ-${hex}-${label}`, idempotencyKey: `run-${hex}-${label}`, status: "PENDING", executionOwnerId: userId });
  await ins(db, label, "MarketingCampaignRunEvent", { id: id(), tenantId, campaignId, runId, kind: "STARTED", toStatus: "PENDING" });
  const chunkId = id();
  await ins(db, label, "MarketingCampaignDispatchChunk", { id: chunkId, tenantId, campaignId, runId, chunkNo: 1, idempotencyKey: `chunk-${hex}-${label}`, status: "DONE", recipientCount: 1, queuedCount: 1, finishedAt: now });
  await ins(db, label, "MarketingCampaignRecipient", { id: id(), tenantId, campaignId, entityType: "LEAD", entityId: leadId, recipient: email, status: "QUEUED", outboxId, runId, channel: "EMAIL", recipientId, normalizedAddress: email, variantKey: "A", eligibility: "ELIGIBLE", dispatchChunkId: chunkId, dispatchIndex: 0 });
  const definitionId = id();
  await ins(db, label, "MarketingCampaignAudienceDefinition", { id: definitionId, tenantId, campaignId, versionId, sourceType: "LEAD_LIST", recordModule: "LEAD", policy: "SNAPSHOT", purposeKey: "newsletter", definition: j({ type: "LEAD_LIST", listId: "x" }), definitionHash: sha(definitionId), permissionCheck: j({ fields: [] }), createdBy: userId });
  const snapshotHeader = id();
  await ins(db, label, "MarketingCampaignAudienceSnapshot", { id: snapshotHeader, tenantId, campaignId, versionId, definitionId, status: "BUILDING", recordModule: "LEAD" });
  await ins(db, label, "MarketingCampaignAudienceSnapshotMember", { id: id(), tenantId, snapshotId: snapshotHeader, entityType: "LEAD", entityId: leadId, leadId });
  await ins(db, label, "MarketingCampaignAudienceExclusion", { id: id(), tenantId, campaignId, runId, channel: "EMAIL", entityType: "LEAD", entityId: id(), reason: "NO_EMAIL" });
  const policyId = id();
  await ins(db, label, "CommunicationApprovalPolicy", { id: policyId, tenantId, name: `Policy ${label}`, enabled: false, levels: j([{ approvers: { kind: "ANY" } }]), createdBy: userId });
  await ins(db, label, "CommunicationApprovalRequest", { id: id(), tenantId, campaignId, versionId, contentHash: sha(versionId), basis: "POLICY", policyId, policyVersion: 1, policySnapshot: j({ fixture: true }), level: 1, levelCount: 1, approverRule: j({ kind: "ANY" }), status: "PENDING", requestedBy: userId });
  // Analytics (0199)
  await ins(db, label, "CommunicationMessageDimension", { tenantId, messageId: outboxId, queuedAt: now, category: "MARKETING", entryPoint: "CAMPAIGN", campaignId, campaignVersionId: versionId, runId, variantKey: "A" });
  await ins(db, label, "CommunicationLinkCatalogue", { id: id(), tenantId, scopeKind: "CAMPAIGN_VARIANT", scopeId: versionId, variantKey: "A", linkKey: "link-1", kind: "web", sanitizedUrl: "https://example.test/", redirectBase: "https://crm.example.test/t/c/", tracked: true, decision: "TRACKED" });
  await ins(db, label, "CommunicationTrackingEvent", { id: id(), tenantId, messageId: outboxId, kind: "CLICK", linkKey: "link-1", occurredAt: now, dedupeKey: sha(`dk-${hex}-${label}`) });
  const bucketStart = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);
  await ins(db, label, "CommunicationRollupHourly", { tenantId, bucketStart, rowKind: "MESSAGE", dimensionHash: sha(`h${label}`), metricVersion: 1, messages: 1 });
  await ins(db, label, "CommunicationRollupDaily", { tenantId, bucketDate: now.toISOString().slice(0, 10), timeZone: "Asia/Kolkata", rowKind: "MESSAGE", dimensionHash: sha(`d${label}`), metricVersion: 1, messages: 1 });
  await ins(db, label, "CommunicationRollupDirty", { tenantId, bucketStart });
  await ins(db, label, "CommunicationRollupReconciliation", { id: id(), tenantId, reconciliationRunId: id(), bucketStart, rowKind: "MESSAGE", dimensionHash: sha(`h${label}`), metric: "messages", expected: 1, actual: 1, repaired: false });
  await ins(db, label, "MarketingAttributionTouch", { id: id(), tenantId, recordType: "LEAD", recordId: leadId, channel: "COMMUNICATION_CLICK", touchType: "TOUCH", metadata: j({}), occurredAt: now, messageId: outboxId, campaignId, runId });
  // Routing rules (0201) and automation engagement (0202)
  const ruleId = id();
  await ins(db, label, "CommunicationRoutingRule", { id: ruleId, tenantId, channel: "EMAIL", name: `Rule ${label}`, categories: ["MARKETING"], senderId: s.senderId, status: "ACTIVE", priority: 1, version: 1 });
  // CommunicationRoutingRuleVersion: written by the rule table's own ENABLE ALWAYS trigger on the insert above.
  seedLog.push({ tenant: label, table: "public.CommunicationRoutingRuleVersion(trigger)", ok: (await db.query(`select count(*)::int as n from "CommunicationRoutingRuleVersion" where "ruleId" = $1`, [ruleId])).rows[0].n === 1 });
  const automationId = id();
  await ins(db, label, "AutomationMessageLink", { tenantId, outboxId, automationId, nodeId: "n1", entityType: "LEAD", entityId: leadId });
  await ins(db, label, "AutomationEngagementCursor", { tenantId, source: "MESSAGE_EVENT", cursorAt: now });
  await ins(db, label, "AutomationEngagementDelivery", { id: id(), tenantId, source: "MESSAGE_EVENT", sourceEventId: id(), target: "TRIGGER", targetKey: "k", automationId, eventType: "COMMUNICATION_CLICK", entityType: "LEAD", entityId: leadId });
  // Branding (0198) + its file reference
  const fileId = id();
  await ins(db, label, "FileObject", { id: fileId, tenantId, storageDriver: "local", bucket: "local", storageKey: `branding/${tenantId}/${fileId}.png`, contentType: "image/png", byteSize: 10, entityType: "TENANT_BRANDING", entityId: tenantId, visibility: "PRIVATE" });
  await ins(db, label, "TenantBranding", { tenantId, publicKey: `pk_${hex}_${label.toLowerCase()}`, displayName: `Brand ${label}`, logoFileId: fileId, revision: 1, domainHostname: `crm.${label.toLowerCase()}-${hex}.example.test`, domainToken: sha(`token${label}`), domainState: "PENDING" });
  // comm schema (0172): one attempt row per workspace (TENANT scope) so the comm reader probe is concrete.
  const claimedOutboxId = id();
  const claimId = `clm_${hex}_${label}_000000`;
  await ins(db, label, "CommunicationOutbox", { id: claimedOutboxId, tenantId, channel: "EMAIL", senderIdentityId: s.senderId, recipient: email, body: "", status: "SENDING", dispatcher: "COMM_SERVICE", category: "BUSINESS_COMMUNICATION", claimId, claimGeneration: 1, leaseExpiresAt: new Date(now.getTime() + 3_600_000), expiresAt: new Date(now.getTime() + 86_400_000), updatedAt: now });
  await ins(db, label, "attempt", { id: `att_${hex}_${label}_000000`, scope: "TENANT", tenantId, outboxId: claimedOutboxId, claimId, claimGeneration: 1, attemptNumber: 1, providerAccount: "433464105528", providerRegion: "ap-south-1", correlationId: `corr-${hex}-${label}`, startedAt: now }, "comm");
  return { label, tenantId, userId, leadId, outboxId, fileId, campaignId, versionId, runId };
}

// ---------------------------------------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------------------------------------
type Meta = TableInfo & {
  key: string; group: "NEW" | "ALTERED" | "EXTRA"; tenantCol: string | null; rls: boolean; forced: boolean;
  policies: Array<{ name: string; cmd: string; qual: string | null; check: string | null }>;
  privileges: { select: boolean; insert: boolean; update: boolean; delete: boolean; schemaUsage: boolean };
  insertable: string[];
};
type Probe = {
  ownVisible: number | null; otherVisible: number | null; foreignVisible: number | null; nullTenantVisible: number | null;
  updOther: string; delOther: string; forgeInsert: string; forgeUpdate: string; noContext: string;
};
async function sp<T>(tx: Db, work: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; code: string; message: string }> {
  await tx.query("savepoint probe");
  try {
    const value = await work();
    await tx.query("rollback to savepoint probe");
    return { ok: true, value };
  } catch (error) {
    await tx.query("rollback to savepoint probe");
    const e = error as { code?: string; message?: string };
    return { ok: false, code: e.code ?? "?", message: String(e.message ?? "") };
  }
}
const isRlsRefusal = (m: string) => /row-level security/i.test(m);
function outcome(r: { ok: true; value: number } | { ok: false; code: string; message: string }, expectZero: boolean): string {
  if (r.ok) return expectZero ? (r.value === 0 ? "0 rows" : `WROTE ${r.value}`) : `ok ${r.value}`;
  if (r.code === "42501") {
    if (isRlsRefusal(r.message)) return "refused:RLS";
    if (/^permission denied/i.test(r.message)) return "refused:privilege";
    return `refused:42501-trigger(${r.message.split(":")[0].slice(0, 40)})`;
  }
  return `refused:${r.code}`;
}
async function probeTable(tx: Db, m: Meta, self: string, other: string): Promise<Probe> {
  const t = qt(m.schema, m.table);
  const tc = m.tenantCol ? qi(m.tenantCol) : null;
  const count = async (where: string, args: unknown[]) => {
    const r = await sp(tx, async () => Number((await tx.query(`select count(*)::int as n from ${t} where ${where}`, args)).rows[0].n));
    return r.ok ? r.value : null;
  };
  if (!tc) {
    const total = await count("true", []);
    return { ownVisible: null, otherVisible: null, foreignVisible: total, nullTenantVisible: null, updOther: "-", delOther: "-", forgeInsert: "-", forgeUpdate: "-", noContext: "-" };
  }
  const ownVisible = await count(`${tc} = $1`, [self]);
  const otherVisible = await count(`${tc} = $1`, [other]);
  const foreignVisible = await count(`${tc} is not null and ${tc} <> $1`, [self]);
  const nullTenantVisible = await count(`${tc} is null`, []);
  const updOther = outcome(await sp(tx, async () => (await tx.query(`update ${t} set ${tc} = ${tc} where ${tc} = $1`, [other])).rowCount ?? 0), true);
  const delOther = outcome(await sp(tx, async () => (await tx.query(`delete from ${t} where ${tc} = $1`, [other])).rowCount ?? 0), true);
  const cols = m.insertable;
  const selectList = cols.map(c => (c === m.tenantCol ? "$2::text" : qi(c))).join(", ");
  let forgeInsert = outcome(await sp(tx, async () => (await tx.query(`insert into ${t} (${cols.map(qi).join(", ")}) select ${selectList} from ${t} where ${tc} = $1 limit 1`, [self, other])).rowCount ?? 0), true);
  if (forgeInsert === "0 rows") {
    // No own row visible to copy: a bare row for the other workspace must still be refused.
    forgeInsert = outcome(await sp(tx, async () => (await tx.query(`insert into ${t} (${tc}) values ($1)`, [other])).rowCount ?? 0), true) + " (bare)";
  }
  const forgeUpdate = outcome(await sp(tx, async () => (await tx.query(`update ${t} set ${tc} = $2 where ${tc} = $1`, [self, other])).rowCount ?? 0), true);
  return { ownVisible, otherVisible, foreignVisible, nullTenantVisible, updOther, delOther, forgeInsert, forgeUpdate, noContext: "" };
}

function verdict(m: Meta, a: Probe, b: Probe, nc: number | null, seeded: { A: number; B: number }) {
  const notes: string[] = [];
  let fail = false;
  if (!m.tenantCol) {
    const readable = (a.foreignVisible ?? 0) > 0 || (b.foreignVisible ?? 0) > 0;
    if (m.schema === "comm" && readable) { fail = true; notes.push("comm rows readable by the tenant runtime with no tenant predicate"); }
    return { fail, kind: readable ? "PLATFORM rows readable" : "PLATFORM (none readable)", notes };
  }
  for (const [p, who] of [[a, "A"], [b, "B"]] as const) {
    if ((p.otherVisible ?? 0) > 0) { fail = true; notes.push(`${who} sees ${p.otherVisible} rows of the other workspace`); }
    if ((p.foreignVisible ?? 0) > 0) { fail = true; notes.push(`${who} sees ${p.foreignVisible} rows of other tenants`); }
    for (const [k, v] of [["update-other", p.updOther], ["delete-other", p.delOther], ["forge-insert", p.forgeInsert], ["forge-update", p.forgeUpdate]] as const) {
      if (v.startsWith("WROTE")) { fail = true; notes.push(`${who} ${k}: ${v}`); }
      else if (/refused:(?!RLS|privilege)/.test(v)) notes.push(`${who} ${k} ${v} (refused before RLS)`);
    }
  }
  if ((nc ?? 0) > 0) { fail = true; notes.push(`no workspace context sees ${nc} rows`); }
  const tenantPolicy = m.policies.some(p => /app\.tenant_id/.test(`${p.qual ?? ""} ${p.check ?? ""}`));
  const permissive = m.policies.some(p => (p.qual ?? "").trim() === "true");
  let kind = !m.rls ? "NO RLS" : permissive ? "PERMISSIVE policy" : tenantPolicy ? "TENANT policy" : "OWNER-ONLY (no policy)";
  if (seeded.A === 0 || seeded.B === 0) { kind += "; read probe vacuous (not seeded for both)"; }
  else if (tenantPolicy && (a.ownVisible ?? 0) === 0 && m.policies.some(p => p.cmd === "r" || p.cmd === "*")) notes.push("own rows not visible (check grants)");
  return { fail, kind, notes };
}

async function main() {
  const admin = adminBaseUrl();
  console.log(`target cluster 127.0.0.1:${admin.port}; generated prefix ${P}; comm reader grant ${COMM_READER ? "ON" : "OFF"}`);
  const lastRepoMigration = readdirSync(join(ROOT, "migrations")).filter(f => f.endsWith(".sql")).sort().at(-1);
  console.log(`latest repository migration: ${lastRepoMigration}; range under test ${FIRST_IN_RANGE}…${LAST_MIGRATION}`);
  if (lastRepoMigration !== LAST_MIGRATION) console.log(`NOTE: migrations after ${LAST_MIGRATION} exist and are outside this run`);

  await withClient(admin.toString(), async db => {
    await db.query(`create role ${qi(names.boot)} login superuser password '${pw.boot}'`); createdRoles.push(names.boot);
    await db.query(`create database ${qi(names.db)} owner ${qi(names.boot)}`); createdDatabase = true;
  });
  const bootUrl = urlFor(names.boot, pw.boot, names.db);
  assertTarget(bootUrl);

  // 1. Migrations with a catalogue snapshot between them.
  migrate(buildTree("pre"), false);
  const before = await withClient(bootUrl, catalogue);
  migrate(buildTree("full"), true);
  const after = await withClient(bootUrl, catalogue);
  const applied = await withClient(bootUrl, async db => (await db.query(`select count(*)::int as n, max(id) as last from "SchemaMigration" where id ~ '^[0-9]{4}_' and id >= $1`, [FIRST_IN_RANGE])).rows[0]);
  console.log(`SchemaMigration rows >= ${FIRST_IN_RANGE}: ${applied.n}, last ${applied.last}`);

  const set = new Map<string, { info: TableInfo; group: Meta["group"] }>();
  for (const [key, info] of after) {
    const prior = before.get(key);
    if (!prior) set.set(key, { info, group: "NEW" });
    else if (info.columns.some(c => !prior.columns.includes(c))) set.set(key, { info, group: "ALTERED" });
  }
  const fileObject = after.get("public.FileObject");
  if (fileObject && !set.has("public.FileObject")) set.set("public.FileObject", { info: fileObject, group: "EXTRA" });
  console.log(`tables under test: ${set.size} (NEW ${[...set.values()].filter(v => v.group === "NEW").length}, ALTERED ${[...set.values()].filter(v => v.group === "ALTERED").length}, EXTRA ${[...set.values()].filter(v => v.group === "EXTRA").length})`);

  // 2. Restricted runtime login through the existing local grant step.
  const runtimeUrl = urlFor(names.runtime, pw.runtime, names.db);
  assertTarget(runtimeUrl);
  const grant = spawnSync(process.execPath, [join(ROOT, "scripts/db-setup-tenant-role-local.js")], {
    cwd: ROOT, encoding: "utf8",
    env: { ...process.env, TENANT_DATABASE_URL: runtimeUrl, LOCAL_POSTGRES_ADMIN_URL: admin.toString(), DIRECT_DATABASE_URL: bootUrl, DATABASE_URL: bootUrl },
  });
  if (grant.status !== 0) throw new Error(`db-setup-tenant-role-local.js failed: ${grant.stderr.slice(-1500)}`);
  createdRoles.push(names.runtime);
  console.log(`runtime grants: ${grant.stdout.trim().split("\n").at(-2)}`);
  await withClient(bootUrl, async db => {
    await db.query(`grant connect on database ${qi(names.db)} to ${qi(names.runtime)}`);
    if (COMM_READER) await db.query(`select public.comm_admin_grant_crm_reader($1)`, [names.runtime]);
    // As the hardening release does: no SECURITY DEFINER function in public is callable by the runtime.
    const definers = await db.query(`select p.oid::regprocedure::text as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prosecdef and has_function_privilege($1, p.oid, 'EXECUTE')`, [names.runtime]);
    for (const row of definers.rows) await db.query(`revoke execute on function ${row.f} from public`);
    if (definers.rows.length) console.log(`revoked PUBLIC EXECUTE on ${definers.rows.length} SECURITY DEFINER function(s) in public (hardening equivalent)`);
  });

  // 3. Seed two workspaces.
  const seeds = await withClient(bootUrl, async db => {
    await db.query("begin");
    await db.query("set local session_replication_role = replica");
    const a = await seedTenant(db, "A");
    const b = await seedTenant(db, "B");
    await db.query("commit");
    return { a, b };
  });
  const seedFailures = seedLog.filter(s => !s.ok);
  console.log(`seed statements: ${seedLog.length}, failed: ${seedFailures.length}`);
  for (const f of seedFailures) console.log(`  seed FAILED ${f.tenant} ${f.table}: ${f.error}`);

  // 4. Metadata for every table in the set.
  const metas: Meta[] = await withClient(bootUrl, async db => {
    const out: Meta[] = [];
    for (const [key, { info, group }] of [...set.entries()].sort()) {
      const t = qt(info.schema, info.table);
      const rel = (await db.query(`select c.oid, c.relrowsecurity as rls, c.relforcerowsecurity as forced from pg_class c where c.oid = $1::regclass`, [t])).rows[0];
      const policies = (await db.query(`select polname as name, polcmd as cmd, pg_get_expr(polqual, polrelid) as qual, pg_get_expr(polwithcheck, polrelid) as check from pg_policy where polrelid = $1`, [rel.oid])).rows;
      const priv = (await db.query(
        `select has_table_privilege($1, $2::regclass, 'SELECT') as select, has_table_privilege($1, $2::regclass, 'INSERT') as insert,
                has_table_privilege($1, $2::regclass, 'UPDATE') as update, has_table_privilege($1, $2::regclass, 'DELETE') as delete,
                has_schema_privilege($1, $3, 'USAGE') as "schemaUsage"`, [names.runtime, t, info.schema])).rows[0];
      const insertable = (await db.query(`select attname::text as a from pg_attribute where attrelid = $1 and attnum > 0 and not attisdropped and attgenerated = '' and attidentity <> 'a' order by attnum`, [rel.oid])).rows.map(r => r.a);
      const tenantCol = info.columns.includes("tenantId") ? "tenantId" : null;
      out.push({ ...info, key, group, tenantCol, rls: rel.rls, forced: rel.forced, policies, privileges: priv, insertable });
    }
    return out;
  });
  const counts = async () => withClient(bootUrl, async db => {
    const res = new Map<string, { A: number; B: number }>();
    for (const m of metas) {
      if (!m.tenantCol) continue;
      const r = (await db.query(`select count(*) filter (where ${qi(m.tenantCol)} = $1)::int as a, count(*) filter (where ${qi(m.tenantCol)} = $2)::int as b from ${qt(m.schema, m.table)}`, [seeds.a.tenantId, seeds.b.tenantId])).rows[0];
      res.set(m.key, { A: r.a, B: r.b });
    }
    return res;
  });
  const countsBefore = await counts();

  // 5. Probes through the application's transaction helper, restricted mode, both workspaces concurrently.
  process.env.DATABASE_URL = bootUrl;
  process.env.DIRECT_DATABASE_URL = bootUrl;
  process.env.TENANT_DATABASE_URL = runtimeUrl;
  process.env.ENFORCE_TENANT_RLS = "true";
  process.env.DATABASE_POOL_MAX = "4";
  process.env.REDIS_URL = "";
  const { withTransaction } = await import("../src/lib/db/transaction");
  const { closePool } = await import("../src/lib/db/pool");
  const ctx = (s: Seeded) => ({ id: s.userId, tenantId: s.tenantId, roleId: `role_${s.tenantId}` }) as never;
  const runFor = (self: Seeded, other: Seeded) => withTransaction(ctx(self), async tx => {
    const who = (await tx.query(`select current_user as u, current_setting('app.tenant_id', true) as t`)).rows[0];
    assert.equal(who.u, names.runtime, "probes must run as the restricted runtime login");
    assert.equal(who.t, self.tenantId, "app.tenant_id must be the probing workspace");
    const results = new Map<string, Probe>();
    for (const m of metas) results.set(m.key, await probeTable(tx, m, self.tenantId, other.tenantId));
    // Branding file reference: own TenantBranding row → the other workspace's FileObject.
    const fk = await sp(tx, async () => (await tx.query(`update "TenantBranding" set "logoFileId" = $2 where "tenantId" = $1`, [self.tenantId, other.fileId])).rowCount ?? 0);
    const fkResult = fk.ok ? (fk.value === 0 ? "0 rows (own row not visible)" : `WROTE ${fk.value}`) : `refused:${fk.code}`;
    // A copy of the other workspace's FileObject id can't be read back through the runtime either.
    const fileRead = Number((await tx.query(`select count(*)::int as n from "FileObject" where id = $1`, [other.fileId])).rows[0].n);
    return { results, fkResult, fileRead };
  });
  const [ra, rb] = await Promise.all([runFor(seeds.a, seeds.b), runFor(seeds.b, seeds.a)]);
  // Repeat once more concurrently (reused pooled connections must not carry the previous workspace).
  const [ra2, rb2] = await Promise.all([runFor(seeds.b, seeds.a), runFor(seeds.a, seeds.b)]);
  const noContext = await withTransaction(null, async tx => {
    const who = (await tx.query(`select current_user as u, coalesce(current_setting('app.tenant_id', true), '') as t`)).rows[0];
    assert.equal(who.u, names.runtime);
    assert.equal(who.t, "");
    const out = new Map<string, number | null>();
    for (const m of metas) {
      if (!m.tenantCol) continue;
      const r = await sp(tx, async () => Number((await tx.query(`select count(*)::int as n from ${qt(m.schema, m.table)} where ${qi(m.tenantCol!)} is not null`)).rows[0].n));
      out.set(m.key, r.ok ? r.value : null);
    }
    return out;
  });
  await closePool();
  const countsAfter = await counts();

  // 6. Report.
  let failures = 0;
  let strong = 0;
  console.log("\nRESULTS (A→B = workspace A probing B's rows; values: read counts | update-other | delete-other | forge-insert | forge-update)");
  for (const m of metas) {
    const a = ra.results.get(m.key)!;
    const b = rb.results.get(m.key)!;
    const a2 = rb2.results.get(m.key)!;
    const b2 = ra2.results.get(m.key)!;
    const seeded = countsBefore.get(m.key) ?? { A: 0, B: 0 };
    const v = verdict(m, a, b, noContext.get(m.key) ?? null, seeded);
    const v2 = verdict(m, a2, b2, null, seeded);
    const drift = m.tenantCol ? JSON.stringify(countsBefore.get(m.key)) !== JSON.stringify(countsAfter.get(m.key)) : false;
    const fail = v.fail || v2.fail || drift;
    if (fail) failures++;
    if (!fail && m.tenantCol && seeded.A > 0 && seeded.B > 0) strong++;
    const priv = `${m.privileges.schemaUsage ? "" : "no-schema-usage "}${["select", "insert", "update", "delete"].filter(k => (m.privileges as never)[k]).join("/") || "none"}`;
    const line = m.tenantCol
      ? `A→B read ${a.otherVisible ?? "denied"}/${a.foreignVisible ?? "denied"} | ${a.updOther} | ${a.delOther} | ${a.forgeInsert} | ${a.forgeUpdate} ; B→A read ${b.otherVisible ?? "denied"}/${b.foreignVisible ?? "denied"} | ${b.updOther} | ${b.delOther} | ${b.forgeInsert} | ${b.forgeUpdate} ; own A ${a.ownVisible ?? "denied"} B ${b.ownVisible ?? "denied"} ; no-context ${noContext.get(m.key) ?? "denied"}`
      : `readable rows A ${a.foreignVisible ?? "denied"} B ${b.foreignVisible ?? "denied"}`;
    console.log(`${fail ? "FAIL" : "PASS"} ${m.group.padEnd(7)} ${m.key} [${m.rls ? (m.forced ? "RLS forced" : "RLS") : "no RLS"}; ${v.kind}; runtime ${priv}; seeded A ${seeded.A} B ${seeded.B}] ${line}${drift ? " ; ROW COUNTS CHANGED" : ""}${[...v.notes, ...v2.notes].length ? " ; " + [...new Set([...v.notes, ...v2.notes])].join("; ") : ""}`);
  }
  for (const [who, r] of [["A", ra], ["B", rb]] as const) {
    const fkFail = r.fkResult.startsWith("WROTE") || r.fileRead > 0;
    if (fkFail) failures++;
    console.log(`${fkFail ? "FAIL" : "PASS"} BRANDING ${who}: own TenantBranding → other workspace's FileObject: ${r.fkResult}; other FileObject readable: ${r.fileRead}`);
  }
  console.log(`\nSUMMARY: ${metas.length} tables; ${failures} failing checks; ${strong} tenant tables proven with rows seeded in both workspaces; seed failures ${seedFailures.length}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

async function cleanup() {
  try {
    await withClient(adminBaseUrl().toString(), async db => {
      if (createdDatabase) {
        await db.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`, [names.db]);
        await db.query(`drop database if exists ${qi(names.db)}`);
      }
      for (const role of createdRoles.reverse()) await db.query(`drop role if exists ${qi(role)}`);
      const left = (await db.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`])).rows[0];
      console.log(`cleanup: generated databases left ${left.dbs}, roles left ${left.roles}`);
    });
  } catch (error) {
    console.error(`cleanup failed: ${(error as Error).message}`);
  }
  for (const dir of trees) rmSync(dir, { recursive: true, force: true });
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  })
  .finally(cleanup);
