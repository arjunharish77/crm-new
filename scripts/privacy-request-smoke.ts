/**
 * Local-only real-database check of data privacy requests (owner decision 27 Dec 2026: "cover every lead with
 * that email, and show the list before anything is deleted"):
 *   - the list holds the leads with the email (any capitals, spaces around it), those merged into one of them,
 *     and those in the recycle bin; not another email's, not another workspace's;
 *   - it respects record access and hidden fields;
 *   - a deletion needs the confirmed leads; if one appeared or vanished since, nothing at all is deleted;
 *   - it deletes exactly those, with what hangs on them; a lead held by a commission entry is PARTIAL, the
 *     others still go; other people's leads and the other workspace's twin are untouched to the byte;
 *   - an export is one file with every lead;
 *   - "don't contact" outlives the deletion, by address only: the lead's switches go to the lists (email, calls,
 *     SMS, WhatsApp), entries that were there stay, and a lead added again can't be written to or called;
 *   - impersonation is refused.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/privacy-request-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import * as admins from "../src/lib/server/admin-modules";
import * as leadsRepo from "../src/lib/repositories/leads-postgres";
import * as opportunitiesRepo from "../src/lib/repositories/opportunities-postgres";
import * as privacy from "../src/lib/repositories/privacy-postgres";
import * as stagesRepo from "../src/lib/repositories/stages-postgres";
import { isSuppressed } from "../src/lib/server/communications";
import { checkTelephonyComplianceForCall } from "../src/lib/server/telephony-webhook";
import { deletePrivateFile, readPrivateFile } from "../src/lib/storage/file-storage";

const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => run(user, ...args));
const find = asRequest(privacy.findPrivacyLeadsForContact);
const start = asRequest(privacy.createPrivacyRequestForContact);
const createLead = asRequest(leadsRepo.createLeadForTenant);
const mayCall = asRequest((user: any, phone: string, leadId: string) => checkTelephonyComplianceForCall(user.tenantId, phone, { entityType: "LEAD", entityId: leadId }));
const blocked = asRequest((user: any, channel: "EMAIL" | "SMS" | "WHATSAPP", address: string) => isSuppressed(user.tenantId, channel, address));
const history = asRequest(privacy.listPrivacyRequestsForTenant);
const deleteLeads = asRequest(leadsRepo.deleteLeadsForTenant);
const deleteOpportunities = asRequest(opportunitiesRepo.deleteOpportunitiesForTenant);
const createType = asRequest(admins.createOpportunityTypeConfigForTenant);
const listStages = asRequest(stagesRepo.listStagesForType);

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const EMAIL = "demo.student1@example.com";

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, message: string, label: string) => { await assert.rejects(work, (error: Error) => error.message === message, label); checks++; };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;
  const storedFiles: string[] = [];
  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Privacy smoke', now())`, [id]);
    const person = async (tenant: string, recordAccess: "ALL" | "OWN") => {
      const roleId = randomUUID(); const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Smoke ${recordAccess}`, { recordAccess }]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenant, `privacy.${id.slice(0, 8)}@smoke.invalid`, `Smoke ${recordAccess}`, roleId]);
      return { id, tenantId: tenant, isTenantAdmin: true, role: { permissions: { recordAccess } } } as any;
    };
    const admin = await person(tenantId, "ALL");
    const narrow = await person(tenantId, "OWN");
    const stranger = await person(otherTenantId, "ALL");
    const objects: Record<string, Record<string, string>> = {};
    for (const tenant of tenants) {
      objects[tenant] = {};
      for (const [name, label] of [["lead", "Lead"], ["opportunity", "Opportunity"]]) {
        objects[tenant][name] = randomUUID();
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $4, now())`, [objects[tenant][name], tenant, name, label]);
      }
    }
    const type: Record<string, { typeId: string; stageId: string; activityTypeId: string }> = {};
    for (const user of [admin, stranger]) {
      const made = await createType(user, { name: "Smoke type" });
      const activityTypeId = randomUUID();
      await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Smoke visit', now())`, [activityTypeId, user.tenantId, objects[user.tenantId].lead]);
      type[user.tenantId] = { typeId: made.id, stageId: (await listStages(user, made.id))[0].id, activityTypeId };
    }
    let minute = 0;
    const lead = async (user: any, name: string, values: Record<string, unknown> = {}) => {
      const id = randomUUID();
      const all: Record<string, unknown> = { id, tenantId: user.tenantId, objectId: objects[user.tenantId].lead, name, email: EMAIL, ownerId: user.id, createdBy: user.id, createdAt: new Date(Date.UTC(2026, 10, 1, 9, minute++)), updatedAt: new Date(), tags: [], ...values };
      const columns = Object.keys(all);
      await q(`insert into "Lead" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(all));
      return id;
    };
    const opportunity = async (user: any, leadId: string, title = "Smoke deal") => {
      const id = randomUUID(); const { typeId, stageId } = type[user.tenantId];
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, $4, $5, $6, $7, $8, $8, now(), '{}')`, [id, user.tenantId, objects[user.tenantId].opportunity, leadId, typeId, stageId, title, user.id]);
      return id;
    };
    /** Things that hang on a lead (and on its opportunity). */
    const surround = async (user: any, leadId: string, opportunityId: string | null) => {
      const tenant = user.tenantId;
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now())`, [randomUUID(), tenant, objects[tenant].lead, type[tenant].activityTypeId, opportunityId ? null : leadId, opportunityId, user.id]);
      await q(`insert into "Task" (id, "tenantId", title, "ownerId", "leadId") values ($1, $2, 'Call back', $3, $4)`, [randomUUID(), tenant, user.id, leadId]);
      await q(`insert into "Note" (id, "tenantId", "entityType", "entityId", content, "authorId", "updatedAt") values ($1, $2, 'LEAD', $3, 'A note', $4, now())`, [randomUUID(), tenant, leadId, user.id]);
      for (const [entityType, entityId] of [["LEAD", leadId], ["OPPORTUNITY", opportunityId]]) {
        if (entityId) await q(`insert into "EmailLog" (id, "tenantId", "entityType", "entityId", direction, "fromEmail") values ($1, $2, $3, $4, 'OUTBOUND', 'team@example.com')`, [randomUUID(), tenant, entityType, entityId]);
      }
    };
    /** Every row of a workspace that these requests could touch, to compare before and after. */
    const allRows = async (tenant: string, tables = ["Lead", "Opportunity", "Activity", "Task", "Note", "EmailLog", "RecycleBinItem"]) => Object.fromEntries(await Promise.all(tables.map(async (table) =>
      [table, (await q(`select to_jsonb(t) as row from "${table}" t where t."tenantId"::text = $1 order by t.id`, [tenant])).rows.map((r: any) => r.row)])));
    const leadsLeft = async () => (await q(`select name from "Lead" where "tenantId" = $1 order by "createdAt"`, [tenantId])).rows.map((r: any) => r.name);

    // ---- the people: one person four times, someone else, and the twin in another workspace
    const first = await lead(admin, "Demo Student 1", { phone: "+91-9876543210", doNotEmail: true, doNotCall: true }); const firstDeal = await opportunity(admin, first); await surround(admin, first, firstDeal);
    const second = await lead(admin, "Demo Student 1 again", { email: "  Demo.Student1@EXAMPLE.com ", ownerId: narrow.id }); await surround(admin, second, null);
    const merged = await lead(admin, "Merged copy", { email: "demo.student1.old@example.com", mergedIntoId: first, mergedAt: new Date() });
    const binned = await lead(admin, "In the bin", { phone: "+91-9876543211", doNotSms: true, doNotWhatsapp: true }); const binnedDeal = await opportunity(admin, binned, "Deal in the bin"); await surround(admin, binned, binnedDeal);
    await deleteOpportunities(admin, [binnedDeal]);
    equal(await deleteLeads(admin, [binned]), { deleted: 1, failed: [] }, "the lead goes to the bin");
    const other = await lead(admin, "Demo Student 2", { email: "demo.student2@example.com", phone: "+91-9876543219", doNotEmail: true, doNotCall: true }); const otherDeal = await opportunity(admin, other); await surround(admin, other, otherDeal);
    const noEmail = await lead(admin, "No email", { email: null }); await surround(admin, noEmail, null);
    const similar = await lead(admin, "Longer email", { email: `x${EMAIL}` });
    const twin = await lead(stranger, "Demo Student 1", { phone: "+91-9876543210" }); const twinDeal = await opportunity(stranger, twin); await surround(stranger, twin, twinDeal);
    const twinBinned = await lead(stranger, "Twin in the bin"); await deleteLeads(stranger, [twinBinned]);
    // Already on the lists: a STOP reply, a call block that would run out with a typed reason, and someone else's.
    const suppress = (channel: string, address: string, reason: string, expiresAt: Date | null = null) => q(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "expiresAt", "createdAt") values ($1, $2, $3, $4, $5, $6, now())`, [randomUUID(), tenantId, channel, address, reason, expiresAt]);
    await suppress("WHATSAPP", "+919876543210", "STOP reply");
    await suppress("PHONE", "+919876543210", "Demo Student 1 asked at the fair", new Date(Date.now() + 86_400_000));
    await suppress("PHONE", "+919876543218", "Typed for someone else");
    const lists = async (tenant: string) => ({
      phones: (await q(`select channel, address, reason, "expiresAt" from "CommunicationSuppression" where "tenantId" = $1 order by address, channel`, [tenant])).rows.map((r: any) => [r.channel, r.address, r.reason, r.expiresAt]),
      emails: (await q(`select r.address, s.reason, s.source, s.note, s."expiresAt" from "CommunicationSuppressionEntry" s join "CommunicationRecipient" r on r.id = s."recipientId" where s."tenantId" = $1 and s."revokedAt" is null order by 1`, [tenant])).rows.map((r: any) => Object.values(r)),
    });
    const strangerBefore = await allRows(otherTenantId);
    const all = [first, second, merged, binned];

    // ---- step one: the list
    const shown = await find(admin, { contactEmail: ` ${EMAIL.toUpperCase()} ` });
    equal(shown.map((row) => [row.id, row.state, row.opportunities, row.mergedElsewhere]), [[first, "ACTIVE", 1, false], [second, "ACTIVE", 0, false], [merged, "MERGED", 0, false], [binned, "RECYCLE_BIN", 1, false]], "every lead of the person, oldest first, with its opportunities");
    equal([shown[0].name, shown[0].email, shown[0].ownerName, shown[0].createdAt, shown[0].closed], ["Demo Student 1", EMAIL, "Smoke ALL", "2026-11-01T09:00:00.000Z", false], "with name, owner and date");
    equal((await find(admin, { contactEmail: "demo.student1.old@example.com" })).map((row) => [row.id, row.mergedElsewhere]), [[merged, true]], "a merged lead whose own email was asked for says that the other lead isn't covered");
    await refused(find(admin, { contactEmail: "nobody@example.com" }), "NO_MATCHING_RECORD", "an unknown email is said to be unknown");
    await refused(find(admin, { contactEmail: "%" }), "NO_MATCHING_RECORD", "no wildcards");
    const seenByNarrow = await find(narrow, { contactEmail: EMAIL });
    equal(seenByNarrow.map((row) => [row.id, row.closed, row.name]), [[first, true, null], [second, false, "Demo Student 1 again"], [merged, true, null], [binned, false, "In the bin"]], "a lead outside the person's record access is counted, not described");
    const masked = await find({ ...admin, isTenantAdmin: false, permissionTemplates: [{ permissions: { fieldPermissions: { lead: { name: "hidden", email: "hidden", ownerId: "hidden" } } } }] }, { contactEmail: EMAIL });
    equal(masked.map((row) => [row.name, row.email, row.ownerName]), all.map(() => [null, null, null]), "hidden fields stay hidden in the list");

    // ---- step two refuses, and nothing at all changes
    const before = await allRows(tenantId);
    const erase = (leadIds: unknown, user = admin) => start(user, { contactEmail: EMAIL, type: "DELETE", leadIds });
    await refused(erase(undefined), "PRIVACY_LEADS_NOT_CONFIRMED", "no confirmed leads");
    await refused(erase([]), "PRIVACY_LEADS_NOT_CONFIRMED", "none confirmed");
    await refused(erase([first, second]), "PRIVACY_LEADS_CHANGED", "fewer than there are");
    await refused(erase([...all, other]), "PRIVACY_LEADS_CHANGED", "someone else's lead can't be slipped in");
    await refused(erase([first, second, merged, other]), "PRIVACY_LEADS_CHANGED", "nor in place of one of them");
    await refused(erase([...all, twin]), "PRIVACY_LEADS_CHANGED", "nor another workspace's");
    await refused(erase(all, { ...admin, isImpersonating: true }), "IMPERSONATION_BLOCKED:privacy_delete", "not while impersonating");
    const late = await lead(admin, "Arrived meanwhile", { email: "DEMO.STUDENT1@example.com" });
    await refused(erase(all), "PRIVACY_LEADS_CHANGED", "a lead that appeared since stops it");
    await q(`delete from "Lead" where id = $1`, [late]);
    await q(`update "Lead" set email = 'changed@example.com' where id = $1`, [second]);
    await refused(erase(all), "PRIVACY_LEADS_CHANGED", "a lead whose email was corrected since stops it");
    await q(`update "Lead" set email = '  Demo.Student1@EXAMPLE.com ' where id = $1`, [second]);
    const comparable = (rows: any) => JSON.parse(JSON.stringify(rows, (key, value) => (key === "updatedAt" ? undefined : value)));
    equal(comparable(await allRows(tenantId)), comparable(before), "after every refusal all rows are as they were");
    equal((await history(admin)).length, 0, "and no request was written");

    // ---- export: one file, one request
    const exported = await start(admin, { contactEmail: EMAIL, type: "EXPORT", leadIds: all });
    const file = (await q(`select "storageKey" from "FileObject" where "tenantId" = $1 and "entityType" = 'PRIVACY_REQUEST'`, [tenantId])).rows;
    equal([exported.status, file.length, (await history(admin)).length], ["COMPLETED", 1, 1], "one request with one file");
    storedFiles.push(file[0].storageKey);
    const text = (await readPrivateFile(file[0].storageKey)).toString();
    const bundle = JSON.parse(text);
    equal(bundle.leads.map((one: any) => one.lead.id), all, "the file holds every lead");
    equal(bundle.leads.map((one: any) => [one.opportunities.length, one.activities.length, one.notes.length, one.emailLogs.length]), [[1, 1, 1, 2], [0, 1, 1, 1], [0, 0, 0, 0], [0, 1, 0, 2]], "each with what belongs to it, a deleted lead's too");
    equal(bundle.leads[3].recycleBin.map((item: any) => item.name ?? item.recordId).sort(), [binned, binnedDeal].sort(), "and what waits in the bin");
    equal([text.includes("demo.student2@example.com"), text.includes(twin)], [false, false], "nobody else's");

    // ---- the deletion, with one lead held by a commission entry
    const partnerId = admin.id;
    await q(`insert into "CommissionLedger" (id, "tenantId", "partnerId", "opportunityId", "entryType", "commissionAmount") values ($1, $2, $3, $4, 'EARNED', 100)`, [randomUUID(), tenantId, partnerId, firstDeal]);
    const othersOf = (rows: any) => comparable(Object.fromEntries(Object.entries(rows).map(([table, list]) => [table, (list as any[]).filter((row) => [other, otherDeal, noEmail, similar].some((id) => [row.id, row.leadId, row.opportunityId, row.entityId].includes(id)))])));
    const othersBefore = othersOf(await allRows(tenantId));
    const result = await erase([...all].reverse());
    equal(result.status, "PARTIAL", "not everything could go");
    equal(Object.fromEntries(result.leads.map((row) => [row.id, row.status])), { [first]: "PARTIAL", [second]: "COMPLETED", [merged]: "COMPLETED", [binned]: "COMPLETED" }, "told for each lead");
    equal(result.leads.find((row) => row.id === first)?.reason, "The lead and 1 opportunity were kept: commission or other records that must stay are linked to it. The rest was deleted.", "with the reason in words");
    equal(await leadsLeft(), ["Demo Student 1", "Demo Student 2", "No email", "Longer email"], "exactly the confirmed leads went");
    const after = await allRows(tenantId);
    equal(othersOf(after), othersBefore, "other people's records are untouched");
    equal([after.Activity.length, after.Task.length, after.Note.length, after.EmailLog.length, after.RecycleBinItem.length], [2, 2, 2, 3, 0], "what hung on the person's leads is gone, the bin's too");
    equal((await history(admin)).filter((row) => row.requestType === "DELETE").map((row) => row.status).sort(), ["COMPLETED", "COMPLETED", "COMPLETED", "PARTIAL"], "one request for each lead in the history");
    equal((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityType" = 'PRIVACY_REQUEST' and action = 'DELETE'`, [tenantId])).rows[0].n, 4, "and one audit line for each");
    equal(await allRows(otherTenantId), strangerBefore, "the same email in the other workspace: not a byte changed");

    // ---- "don't contact" outlives the deletion, by address only
    equal(await lists(tenantId), {
      phones: [
        ["PHONE", "+919876543210", "Privacy request", null],
        ["WHATSAPP", "+919876543210", "STOP reply", null],
        ["SMS", "+919876543211", "Privacy request", null],
        ["WHATSAPP", "+919876543211", "Privacy request", null],
        ["PHONE", "+919876543218", "Typed for someone else", null],
      ],
      emails: [[EMAIL, "MANUAL", "SYSTEM", "Privacy request", null]],
    }, "the switches of the deleted leads are on the lists, a STOP stays a STOP, the typed reason is gone, nobody else is added");
    const back: any = await createLead(admin, { name: "Imported again", email: EMAIL.toUpperCase(), phone: "9876543211" } as any);
    equal((await q(`select "doNotEmail" from "Lead" where id = $1`, [back.id])).rows[0].doNotEmail, true, "the person added again can't be emailed");
    equal([await blocked(admin, "SMS", "+91-9876543211"), await blocked(admin, "WHATSAPP", "9876543211"), await blocked(admin, "WHATSAPP", "+919876543210"), await blocked(admin, "SMS", "+919876543210")], [true, true, true, false], "nor written to, on the channels that were off");
    equal(await mayCall(admin, "+91 98765 43210", back.id), { allowed: false, reason: "SUPPRESSED" }, "nor called");
    await q(`delete from "Lead" where id = $1`, [back.id]);

    // ---- again: the list is what is left, and an old confirmation doesn't work
    await refused(erase(all), "PRIVACY_LEADS_CHANGED", "the old confirmation is spent");
    equal((await find(admin, { contactEmail: EMAIL })).map((row) => row.id), [first], "only the kept lead is left");

    // ---- the other workspace deletes its own, bin and all, and ours stays
    const oursBefore = await allRows(tenantId);
    const theirs = await start(stranger, { contactEmail: EMAIL, type: "DELETE", leadIds: [twin, twinBinned] });
    equal(theirs.status, "COMPLETED", "everything went there");
    const theirsAfter = await allRows(otherTenantId);
    equal(Object.values(theirsAfter).map((rows) => (rows as any[]).length), [0, 0, 0, 0, 0, 0, 0], "nothing of the person is left there");
    equal(await allRows(tenantId), oursBefore, "and ours is as it was");
    equal(await lists(otherTenantId), { phones: [], emails: [] }, "someone who never asked not to be contacted isn't put on a list");

    console.log(`privacy-request-smoke: ${checks} checks passed`);
  } finally {
    for (const key of storedFiles) await deletePrivateFile(key).catch(() => undefined);
    const direct = await owner.connect();
    try {
      // Commission entries can't be deleted while their trigger is on.
      await direct.query("begin");
      await direct.query("set local session_replication_role = 'replica'");
      await direct.query(`delete from "CommissionLedger" where "tenantId" = any($1::text[])`, [tenants]);
      await direct.query("commit");
    } catch (error) {
      await direct.query("rollback");
      console.error("cleanup of commission entries failed", error);
    } finally {
      direct.release();
    }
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
