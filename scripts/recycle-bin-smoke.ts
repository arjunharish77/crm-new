/**
 * Local-only real-database check of the recycle bin (owner decision 23 Dec 2026, migration 0211):
 *   - deleting leads and opportunities puts them in the bin; a lead that opportunities hang on stays,
 *     with its reason, and doesn't stop the others;
 *   - a record's tasks and notes go to the bin with it and come back with it (owner, 25 Dec 2026): checklist,
 *     subtasks, what waits for what, the outcome of a call that made the task; another lead's are untouched;
 *   - restoring brings back the same record under the same id: its fields, list membership, stage
 *     history, closing date, custom field values, and the links from activities;
 *   - what is gone in the meantime (owner's team, a list) is left out instead of failing;
 *   - an opportunity waits for its lead; a duplicate rule that blocks still blocks;
 *   - "Delete for good" and the 30-day job remove the leftovers too; another workspace sees nothing;
 *   - a data privacy erasure takes the lead's deleted opportunities out of the bin;
 *   - the foreign keys still have the shape recycle-bin.ts relies on.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/recycle-bin-smoke.ts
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
import * as recycleBin from "../src/lib/server/recycle-bin";

// Each call as a request makes it: inside the person's workspace (what workspace isolation checks).
const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => run(user, ...args));
const createOpportunityTypeConfigForTenant = asRequest(admins.createOpportunityTypeConfigForTenant);
const deleteLeadsForTenant = asRequest(leadsRepo.deleteLeadsForTenant);
const deleteOpportunitiesForTenant = asRequest(opportunitiesRepo.deleteOpportunitiesForTenant);
const runPrivacyDeleteForLead = asRequest(privacy.runPrivacyDeleteForLead);
const listStagesForType = asRequest(stagesRepo.listStagesForType);
const emptyFromRecycleBin = asRequest(recycleBin.emptyFromRecycleBin);
const listRecycleBinForTenant = asRequest(recycleBin.listRecycleBinForTenant);
const restoreFromRecycleBin = asRequest(recycleBin.restoreFromRecycleBin);
const { purgeExpiredRecycleBin } = recycleBin;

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
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;
  const row = async (table: string, id: string) => (await q(`select to_jsonb(t) as row from "${table}" t where id::text = $1`, [id])).rows[0]?.row ?? null;
  try {
    // ---- the shape recycle-bin.ts relies on
    const keys = (await q(`select con.conrelid::regclass::text as child, con.confrelid::regclass::text as parent, cardinality(con.conkey) as columns, con.confdeltype as action
      from pg_constraint con where con.contype = 'f' and con.confrelid in ('"Lead"'::regclass, '"Opportunity"'::regclass)`)).rows;
    check(keys.length > 10 && keys.every((key: any) => key.columns === 1), "every foreign key to a lead or opportunity is on one column");
    const cascading = [...new Set(keys.filter((key: any) => key.action === "c").map((key: any) => key.child))];
    const nested = (await q(`select con.conrelid::regclass::text as child, con.confrelid::regclass::text as parent from pg_constraint con where con.contype = 'f' and con.confdeltype in ('c', 'n', 'd') and con.confrelid::regclass::text = any($1::text[])`, [cascading])).rows;
    // A table that also points at the record itself is copied through that link, after its parent ("FirstCallOffer" after "FirstCall").
    equal(nested.filter((key: any) => !(cascading.includes(key.child) && key.parent < key.child)), [], "nothing hangs on the rows that are deleted along with a record (it would not be in the copy)");

    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Recycle bin smoke', now())`, [id]);
    const person = async (tenant: string, recordAccess: "ALL" | "OWN") => {
      const roleId = randomUUID(); const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Smoke ${recordAccess}`, { recordAccess }]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenant, `bin.${id.slice(0, 8)}@smoke.invalid`, `Smoke ${recordAccess}`, roleId]);
      return { id, tenantId: tenant, isTenantAdmin: recordAccess === "ALL", role: { permissions: { recordAccess } } } as any;
    };
    const admin = await person(tenantId, "ALL");
    const rep = await person(tenantId, "OWN");
    const stranger = await person(otherTenantId, "ALL");
    for (const [name, label] of [["lead", "Lead"], ["opportunity", "Opportunity"]]) await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $4, now())`, [randomUUID(), tenantId, name, label]);
    const objectId = async (name: string) => (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = $2`, [tenantId, name])).rows[0].id as string;
    const type = await createOpportunityTypeConfigForTenant(admin, { name: "Smoke type" });
    const stages = await listStagesForType(admin, type.id);
    const closed = stages.find((stage: any) => stage.isClosed) ?? stages[stages.length - 1];
    const [leadObject, opportunityObject] = [await objectId("lead"), await objectId("opportunity")];
    const lead = async (name: string, values: Record<string, unknown> = {}) => {
      const id = randomUUID();
      const all: Record<string, unknown> = { id, tenantId, objectId: leadObject, name, ownerId: admin.id, createdBy: admin.id, updatedAt: "2026-11-02T03:04:05.678901Z", createdAt: "2026-11-01T03:04:05.123456Z", tags: ["scholarship", "o'brien \"x\""], ...values };
      const columns = Object.keys(all);
      await q(`insert into "Lead" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(all));
      return id;
    };
    const opportunity = async (title: string, leadId: string, stageId = stages[0].id) => {
      const id = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, $4, $5, $6, $7, 12345.67, $8, $8, now(), '{}')`, [id, tenantId, opportunityObject, leadId, type.id, stageId, title, admin.id]);
      return id;
    };
    const bin = async (user = admin, input = {}) => listRecycleBinForTenant(user, input);
    const entryOf = async (recordId: string) => (await bin(admin, { limit: 100 })).data.find((entry) => entry.recordId === recordId)!;

    // ---- a lead with everything around it
    const asha = await lead("Asha Rao", { email: "asha@smoke.invalid", company: null });
    const listId = randomUUID(); const goneListId = randomUUID();
    for (const id of [listId, goneListId]) await q(`insert into "LeadList" (id, "tenantId", name, type, "createdBy") values ($1, $2, $3, 'STATIC', $4)`, [id, tenantId, `List ${id.slice(0, 6)}`, admin.id]);
    for (const id of [listId, goneListId]) await q(`insert into "LeadListMember" (id, "tenantId", "listId", "leadId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, id, asha]);
    const activityTypeId = randomUUID(); const activityId = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Smoke visit', now())`, [activityTypeId, tenantId, leadObject]);
    await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())`, [activityId, tenantId, leadObject, activityTypeId, asha, admin.id]);
    const fieldId = randomUUID();
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "updatedAt") values ($1, $2, $3, 'campus', 'Campus', 'TEXT', now())`, [fieldId, tenantId, leadObject]);
    await q(`insert into "CustomFieldValue" (id, "tenantId", "objectType", "fieldDefinitionId", "recordId", "valueString", "updatedAt") values ($1, $2, 'LEAD', $3, $4, 'Pune', now())`, [randomUUID(), tenantId, fieldId, asha]);
    const campuses = async () => (await q(`select "valueString" as campus from "CustomFieldValue" where "tenantId" = $1 and "recordId" = $2`, [tenantId, asha])).rows.map((r: any) => r.campus);
    const before = await row("Lead", asha);

    const kept = await lead("Has a task"); const noted = await lead("Has an opportunity");
    const task = async (title: string, values: Record<string, unknown> = {}) => {
      const all: Record<string, unknown> = { id: randomUUID(), tenantId, title, ownerId: admin.id, createdBy: admin.id, updatedAt: new Date().toISOString(), ...values }; const columns = Object.keys(all);
      await q(`insert into "Task" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(all));
      return all.id as string;
    };
    const note = async (entityType: string, entityId: string, content: string) => {
      const id = randomUUID(); await q(`insert into "Note" (id, "tenantId", "entityType", "entityId", content, "authorId", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())`, [id, tenantId, entityType, entityId, content, admin.id]); return id;
    };
    // Call back (with a checklist and a subtask) waits for Send brochure; another lead's task waits for Call back.
    const callBack = await task("Call back", { leadId: kept, activityId }); const brochure = await task("Send brochure", { leadId: kept });
    const subtask = await task("Find the number", { leadId: kept, parentTaskId: callBack }); const looseSubtask = await task("Ask the parent", { parentTaskId: callBack });
    const others = await task("Someone else's", { leadId: noted });
    await q(`insert into "TaskChecklistItem" (id, "tenantId", "taskId", title) values ($1, $2, $3, 'Check the fee')`, [randomUUID(), tenantId, callBack]);
    for (const [waits, on] of [[callBack, brochure], [others, callBack]]) await q(`insert into "TaskDependency" (id, "tenantId", "taskId", "blockedByTaskId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, waits, on]);
    const keptNote = await note("LEAD", kept, "Parent prefers evenings"); const othersNote = await note("LEAD", noted, "Stays");
    await q(`update "Note" set "deletedAt" = now(), "deletedBy" = $2 where id = $1`, [await note("LEAD", kept, "Removed earlier"), admin.id]);
    const hangingOn = async () => ({
      tasks: (await q(`select id, title, "leadId", "parentTaskId", "activityId", "createdAt" from "Task" where "tenantId" = $1 order by title`, [tenantId])).rows,
      notes: (await q(`select id, content, "entityId", "deletedAt", "createdAt" from "Note" where "tenantId" = $1 order by content`, [tenantId])).rows,
      checklist: (await q(`select title, "taskId" from "TaskChecklistItem" where "tenantId" = $1`, [tenantId])).rows,
      waits: (await q(`select "taskId", "blockedByTaskId" from "TaskDependency" where "tenantId" = $1 order by "taskId"`, [tenantId])).rows,
    });
    const withEverything = await hangingOn();
    const dependent = await opportunity("Dependent", noted);
    equal((await deleteLeadsForTenant(rep, [asha])), { deleted: 0, failed: [{ id: asha, reason: "Not found" }] }, "someone who can't see the lead can't delete it");
    const outcome = await deleteLeadsForTenant(admin, [asha, kept, noted, asha]);
    equal([outcome.deleted, Object.fromEntries(outcome.failed.map((failure) => [failure.id, failure.reason]))], [2, { [noted]: "Still linked to opportunities" }], "the lead with an opportunity stays and says why; the others go, tasks and notes or not");
    const left = await hangingOn();
    equal([left.tasks.map((one: any) => [one.title, one.parentTaskId]), left.notes.map((one: any) => one.content), left.checklist.length, left.waits.length],
      [[["Ask the parent", null], ["Someone else's", null]], ["Stays"], 0, 0], "its tasks and notes went with it; a subtask of another record lost its parent, and another lead's task and note stay");
    equal((await bin()).meta.total, 2, "they are inside the lead's entry, not entries of their own");
    equal(await restoreFromRecycleBin(admin, [(await entryOf(kept)).id]), { restored: 1, failed: [] }, "the lead with tasks and notes is restored");
    equal(await hangingOn(), withEverything, "and every task, subtask, checklist item, wait and note is back as it was, the note removed earlier still removed");
    await deleteLeadsForTenant(admin, [kept]);
    equal([await emptyFromRecycleBin(admin, [(await entryOf(kept)).id]), (await hangingOn()).tasks.map((one: any) => one.title), await row("Note", keptNote), !!(await row("Note", othersNote)), [callBack, brochure, subtask].length],
      [1, ["Ask the parent", "Someone else's"], null, true, 3], "deleted for good, its tasks and notes are gone for good too");
    await q(`delete from "Task" where id = any($1::text[])`, [[looseSubtask, others]]); await q(`delete from "Note" where id = $1`, [othersNote]);
    equal([await row("Lead", asha), (await row("Activity", activityId)).leadId, (await q(`select 1 from "LeadListMember" where "leadId" = $1`, [asha])).rowCount], [null, null, 0], "the deleted lead is really gone from the lists");
    const entry = await entryOf(asha);
    equal([entry.name, entry.recordType, entry.deletedByName, Math.round((new Date(entry.expiresAt).getTime() - new Date(entry.deletedAt).getTime()) / 86_400_000)], ["Asha Rao", "LEAD", "Smoke ALL", 30], "and waits in the bin for 30 days");
    equal([(await bin(stranger)).meta.total, (await bin(admin, { search: "asha" })).meta.total, (await bin(admin, { search: "%" })).meta.total, (await bin(admin, { type: "OPPORTUNITY" })).meta.total], [0, 1, 0, 0], "search and type narrow the bin, and another workspace sees nothing");
    equal([await restoreFromRecycleBin(stranger, [entry.id]), await emptyFromRecycleBin(stranger, [entry.id])], [{ restored: 0, failed: [{ id: entry.id, name: "", reason: "No longer in the recycle bin" }] }, 0], "nor can it restore or remove anything");

    await q(`delete from "LeadList" where id = $1`, [goneListId]);
    equal(await restoreFromRecycleBin(admin, [entry.id]), { restored: 1, failed: [] }, "an admin restores it");
    equal(await row("Lead", asha), before, "with every field as it was, times included");
    equal([(await row("Activity", activityId)).leadId, (await q(`select "listId" from "LeadListMember" where "leadId" = $1`, [asha])).rows], [asha, [{ listId }]], "its activity is linked again and it is on its list again; the list deleted meanwhile is left out");
    equal([(await bin()).meta.total, (await q(`select "userId" from "AuditLog" where "tenantId" = $1 and action = 'RESTORE' and "entityId" = $2`, [tenantId, asha])).rows], [0, [{ userId: admin.id }]], "the bin is empty again and the audit log says who restored it");

    // ---- opportunities: closing date, stage history, and the lead first
    const deal = await opportunity("Won deal", asha, closed.id);
    await q(`update "Opportunity" set "closedAt" = '2026-10-05T10:00:00Z' where id = $1`, [deal]);
    await q(`insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "toStageId", "changedById", "changedAt") values ($1, $2, $3, $4, $5, '2026-10-05T10:00:00Z')`, [randomUUID(), tenantId, deal, closed.id, admin.id]);
    const dealBefore = await row("Opportunity", deal);
    const dealTask = await task("Send the offer", { leadId: asha, opportunityId: deal }); const dealNote = await note("OPPORTUNITY", deal, "Wants a scholarship");
    equal([(await deleteOpportunitiesForTenant(admin, [deal, dependent])).deleted, await row("Task", dealTask), await row("Note", dealNote), (await deleteLeadsForTenant(admin, [asha])).deleted, (await bin()).meta.total], [2, null, null, 1, 3], "an opportunity takes its tasks and notes along; once it is in the bin the lead can go too");
    const dealEntry = await entryOf(deal);
    equal(await restoreFromRecycleBin(admin, [dealEntry.id]), { restored: 0, failed: [{ id: dealEntry.id, name: "Won deal", reason: "Its lead was deleted. Restore the lead first" }] }, "an opportunity can't come back without its lead");
    equal((await restoreFromRecycleBin(admin, [dealEntry.id, (await entryOf(asha)).id])).restored, 2, "together they do, whatever the order they were picked in");
    equal([await row("Opportunity", deal), (await q(`select 1 from "OpportunityStageHistory" where "opportunityId" = $1`, [deal])).rowCount], [dealBefore, 1], "the opportunity has its amount, its own closing date and its stage history");
    equal([(await row("Task", dealTask))?.leadId, (await row("Note", dealNote))?.content], [asha, "Wants a scholarship"], "and its task, on the lead again, and its note");
    await q(`delete from "Task" where id = $1`, [dealTask]); await q(`delete from "Note" where id = $1`, [dealNote]);

    // ---- merged duplicates
    const twin = await lead("Asha R", { mergedIntoId: asha }); const worked = await lead("A Rao", { mergedIntoId: asha });
    await deleteOpportunitiesForTenant(admin, [deal]);
    await deleteLeadsForTenant(admin, [asha]);
    await q(`update "Lead" set "updatedAt" = now() + interval '1 second' where id = $1`, [worked]);
    await restoreFromRecycleBin(admin, [(await entryOf(asha)).id]);
    equal([(await row("Lead", twin)).mergedIntoId, (await row("Lead", worked)).mergedIntoId], [asha, null], "a merged duplicate is merged again, unless someone has worked on it since");

    // ---- a duplicate rule that blocks
    await q(`insert into "DuplicateRule" (id, "tenantId", entity, name, fields, action, enabled) values ($1, $2, 'Lead', 'Same email', $3, 'BLOCK', true)`, [randomUUID(), tenantId, ["email"]]);
    await deleteLeadsForTenant(admin, [asha]);
    const newcomer = await lead("Asha again", { email: "asha@smoke.invalid" });
    const blockedEntry = await entryOf(asha);
    equal([(await restoreFromRecycleBin(admin, [blockedEntry.id])).failed[0]?.reason, !!(await entryOf(asha))], ['Blocked by the duplicate rule "Same email"', true], "a lead added again since then blocks the restore, and the old one stays in the bin");
    await q(`update "Lead" set email = 'other@smoke.invalid' where id = $1`, [newcomer]);
    equal([(await restoreFromRecycleBin(admin, [blockedEntry.id])).restored, await campuses()], [1, ["Pune"]], "once that is sorted out it comes back, custom fields included");

    // ---- gone for good
    const fileId = randomUUID();
    await q(`insert into "FileObject" (id, "tenantId", "entityType", "entityId", bucket, "storageKey", "originalFilename") values ($1, $2, 'LEAD', $3, 'smoke', $4, 'x.txt')`, [fileId, tenantId, asha, `smoke/${fileId}`]);
    await deleteLeadsForTenant(admin, [asha]);
    check(await row("FileObject", fileId), "attachments wait with the record");
    await assert.rejects(() => emptyFromRecycleBin({ ...admin, isImpersonating: true }, [randomUUID()]), "support staff signed in as an admin can't delete for good"); checks++;
    equal([await emptyFromRecycleBin(admin, [(await entryOf(asha)).id]), await row("FileObject", fileId), await campuses(), (await q(`select 1 from "AuditLog" where "tenantId" = $1 and action = 'PURGE' and "entityId" = $2`, [tenantId, asha])).rowCount], [1, null, [], 1], "deleting for good takes the custom fields and attachments too and is in the audit log");

    const old = await lead("Old one"); const recent = await lead("Recent one");
    await deleteLeadsForTenant(admin, [old, recent]);
    await q(`update "RecycleBinItem" set "expiresAt" = now() - interval '1 minute' where "tenantId" = $1 and "recordId" = $2`, [tenantId, old]);
    const oldId = (await q(`select id from "RecycleBinItem" where "tenantId" = $1 and "recordId" = $2`, [tenantId, old])).rows[0].id;
    equal((await restoreFromRecycleBin(admin, [oldId])).restored, 0, "after 30 days it can't be restored");
    check((await purgeExpiredRecycleBin()) >= 1, "the job removes what has run out");
    equal([(await q(`select 1 from "RecycleBinItem" where id = $1`, [oldId])).rowCount, !!(await entryOf(recent))], [0, true], "and leaves the rest");

    // ---- privacy: the deal of Asha's is still in the bin; a new lead's deleted opportunity goes with its erasure
    const ravi = await lead("Ravi"); const raviDeal = await opportunity("Ravi's deal", ravi);
    await deleteOpportunitiesForTenant(admin, [raviDeal]);
    check(await entryOf(raviDeal), "Ravi's opportunity is in the bin");
    await runPrivacyDeleteForLead(admin, ravi);
    equal([await entryOf(raviDeal), await row("Lead", ravi)], [undefined, null], "erasing Ravi empties it from the bin as well");
    equal([await deleteLeadsForTenant(admin, []), await q(`select 1 from "RecycleBinItem" where "tenantId" = $1`, [otherTenantId]).then((r: any) => r.rowCount)], [{ deleted: 0, failed: [] }, 0], "nothing chosen deletes nothing");

    console.log(`recycle-bin-smoke: ${checks} checks passed`);
  } finally {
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
