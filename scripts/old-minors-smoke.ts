/**
 * Local-only real-database check of the old small faults settled on 25 Dec 2026 (backlog P4):
 *   - a built export is downloaded only by someone who may still export it, signed in or by its link;
 *   - a background job acts as a platform admin without two-factor as an ordinary user;
 *   - the signed call-update endpoint leaves off a lead or opportunity id that isn't the workspace's;
 *   - a lead is found by an incoming number through the index of migration 0117;
 *   - a data privacy erasure removes the rows and then the stored files;
 *   - on a merge the "needs review" mark goes with the phone number that is kept;
 *   - a new lead is scored on its stored phone, like every later save.
 *   - a call outcome refuses an activity id that is not this lead's activity in this workspace;
 *   - reactivating a workspace suspended for more than 7 days also cancels the automation steps and
 *     webhook deliveries a worker had started and left.
 * Temporary workspaces, removed afterwards.
 * Run: tsx scripts/old-minors-smoke.ts
 */
import { createRequire } from "module";
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import * as dedupe from "../src/lib/repositories/dedupe-postgres";
import * as leadsRepo from "../src/lib/repositories/leads-postgres";
import * as privacy from "../src/lib/repositories/privacy-postgres";
import { getActingUserById } from "../src/lib/server/acting-user";
import * as exportsLib from "../src/lib/server/exports";
import * as dispositions from "../src/lib/server/dispositions";
import * as callerContext from "../src/lib/server/inbound-caller-context";
import { ingestSignedCallUpdate } from "../src/lib/server/telephony-call-updates";
import { releaseWorkspaceAfterSuspension } from "../src/lib/server/tenant-suspension";
import { findSingleLeadByPhone, LEAD_PHONE_DIGITS_SQL } from "../src/lib/server/telephony-lead-match";
import { readPrivateFile, writePrivateFile } from "../src/lib/storage/file-storage";

// Download links are signed: a value made for this run only.
process.env.FILE_DOWNLOAD_SIGNING_SECRET ||= randomBytes(24).toString("hex");

// Each call as a request makes it: inside the person's workspace (what workspace isolation checks).
const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, () => run(user, ...args));
const getExportDownloadForUser = asRequest(exportsLib.getExportDownloadForUser);
const mintExportDownloadToken = asRequest(exportsLib.mintExportDownloadToken);
const getInboundCallerContextForTenant = asRequest(callerContext.getInboundCallerContextForTenant);
const runPrivacyDeleteForLead = asRequest(privacy.runPrivacyDeleteForLead);
const mergeRecordsForTenant = asRequest(dedupe.mergeRecordsForTenant);
const unmergeForTenant = asRequest(dedupe.unmergeForTenant);
const createLeadForTenant = asRequest(leadsRepo.createLeadForTenant);
const updateLeadForTenant = asRequest(leadsRepo.updateLeadForTenant);
const logCallDispositionForTenant = asRequest(dispositions.logCallDispositionForTenant);

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refused = async (run: () => Promise<unknown>, code: string, label: string) => {
    await assert.rejects(run, (error: unknown) => error instanceof Error && error.message === code, label);
    checks++;
  };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;
  const userIds: string[] = [];
  const row = async (table: string, id: string) => (await q(`select to_jsonb(t) as row from "${table}" t where id::text = $1`, [id])).rows[0]?.row ?? null;
  try {
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Old minors smoke', now())`, [id]);
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', 'ENABLED')`, [randomUUID(), id]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
      for (const name of ["lead", "opportunity", "activity"]) await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [randomUUID(), id, name]);
    }
    const objectId = async (tenant: string, name: string) => (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = $2`, [tenant, name])).rows[0].id as string;
    // A person as the CRM reads them on every request (role, templates, modules).
    const person = async (tenant: string, permissions: Record<string, unknown>) => {
      const roleId = randomUUID(); const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Smoke ${roleId.slice(0, 6)}`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke person', 'x', $4, now())`, [id, tenant, `minors.${id.slice(0, 8)}@smoke.invalid`, roleId]);
      userIds.push(id);
      return id;
    };
    const asNow = async (id: string) => (await getCurrentUserById(id)) as any;
    const adminId = await person(tenantId, { recordAccess: "ALL", modules: { admin: "full" } });
    const repId = await person(tenantId, { recordAccess: "ALL" });
    const strangerId = await person(otherTenantId, { recordAccess: "ALL", modules: { admin: "full" } });
    const admin = await asNow(adminId);
    const lead = async (tenant: string, name: string, phone: string | null, extra: Record<string, unknown> = {}) => {
      const id = randomUUID();
      const parts = phone && /^\+91\d{10}$/.test(phone) ? ["91", phone.slice(3)] : [null, null];
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "phoneReviewReason", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
        [id, tenant, await objectId(tenant, "lead"), name, phone, parts[0], parts[1], extra.phoneReviewReason ?? null]);
      return id;
    };

    // ---- a built export: handed out only to someone who may still export it
    const asha = await lead(tenantId, "Asha Export", "+919811100001");
    const exportId = randomUUID();
    await q(`insert into "ExportRequest" (id, "tenantId", "userId", "moduleName", status) values ($1, $2, $3, 'LEADS', 'QUEUED')`, [exportId, tenantId, repId]);
    const built: any = await runWithTenantContext({ tenantId, userId: repId, roleId: null }, () => exportsLib.processExportRequest(exportId));
    equal(built.status, "COMPLETED", `the leads export is built (${built.error ?? "no error"})`);
    const csv = (await getExportDownloadForUser(await asNow(repId), exportId)).buffer.toString("utf8");
    check(csv.includes("Asha Export"), "its requester downloads it");
    const link = await mintExportDownloadToken(await asNow(repId), exportId);
    check((await exportsLib.getExportDownloadByToken(exportId, link.token)).buffer.toString("utf8").includes("Asha Export"), "and its link works with no one signed in");
    await refused(() => getExportDownloadForUser(admin, exportId), "EXPORT_REQUEST_NOT_FOUND", "someone else's export is not found, even for an admin");

    const repRole = (await q(`select "roleId" from "User" where id = $1`, [repId])).rows[0].roleId;
    await q(`update "Role" set permissions = $2 where id = $1`, [repRole, { recordAccess: "ALL", modules: { leads: "none" } }]);
    await refused(async () => getExportDownloadForUser(await asNow(repId), exportId), "EXPORT_NOT_ALLOWED", "after the role loses Leads, the built file is refused");
    await refused(async () => mintExportDownloadToken(await asNow(repId), exportId), "EXPORT_NOT_ALLOWED", "no new link is made for it");
    await refused(() => exportsLib.getExportDownloadByToken(exportId, link.token), "EXPORT_NOT_ALLOWED", "and the link made earlier stops working");
    await q(`update "Role" set permissions = $2 where id = $1`, [repRole, { recordAccess: "ALL" }]);
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [repId]);
    await refused(() => exportsLib.getExportDownloadByToken(exportId, link.token), "EXPORT_NOT_ALLOWED", "the link also stops when the requester's account is switched off");
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [repId]);
    check((await exportsLib.getExportDownloadByToken(exportId, link.token)).filename.endsWith(".csv"), "with the right and the account back, the link works again");
    const exportFile = (await q(`select fo."storageKey" from "ExportRequest" er join "FileObject" fo on fo.id = er."fileObjectId" where er.id = $1`, [exportId])).rows[0].storageKey as string;

    // ---- a job acts as a platform admin without two-factor as an ordinary user
    delete process.env.ALLOW_PLATFORM_ADMIN_WITHOUT_MFA;
    await q(`insert into "PlatformAdmin" (id, "userId", permissions, "isActive", "updatedAt") values ($1, $2, '{}', true, now())`, [randomUUID(), repId]);
    equal([(await asNow(repId)).isPlatformAdmin, (await getActingUserById(repId) as any).isPlatformAdmin, (await getActingUserById(repId) as any).platformAdminMfaPending], [true, false, true], "a platform admin without two-factor has no platform powers in a job");
    await q(`update "User" set "mfaEnabled" = true where id = $1`, [repId]);
    equal((await getActingUserById(repId) as any).isPlatformAdmin, true, "with two-factor on, they have");
    await q(`delete from "PlatformAdmin" where "userId" = $1`, [repId]);
    await q(`update "User" set "mfaEnabled" = false where id = $1`, [repId]);
    equal([(await getActingUserById(adminId) as any).isTenantAdmin, await getActingUserById(randomUUID())], [true, null], "everyone else is read as before; a missing account is null");

    // ---- a lead is found by an incoming number, through the index
    const ravi = await lead(tenantId, "Ravi Caller", "+919822200002");
    await lead(tenantId, "No Phone", null);
    await lead(otherTenantId, "Other workspace, same number", "+919822200002");
    const found = await runWithTenantContext({ tenantId, userId: adminId, roleId: null }, () => findSingleLeadByPhone(tenantId, "+919822200002"));
    equal(found?.id, ravi, "the one lead with that number in this workspace");
    equal((await getInboundCallerContextForTenant(admin, "098222 00002")).leadMatches.map((match: any) => match.id), [ravi], "the incoming-call popup finds the same lead from the number as dialled");
    equal(await runWithTenantContext({ tenantId, userId: adminId, roleId: null }, () => findSingleLeadByPhone(tenantId, "+919800000000")), null, "a number nobody has matches nothing (a lead without a phone included)");
    const plan = await owner.connect();
    try {
      await plan.query("begin");
      await plan.query("set local enable_seqscan = off");
      const lines = (await plan.query(`explain select id from "Lead" where "tenantId" = $1 and "deletedAt" is null and ${LEAD_PHONE_DIGITS_SQL} = $2`, [tenantId, "919822200002"])).rows.map((line: any) => String(line["QUERY PLAN"])).join("\n");
      if (lines.includes("Lead_dup_phone_idx")) check(true, "the lookup can read the phone index");
      else {
        // For a workspace of three leads the planner may take another index: the table's statistics decide,
        // and other checks running beside this one change them. Then the question is answered without the
        // planner: the lookup's expression and the index's, as PostgreSQL itself writes them out, are the same.
        await plan.query(`create temp table lead_probe (like "Lead") on commit drop`);
        await plan.query(`create index lead_probe_phone on lead_probe ((${LEAD_PHONE_DIGITS_SQL}))`);
        const written = async (index: string) => String((await plan.query(`select pg_get_expr(indexprs, indrelid) as e from pg_index where indexrelid = $1::regclass`, [index])).rows[0]?.e ?? "");
        const [mine, theirs] = [await written("lead_probe_phone"), await written('"Lead_dup_phone_idx"')];
        check(mine.length > 10 && theirs.includes(mine), `the lookup's expression is the phone index's own (lookup: ${mine.slice(0, 120)}; index: ${theirs.slice(0, 120)})`);
      }
      const old = (await plan.query(`explain select id from "Lead" where "tenantId" = $1 and "deletedAt" is null and regexp_replace(coalesce(phone, ''), '\\D', '', 'g') = $2`, [tenantId, "919822200002"])).rows.map((line: any) => String(line["QUERY PLAN"])).join("\n");
      check(!old.includes("Lead_dup_phone_idx"), "the old spelling could not");
    } finally { await plan.query("rollback"); plan.release(); }

    // ---- the signed call-update endpoint: ids that aren't this workspace's records are left off
    const foreignLead = await lead(otherTenantId, "Someone else's lead", "+919833300003");
    const callRow = async (callId: string) => (await q(`select "leadId"::text as "leadId", "opportunityId"::text as "opportunityId" from "TelephonyCallLog" where "tenantId" = $1 and "callId" = $2`, [tenantId, callId])).rows[0];
    const signed = (body: Record<string, unknown>) => runWithTenantContext({ tenantId, userId: adminId, roleId: null }, () => ingestSignedCallUpdate(tenantId, { tenantId, provider: "smokedialler", direction: "OUTBOUND", toNumber: "+919844400004", status: "ringing", ...body }));
    await signed({ callId: "minors-1", leadId: foreignLead, opportunityId: randomUUID() });
    equal(await callRow("minors-1"), { leadId: null, opportunityId: null }, "another workspace's lead and an unknown opportunity are not stored on the call");
    await signed({ callId: "minors-2", leadId: "not-an-id" });
    equal(await callRow("minors-2"), { leadId: null, opportunityId: null }, "an id that is not an id at all is left off, and the call is still logged");
    await signed({ callId: "minors-3", leadId: ravi });
    equal((await callRow("minors-3")).leadId, ravi, "the workspace's own lead is kept");

    // ---- privacy erasure: rows, then the stored files
    const meera = await lead(tenantId, "Meera Erase", "+919855500005");
    const fileKey = `attachments/${tenantId}/${meera}/marksheet.txt`;
    const stored = await writePrivateFile(fileKey, Buffer.from("marksheet"), { bucket: "attachments", contentType: "text/plain" });
    const fileObjectId = randomUUID();
    await q(`insert into "FileObject" (id, "tenantId", "storageDriver", bucket, "storageKey", "originalFilename", "contentType", "entityType", "entityId", visibility, "createdBy", "createdAt", "updatedAt")
             values ($1, $2, $3, $4, $5, 'marksheet.txt', 'text/plain', 'LEAD', $6, 'PRIVATE', $7, now(), now())`, [fileObjectId, tenantId, stored.driver, stored.bucket, stored.storageKey, meera, adminId]);
    equal((await readPrivateFile(stored.storageKey)).toString("utf8"), "marksheet", "the lead's file is in storage");
    const erased = await runPrivacyDeleteForLead(admin, meera);
    equal([erased.status, erased.leadDeleted, erased.deletedCounts.attachments, erased.deletedCounts.storedFilesNotRemoved ?? 0, await row("Lead", meera), await row("FileObject", fileObjectId)], ["COMPLETED", true, 1, 0, null, null], "the erasure removes the lead and the file's row");
    equal(await readPrivateFile(stored.storageKey).then(() => "still there", () => "gone"), "gone", "and then the file itself");
    equal((await readPrivateFile(exportFile)).length > 0, true, "other files of the workspace are untouched");

    // ---- merge: the "needs review" mark goes with the number that is kept
    const good = await lead(tenantId, "Kiran", "+919866600006");
    const undiallable = await lead(tenantId, "Kiran (old)", "555-1234", { phoneReviewReason: "Checked by hand: old landline" });
    const match = async (ids: string[]) => {
      const id = randomUUID();
      await q(`insert into "DedupeMatch" (id, "tenantId", "entityType", "recordIds", "matchedRuleType", status, "createdAt", "updatedAt") values ($1, $2, 'LEAD', $3, 'EMAIL', 'PENDING', now(), now())`, [id, tenantId, ids]);
      return id;
    };
    const phoneOf = async (id: string) => { const lead = await row("Lead", id); return [lead.phone, lead.phoneCountryCode, lead.phoneNational, lead.phoneReviewReason]; };
    const merged: any = await mergeRecordsForTenant(admin, { matchId: await match([good, undiallable]), survivorId: good, keepFrom: { phone: undiallable } });
    equal(await phoneOf(good), ["555-1234", null, null, "Checked by hand: old landline"], "a kept number that can't be dialled brings its review mark");
    equal((await getInboundCallerContextForTenant(admin, "+919866600006")).leadMatches, [], "and the number the lead no longer has finds nothing");
    await unmergeForTenant(admin, merged.mergeAuditId);
    equal(await phoneOf(good), ["+919866600006", "91", "9866600006", null], "undoing the merge gives the good number back, unmarked");
    const flagged = await lead(tenantId, "Divya (old)", "98x-22", { phoneReviewReason: "Needs a country" });
    const clean = await lead(tenantId, "Divya", "+919877700007");
    await mergeRecordsForTenant(admin, { matchId: await match([flagged, clean]), survivorId: flagged, keepFrom: { phone: clean } });
    equal(await phoneOf(flagged), ["+919877700007", "91", "9877700007", null], "a marked lead that takes the good number is no longer marked");

    // ---- a new lead is scored on its stored phone
    await q(`insert into "LeadScoringRule" (id, "tenantId", name, "fieldKey", operator, value, "scoreChange", "isActive", "updatedAt") values ($1, $2, 'Known number', 'phone', 'EQUALS', '+919888800008', 15, true, now())`, [randomUUID(), tenantId]);
    const created: any = await createLeadForTenant(admin, { name: "Scored on create", phone: "098888 00008" });
    equal([created.phone, (await row("Lead", created.id)).score], ["+919888800008", 15], "typed with spaces and a leading 0, it gets the phone rule's score at once");
    await updateLeadForTenant(admin, created.id, { company: "Same score" });
    equal((await row("Lead", created.id)).score, 15, "and the next save does not change it");
    equal((await q(`select count(*)::int as n from "Lead" where "tenantId" = $1`, [otherTenantId])).rows[0].n, 2, "the other workspace's leads were never touched");
    check(strangerId, "another workspace exists throughout");

    // ---- a call outcome: an activity id sent with the request must be this lead's, in this workspace
    const groupId = randomUUID(); const outcomeId = randomUUID();
    await q(`insert into "DispositionGroup" (id, "tenantId", name) values ($1, $2, 'Smoke outcomes')`, [groupId, tenantId]);
    await q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", name, "subOutcomeRequired") values ($1, $2, $3, 'Interested', false)`, [outcomeId, tenantId, groupId]);
    const activity = async (tenant: string, userId: string, leadId: string) => {
      const typeId = randomUUID(); const id = randomUUID();
      await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, $4, now())`, [typeId, tenant, await objectId(tenant, "activity"), `Smoke call ${typeId.slice(0, 6)}`]);
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())`, [id, tenant, await objectId(tenant, "activity"), typeId, leadId, userId]);
      return id;
    };
    const ownActivity = await activity(tenantId, adminId, ravi);
    const otherLeadsActivity = await activity(tenantId, adminId, asha);
    const foreignActivity = await activity(otherTenantId, strangerId, foreignLead);
    const outcomeFor = (activityId: string) => logCallDispositionForTenant(admin, { dispositionOutcomeId: outcomeId, leadId: ravi, activityId });
    await refused(() => outcomeFor(foreignActivity), "DISPOSITION_ACTIVITY_NOT_FOUND", "another workspace's activity is refused on a call outcome");
    await refused(() => outcomeFor(otherLeadsActivity), "DISPOSITION_ACTIVITY_NOT_FOUND", "so is an activity of another lead");
    equal((await q(`select count(*)::int as n from "CallDisposition" where "tenantId" = $1`, [tenantId])).rows[0].n, 0, "and no outcome was saved for either");
    equal(((await outcomeFor(ownActivity)) as any).activityId, ownActivity, "the lead's own activity is kept");

    // ---- reactivation after a long suspension also cancels work a worker started and left
    const automationId = randomUUID();
    await q(`insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "publishedVersion", "updatedAt") values ($1, $2, 'Smoke automation', $3, $4, true, 1, now())`, [automationId, tenantId, { type: "MANUAL" }, { nodes: [], edges: [] }]);
    const step = async (status: string, daysOverdue: number, lease: string | null) => {
      const id = randomUUID();
      await q(`insert into "AutomationQueue" (id, "tenantId", "automationId", "entityType", "entityId", record, "resumeNodeIds", status, "runAt", "leaseExpiresAt", "updatedAt")
               values ($1, $2, $3, 'LEAD', $4, '{}', '[]', $5, now() - make_interval(days => $6::int), ${lease ?? "null"}, now())`, [id, tenantId, automationId, randomUUID(), status, daysOverdue]);
      return id;
    };
    const delivery = async (status: string, daysOverdue: number, lease: string | null) => {
      const id = randomUUID();
      await q(`insert into "WebhookOutbox" (id, "tenantId", "automationId", "targetUrl", "eventType", payload, status, "nextRetryAt", "leaseExpiresAt", "updatedAt")
               values ($1, $2, $3, 'https://example.invalid/hook', 'LEAD_CREATED', '{}', $4, now() - make_interval(days => $5::int), ${lease ?? "null"}, now())`, [id, tenantId, automationId, status, daysOverdue]);
      return id;
    };
    const lapsed = "now() - interval '9 days'"; const live = "now() + interval '5 minutes'";
    const steps = [await step("PENDING", 9, null), await step("RUNNING", 9, lapsed), await step("RUNNING", 9, live), await step("RUNNING", 2, lapsed), await step("COMPLETED", 9, null)];
    const hooks = [await delivery("PENDING", 9, null), await delivery("SENDING", 9, lapsed), await delivery("SENDING", 9, live), await delivery("SENDING", 2, lapsed), await delivery("DELIVERED", 9, null)];
    const released = await releaseWorkspaceAfterSuspension(tenantId, { suspendedAt: new Date(Date.now() - 10 * 86_400_000).toISOString() });
    const statuses = async (table: string, ids: string[]) => Promise.all(ids.map(async (id) => (await row(table, id)).status));
    equal(await statuses("AutomationQueue", steps), ["CANCELLED", "CANCELLED", "RUNNING", "RUNNING", "COMPLETED"], "old steps are cancelled, waiting or left part-way; a live or recent one is not");
    equal(await statuses("WebhookOutbox", hooks), ["CANCELLED", "CANCELLED", "SENDING", "SENDING", "DELIVERED"], "the same for webhook deliveries");
    equal([released.cancelledAutomationStepCount, released.cancelledWebhookCount, (await row("AutomationQueue", steps[1])).leaseExpiresAt], [2, 2, null], "the reactivation counts them and clears the run-out claim");
    equal((await q(`select count(*)::int as n from "AutomationExecution" where "tenantId" = $1 and status = 'CANCELLED' and context->>'queueId' = any($2::text[])`, [tenantId, steps])).rows[0].n, 2, "each cancelled step shows in the automation's run history");

    console.log(`old-minors-smoke: ${checks} checks passed`);
  } finally {
    await q(`delete from "PlatformAdmin" where "userId" = any($1::text[])`, [userIds]).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
