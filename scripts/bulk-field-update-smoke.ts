/**
 * Local-only real-database check of "change one field on many records, with a preview and an undo" (#275, 25 Dec 2026):
 *   - the list of fields leaves out what a person can't see or can't change, and a forged request for such a field is refused;
 *   - the preview reads only, and counts exactly the records chosen: will change, already has the value, and can't be
 *     changed with the reason (not theirs, gone, a field rule, a choice that doesn't belong to its parent dropdown's value,
 *     a stage or a field of another opportunity type, a template or a field permission of that type);
 *   - a person with own-records access can't change someone else's record; the rest of the batch still changes;
 *   - every changed record has its own line in the audit log, and the run points at those lines;
 *   - a run takes more batches only from the person who started it, for the same field and value;
 *   - "select all matching" is resolved on the server under the person's own access, and stops above 1,000;
 *   - undo puts the old value back only where the record still holds the run's value; a record changed since is left,
 *     a deleted one is counted as gone; a rule that the old value breaks refuses it like any edit; a second undo is refused;
 *   - only the person who ran it and admins can undo; another workspace sees and changes nothing;
 *   - owner's answer 32: a dropdown other dropdowns depend on, changed alone, is refused on a record whose dependent
 *     choice wouldn't belong to the new value, in the preview and at the change, with a reason of its own; nothing is
 *     cleared; the undo is held to the same rule;
 *   - owner's answer 20: an admin's "Don't run automations and webhooks for this change" changes the records with their
 *     audit lines and sets off no webhook, no automation and no connected-app event; the run, the list and the preview
 *     say it was used; its undo is quiet too; anyone else asking for it is refused.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/bulk-field-update-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createAutomationForTenant } from "../src/lib/repositories/automations-postgres";
import { seedDefaultLeadStatuses } from "../src/lib/repositories/lead-statuses-postgres";
import * as leadsRepo from "../src/lib/repositories/leads-postgres";
import * as admins from "../src/lib/server/admin-modules";
import * as bulk from "../src/lib/server/bulk-field-update";
import { AccessDeniedError } from "../src/lib/server/module-access-error";

// Each call as a request makes it: inside the person's workspace (what workspace isolation checks).
const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => run(user, ...args));
const createAutomation = asRequest(createAutomationForTenant);
const createField = asRequest(admins.createCustomFieldForTenant);
const updateField = asRequest(admins.updateCustomFieldForTenant);
const updateLead = asRequest(leadsRepo.updateLeadForTenant);
const deleteLeads = asRequest(leadsRepo.deleteLeadsForTenant);
const choices = asRequest(bulk.listBulkFieldChoices);
const preview = asRequest(bulk.previewBulkFieldUpdate);
const apply = asRequest(bulk.applyBulkFieldUpdate);
const changes = asRequest(bulk.listBulkChanges);
const undo = asRequest(bulk.undoBulkChange);

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  // The whole request is refused, with this status and these words.
  const refused = async (run: () => Promise<unknown>, status: number, message: RegExp, label: string) => {
    const error: any = await run().then(() => null, (caught) => caught);
    assert.ok(error instanceof bulk.BulkFieldError, `${label}: expected a refusal, got ${error ? `${error.name}: ${error.message}` : "an answer"}`);
    assert.equal(error.status, status, label);
    assert.match(error.message, message, label);
    checks++;
  };
  // The field isn't theirs to change (or doesn't exist): one answer for both.
  const denied = async (run: () => Promise<unknown>, label: string) => {
    const error: any = await run().then(() => null, (caught) => caught);
    assert.ok(error instanceof AccessDeniedError, `${label}: expected the field to be refused, got ${error ? `${error.name}: ${error.message}` : "an answer"}`);
    checks++;
  };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;
  const groups = (list: Array<{ reason: string; count: number; examples: string[] }>) => list.map((group) => [group.reason, group.count, group.examples]);
  try {
    const objects: Record<string, Record<string, string>> = {};
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Bulk field smoke', now())`, [id]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { opportunityEnabled: true, generalSettings: { timezone: "Asia/Kolkata" } }]);
      objects[id] = {};
      for (const name of ["lead", "opportunity"]) {
        objects[id][name] = randomUUID();
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[id][name], id, name]);
      }
    }
    await runWithTenantContext({ tenantId, userId: null, roleId: null }, () => seedDefaultLeadStatuses(tenantId));
    const person = async (tenant: string, name: string, permissions: Record<string, unknown>, more: Record<string, unknown> = {}) => {
      const roleId = randomUUID(); const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Smoke ${name}`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenant, `bulk.${id.slice(0, 8)}@smoke.invalid`, name, roleId]);
      return { id, tenantId: tenant, role: { permissions }, ...more } as any;
    };
    const admin = await person(tenantId, "Admin Anu", { recordAccess: "ALL" }, { isTenantAdmin: true });
    // Sees and edits only their own leads; can't see Secret, can't change Company.
    const rep = await person(tenantId, "Rep Ravi", { recordAccess: "OWN", fieldPermissions: { leads: { secret: "hidden", company: "readonly" } } });
    const stranger = await person(otherTenantId, "Other admin", { recordAccess: "ALL" }, { isTenantAdmin: true });

    const field = async (input: Record<string, unknown>) => (await createField(admin, input)).id as string;
    const university = await field({ objectType: "LEAD", key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Amity"], order: 1 });
    const course = await field({ objectType: "LEAD", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BCA"], order: 2 });
    const roll = await field({ objectType: "LEAD", key: "roll", label: "Roll number", type: "TEXT", order: 3 });
    const secret = await field({ objectType: "LEAD", key: "secret", label: "Secret", type: "TEXT", order: 4 });

    const lead = async (name: string, ownerId: string, values: Record<string, unknown> = {}) => {
      const id = randomUUID();
      const all: Record<string, unknown> = { id, tenantId, objectId: objects[tenantId].lead, name, ownerId, createdBy: ownerId, updatedAt: new Date().toISOString(), tags: [], status: "NEW", source: "Fair", ...values };
      const columns = Object.keys(all);
      await q(`insert into "Lead" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(all));
      return id;
    };
    const a1 = await lead("Asha One", admin.id); const a2 = await lead("Bina Two", admin.id); const a3 = await lead("Chitra Three", admin.id, { source: null });
    const a4 = await lead("Deepa Four", admin.id, { status: "LOST", source: "Website" }); const a5 = await lead("Esha Five", admin.id, { status: "CONTACTED" });
    const r1 = await lead("Ravi's first", rep.id); const r2 = await lead("Ravi's second", rep.id);
    await updateLead(admin, a1, { customFields: { university: "Manipal", roll: "12", secret: "s3" } });
    await updateLead(admin, a2, { customFields: { university: "Amity" } });
    await updateLead(admin, a4, { customFields: { university: "Manipal" } });
    await updateLead(admin, a5, { customFields: { university: "Manipal", course: "MBA" } });
    const leadRow = async (id: string) => (await q(`select status, source, company from "Lead" where id = $1`, [id])).rows[0] ?? null;
    const statuses = async (...ids: string[]) => Promise.all(ids.map(async (id) => (await leadRow(id))?.status ?? null));
    const custom = async (id: string, key: string) => (await q(`select v."valueString" as value from "CustomFieldValue" v join "FieldDefinition" f on f.id = v."fieldDefinitionId" where v."tenantId" = $1 and v."recordId" = $2 and f.key = $3`, [tenantId, id, key])).rows[0]?.value ?? null;
    const auditCount = async (where: string, args: unknown[] = []) => Number((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and ${where}`, [tenantId, ...args])).rows[0].n);
    const lines = async (entityId: string, key: string, userId: string) => (await q(`select id, diff -> $3 as change from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'UPDATE' and "userId" = $4 and jsonb_exists(diff, $3) order by "createdAt", id`, [tenantId, entityId, key, userId])).rows;
    const runRows = async (runId: string) => (await q(`select action, "entityType", "userId", after from "AuditLog" where "tenantId" = $1 and "entityId" = $2 order by "createdAt", id`, [tenantId, runId])).rows;

    // ---- the fields on offer, and a forged request for one that isn't
    equal((await choices(admin, "LEAD")).map((choice) => choice.key), ["status", "source", "company", "customFields.university", "customFields.course", "customFields.roll", "customFields.secret"], "an admin is offered the edit form's fields that suit many records, and every custom field");
    equal((await choices(rep, "LEAD")).map((choice) => choice.key), ["status", "source", "customFields.university", "customFields.course", "customFields.roll"], "a hidden field and a read-only field are not offered");
    equal((await choices(admin, "LEAD")).find((choice) => choice.key === "status")?.options?.map((option) => option.value), ["NEW", "CONTACTED", "QUALIFIED", "CONVERTED", "LOST"], "Status offers the workspace's own statuses");
    await denied(() => preview(rep, { module: "LEAD", field: "customFields.secret", value: "x", selection: { ids: [r1] } }), "a forged preview for a hidden field is refused");
    await denied(() => apply(rep, { module: "LEAD", field: "customFields.secret", value: "x", ids: [r1] }), "and so is a forged change");
    await denied(() => apply(rep, { module: "LEAD", field: "company", value: "Acme", ids: [r1] }), "a read-only field can't be changed either");
    for (const name of ["name", "email", "phone", "ownerId", "customFields.nope", "", null]) await denied(() => preview(admin, { module: "LEAD", field: name, value: "x", selection: { ids: [a1] } }), `"${name}" is not a field for a bulk change`);
    equal([await custom(r1, "secret"), (await leadRow(r1)).company, await auditCount(`"entityType" = 'LEAD_FIELD'`)], [null, null, 0], "nothing was written and no run was recorded");

    // ---- own records only, and the preview changes nothing
    const missing = randomUUID();
    const auditBefore = await auditCount(`true`);
    const ownPreview = await preview(rep, { module: "LEAD", field: "status", value: "Contacted", selection: { ids: [r1, r2, a1, missing, r1] } });
    equal([ownPreview.total, ownPreview.change, ownPreview.same, ownPreview.ids, groups(ownPreview.refused), ownPreview.value, ownPreview.valueLabel],
      [4, 2, 0, [r1, r2], [["NOT_YOURS", 1, []], ["GONE", 1, []]], "CONTACTED", "Contacted"], "the preview counts their own two; another person's lead is not theirs (without its name) and an unknown one is gone");
    equal([await statuses(r1, r2, a1), await auditCount(`true`)], [["NEW", "NEW", "NEW"], auditBefore], "a preview changes nothing and writes nothing");
    const ownRun = await apply(rep, { module: "LEAD", field: "status", value: "Contacted", ids: [r1, r2, a1, missing] });
    equal([ownRun.changed, ownRun.same, groups(ownRun.refused), await statuses(r1, r2, a1)], [2, 0, [["NOT_YOURS", 1, []], ["GONE", 1, []]], ["CONTACTED", "CONTACTED", "NEW"]], "the change does the same: their two change, the admin's lead stays as it is");
    const [r1Lines, r2Lines] = [await lines(r1, "status", rep.id), await lines(r2, "status", rep.id)];
    equal([r1Lines.map((row: any) => row.change), r2Lines.length, (await lines(a1, "status", rep.id)).length], [[{ before: "NEW", after: "CONTACTED" }], 1, 0], "each changed lead has its own audit line with the old and the new value; the refused one has none");
    const [ownRow] = await runRows(ownRun.runId);
    equal([ownRow.action, ownRow.entityType, ownRow.userId, ownRow.after.field, ownRow.after.value, ownRow.after.changed, ownRow.after.refused, ownRow.after.records],
      ["BULK_UPDATE", "LEAD_FIELD", rep.id, "status", "CONTACTED", 2, 2, [{ id: r1, audit: r1Lines[0].id }, { id: r2, audit: r2Lines[0].id }]], "the run is one record in the audit log: who, which field, the new value, how many, and each lead's own line");

    // ---- a run in two batches; who may add to it
    const first = await apply(admin, { module: "LEAD", field: "status", value: "CONTACTED", ids: [a1, a2, a5] });
    const second = await apply(admin, { module: "LEAD", field: "status", value: "contacted", ids: [a3, a4], runId: first.runId });
    equal([first.changed, first.same, second.changed, second.runId === first.runId, await statuses(a1, a2, a3, a4, a5)], [2, 1, 2, true, ["CONTACTED", "CONTACTED", "CONTACTED", "CONTACTED", "CONTACTED"]], "two batches make one run; a lead that already had the status is counted as that");
    equal(await auditCount(`"entityType" = 'LEAD' and action = 'UPDATE' and "userId" = $2 and jsonb_exists(diff, 'status')`, [admin.id]), 4, "one audit line for each of the four leads that changed, none for the one that didn't");
    await refused(() => apply(admin, { module: "LEAD", field: "status", value: "QUALIFIED", ids: [a1], runId: first.runId }), 409, /can't be continued/, "a run takes no batch with another value");
    await refused(() => apply(admin, { module: "LEAD", field: "source", value: "CONTACTED", ids: [a1], runId: first.runId }), 409, /can't be continued/, "nor for another field");
    await refused(() => apply(rep, { module: "LEAD", field: "status", value: "CONTACTED", ids: [r1], runId: first.runId }), 409, /can't be continued/, "nor from another person");
    await refused(() => apply(admin, { module: "LEAD", field: "status", value: "CONTACTED", ids: [a1], runId: "not-a-run" }), 409, /can't be continued/, "nor under a made-up id");
    await refused(() => apply(admin, { module: "LEAD", field: "status", value: "CONTACTED", ids: Array.from({ length: 101 }, () => randomUUID()) }), 400, /At most 100/, "one request carries at most 100 records");
    await refused(() => apply(admin, { module: "LEAD", field: "status", value: "CONTACTED", ids: [] }), 400, /at least one lead/, "and at least one");
    await refused(() => preview(admin, { module: "LEAD", field: "status", value: "No such status", selection: { ids: [a1] } }), 400, /lead statuses/, "a status the workspace doesn't have is refused for the whole request");
    await refused(() => preview(admin, { module: "LEAD", field: "status", value: "", selection: { ids: [a1] } }), 400, /Choose a value/, "Status can't be emptied");
    equal((await statuses(a1))[0], "CONTACTED", "and none of the refused requests changed anything");

    // ---- recent bulk changes: an admin sees everyone's, anyone else their own, another workspace none
    const adminList = await changes(admin, "LEAD");
    equal(adminList.map((entry) => [entry.id, entry.fieldLabel, entry.valueLabel, entry.by.name, entry.changed, entry.undo.state, entry.canUndo]),
      [[first.runId, "Status", "Contacted", "Admin Anu", 4, "none", true], [ownRun.runId, "Status", "Contacted", "Rep Ravi", 2, "none", true]], "an admin's list has both runs, newest first, with who, what and how many");
    equal([(await changes(rep, "LEAD")).map((entry) => entry.id), await changes(stranger, "LEAD"), await changes(admin, "OPPORTUNITY")], [[ownRun.runId], [], []], "the rep sees only their own run; another workspace and the other record type see none");

    // ---- undo: only records that still hold the run's value
    await updateLead(admin, a2, { status: "QUALIFIED" });
    await deleteLeads(admin, [a3]);
    await refused(() => undo(rep, "LEAD", first.runId), 403, /Only the person who made this change, or an admin/, "someone else's run can't be undone by a rep");
    await refused(() => undo(stranger, "LEAD", first.runId), 404, /wasn't found/, "another workspace doesn't find it");
    await refused(() => undo(admin, "OPPORTUNITY", first.runId), 404, /wasn't found/, "nor does the other record type");
    const part = await undo(admin, "LEAD", first.runId, 3);
    equal([part.restored, part.changedSince, part.gone, part.refused, part.remaining, part.done], [1, 1, 1, [], 1, false], "of the first three: one put back, one changed since and left as it is, one deleted meanwhile");
    equal((await changes(admin, "LEAD"))[0].undo.state, "partial", "the list says the undo isn't finished");
    const rest = await undo(admin, "LEAD", first.runId);
    equal([rest.restored, rest.remaining, rest.done, await statuses(a1, a2, a4, a5)], [1, 0, true, ["NEW", "QUALIFIED", "LOST", "CONTACTED"]], "each lead is back at its own old status; the one edited since keeps the edit; the one the run never changed is untouched");
    await refused(() => undo(admin, "LEAD", first.runId), 409, /already been undone/, "a second undo is refused");
    const undone = (await changes(admin, "LEAD"))[0];
    equal([undone.undo.state, undone.canUndo, undone.undo.restored, undone.undo.changedSince, undone.undo.gone, undone.undo.by], ["done", false, 2, 1, 1, "Admin Anu"], "the list shows it undone, by whom, and what was left alone");
    equal([(await runRows(first.runId)).map((row: any) => row.action), (await lines(a1, "status", admin.id)).map((row: any) => row.change)],
      [["BULK_UPDATE", "BULK_UPDATE", "BULK_UNDO", "BULK_UNDO"], [{ before: "NEW", after: "CONTACTED" }, { before: "CONTACTED", after: "NEW" }]], "the undo is recorded with the run, and each lead put back has an audit line of its own");
    const ownUndo = await undo(rep, "LEAD", ownRun.runId);
    equal([ownUndo.restored, ownUndo.done, await statuses(r1, r2)], [2, true, ["NEW", "NEW"]], "the person who ran a change can undo it");
    await refused(() => undo(rep, "LEAD", ownRun.runId), 409, /already been undone/, "once");

    // ---- field rules: a dropdown that depends on another, and a rule on the value
    await updateField(admin, course, { dependsOn: { parentId: university, optionParents: { MBA: ["Manipal"], BCA: ["Manipal", "Amity"] } } });
    const coursePreview = await preview(admin, { module: "LEAD", field: "customFields.course", value: "mba", selection: { ids: [a1, a2, a4, a5, r1] } });
    equal([coursePreview.value, coursePreview.change, coursePreview.ids, coursePreview.same, groups(coursePreview.refused)], ["MBA", 2, [a1, a4], 1, [["PARENT_CHOICE", 2, ["Bina Two", "Ravi's first"]]]],
      "MBA belongs to Manipal: the Manipal leads change, the one that has it is left, and the Amity lead and the lead without a university are refused by name");
    equal(coursePreview.refused[0].detail, "“MBA” isn't a choice for Course when University is “Amity”.", "with the reason in the workspace's own words");
    const courseRun = await apply(admin, { module: "LEAD", field: "customFields.course", value: "mba", ids: [a1, a2, a4, a5, r1] });
    equal([courseRun.changed, courseRun.same, groups(courseRun.refused), await custom(a1, "course"), await custom(a2, "course"), await custom(a4, "course"), await custom(r1, "course")],
      [2, 1, [["PARENT_CHOICE", 2, ["Bina Two", "Ravi's first"]]], "MBA", null, "MBA", null], "the change does exactly that: the refused leads keep what they had, the rest change");
    equal((await lines(a1, "customFields.course", admin.id)).map((row: any) => row.change), [{ before: null, after: "MBA" }], "a custom field's change is in the lead's audit line too");
    equal((await choices(admin, "LEAD")).find((choice) => choice.key === "customFields.course")?.dependsOnLabel, "University", "the window is told the field depends on University");

    await updateField(admin, roll, { rules: { minLength: 4, message: "A roll number has at least 4 characters." } });
    const shortRoll = await preview(admin, { module: "LEAD", field: "customFields.roll", value: "12", selection: { ids: [a1, a4, a5] } });
    equal([shortRoll.change, shortRoll.same, groups(shortRoll.refused), shortRoll.refused[0].detail], [0, 1, [["FIELD_RULE", 2, ["Deepa Four", "Esha Five"]]], "A roll number has at least 4 characters."], "a value that breaks the field's rule is refused for every lead it would change; the lead that has it from before the rule is left");
    const shortRun = await apply(admin, { module: "LEAD", field: "customFields.roll", value: "12", ids: [a1, a4, a5] });
    equal([shortRun.changed, groups(shortRun.refused), await custom(a4, "roll")], [0, [["FIELD_RULE", 2, ["Deepa Four", "Esha Five"]]], null], "and nothing is written");
    const rollRun = await apply(admin, { module: "LEAD", field: "customFields.roll", value: "12345", ids: [a1, a4] });
    equal([rollRun.changed, await custom(a1, "roll"), await custom(a4, "roll")], [2, "12345", "12345"], "a value the rule allows goes on both");
    const rollUndo = await undo(admin, "LEAD", rollRun.runId);
    equal([rollUndo.restored, groups(rollUndo.refused), rollUndo.done, await custom(a1, "roll"), await custom(a4, "roll")], [1, [["FIELD_RULE", 1, ["Asha One"]]], true, "12345", null],
      "the undo goes through the same checks: the lead that had nothing is emptied again, the old value that breaks today's rule is not put back");
    // A lead the undo couldn't put back keeps the run open: the same person later, or an admin, can try it again.
    const rollOpen = (await changes(admin, "LEAD")).find((entry) => entry.id === rollRun.runId)!;
    equal([rollOpen.undo.state, rollOpen.undo.restored, rollOpen.undo.refused, rollOpen.canUndo], ["partial", 1, 1, true], "the list says one was put back and one couldn't be, and still offers the undo");
    const rollStill = await undo(admin, "LEAD", rollRun.runId);
    equal([rollStill.restored, groups(rollStill.refused), rollStill.done, (await changes(admin, "LEAD")).find((entry) => entry.id === rollRun.runId)!.undo.refused], [0, [["FIELD_RULE", 1, ["Asha One"]]], true, 1],
      "trying again while the rule stands refuses that lead again, counted once");
    await updateField(admin, roll, { rules: { minLength: 1 } });
    const rollAgain = await undo(admin, "LEAD", rollRun.runId);
    const rollDone = (await changes(admin, "LEAD")).find((entry) => entry.id === rollRun.runId)!;
    equal([rollAgain.restored, rollAgain.refused.length, rollAgain.done, (await custom(a1, "roll")) !== "12345", rollDone.undo.state, rollDone.undo.restored, rollDone.undo.refused, rollDone.canUndo], [1, 0, true, true, "done", 2, 0, false],
      "once the rule allows the old value, the next undo puts that lead back too and the run is finished");
    await refused(() => undo(admin, "LEAD", rollRun.runId), 409, /already been undone/, "and then it can't be undone again");
    await updateField(admin, roll, { rules: { minLength: 4, message: "A roll number has at least 4 characters." } });
    await refused(() => preview(admin, { module: "LEAD", field: "customFields.university", value: "Oxford", selection: { ids: [a1] } }), 400, /choices of University/, "a dropdown takes only its own choices");
    await refused(() => preview(admin, { module: "LEAD", field: "customFields.roll", value: { $ne: "" }, selection: { ids: [a1] } }), 400, /can hold/, "a value that isn't text, a number or yes/no is refused");
    await refused(() => preview(admin, { module: "LEAD", field: "source", value: ["a", "b"], selection: { ids: [a1] } }), 400, /can hold/, "and so is a list for a field that holds one value");

    // ---- emptying a field, and "select all matching"
    const fair = JSON.stringify([{ id: "g", logic: "AND", conditions: [{ id: "c", field: "source", operator: "equals", value: "Fair" }] }]);
    const repAll = await preview(rep, { module: "LEAD", field: "source", value: "Education fair", selection: { all: true, filters: fair } });
    const adminAll = await preview(admin, { module: "LEAD", field: "source", value: "Education fair", selection: { all: true, filters: fair, q: null } });
    equal([repAll.total, [...repAll.ids].sort(), adminAll.total, adminAll.change], [2, [r1, r2].sort(), 5, 5], "select all matching is worked out on the server, under each person's own access");
    const sourceRun = await apply(admin, { module: "LEAD", field: "source", value: "Education fair", ids: adminAll.ids });
    const emptied = await apply(admin, { module: "LEAD", field: "source", value: null, ids: [a4, a1] });
    equal([sourceRun.changed, emptied.changed, (await leadRow(a1)).source, (await leadRow(a4)).source, (await leadRow(r1)).source], [5, 2, null, null, "Education fair"], "Source is set on all five, then emptied on two");
    const sourceUndo = await undo(admin, "LEAD", sourceRun.runId);
    equal([sourceUndo.restored, sourceUndo.changedSince, (await leadRow(a1)).source, (await leadRow(r1)).source], [4, 1, null, "Fair"], "undoing the first leaves the lead emptied since as it is");
    const emptiedUndo = await undo(admin, "LEAD", emptied.runId);
    equal([emptiedUndo.restored, emptiedUndo.changedSince, (await leadRow(a4)).source, (await leadRow(a1)).source], [2, 0, "Website", "Education fair"], "undoing the emptying puts back what each lead held just before it");

    await q(`insert into "Lead" (id, "tenantId", "objectId", name, source, status, "ownerId", "createdBy", "updatedAt", tags)
             select gen_random_uuid()::text, $1, $2, 'Many ' || n, 'Many', 'NEW', $3, $3, now(), '{}' from generate_series(1, 1001) n`, [tenantId, objects[tenantId].lead, admin.id]);
    const many = JSON.stringify([{ id: "g", logic: "AND", conditions: [{ id: "c", field: "source", operator: "equals", value: "Many" }] }]);
    await refused(() => preview(admin, { module: "LEAD", field: "status", value: "CONTACTED", selection: { all: true, filters: many } }), 400, /More than 1,000 leads match/, "more than 1,000 matching leads are refused, not cut short");
    await refused(() => preview(admin, { module: "LEAD", field: "status", value: "CONTACTED", selection: { ids: Array.from({ length: 1001 }, () => randomUUID()) } }), 400, /At most 1,000/, "and so are more than 1,000 ticked ones");
    await q(`delete from "Lead" where id = (select id from "Lead" where "tenantId" = $1 and source = 'Many' limit 1)`, [tenantId]);
    const started = Date.now();
    const thousand = await preview(admin, { module: "LEAD", field: "status", value: "CONTACTED", selection: { all: true, filters: many } });
    equal([thousand.total, thousand.change, thousand.ids.length, Date.now() - started < 20_000], [1000, 1000, 1000, true], "exactly 1,000 are previewed, without loading them anywhere but the server");
    const thirty = await apply(admin, { module: "LEAD", field: "status", value: "CONTACTED", ids: thousand.ids.slice(0, 30) });
    equal([thirty.changed, Number((await q(`select count(*)::int as n from "Lead" where "tenantId" = $1 and source = 'Many' and status = 'CONTACTED'`, [tenantId])).rows[0].n)], [30, 30], "a batch of them changes");

    // ---- opportunities: stages and fields belong to a type
    const typeA = randomUUID(); const typeB = randomUUID();
    const stage = async (typeId: string, name: string, order: number, isClosed = false) => {
      const id = randomUUID();
      await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, $4, $5, $6, $6, now())`, [id, tenantId, typeId, name, order, isClosed]);
      return id;
    };
    for (const [id, name] of [[typeA, "Admission"], [typeB, "Scholarship"]]) await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "isActive", "updatedAt") values ($1, $2, $3, $4, true, now())`, [id, tenantId, objects[tenantId].opportunity, name]);
    const aNew = await stage(typeA, "Enquiry", 0); const aWon = await stage(typeA, "Enrolled", 1, true); const bNew = await stage(typeB, "Applied", 0);
    const opportunity = async (title: string, typeId: string, stageId: string, amount: number | null) => {
      const id = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, now(), '{}')`, [id, tenantId, objects[tenantId].opportunity, a1, typeId, stageId, title, amount, admin.id]);
      return id;
    };
    const o1 = await opportunity("MBA 2027", typeA, aNew, 100); const o2 = await opportunity("BCA 2027", typeA, aNew, null); const o3 = await opportunity("Merit grant", typeB, bNew, 300);
    await field({ objectType: "OPPORTUNITY", key: "campus", label: "Campus", type: "DROPDOWN", options: ["North", "South"], order: 1 });
    await field({ objectType: "OPPORTUNITY", key: "hostel", label: "Hostel", type: "DROPDOWN", options: ["Boys", "Girls"], entityType: "OPPORTUNITY_TYPE", entityTypeId: typeA, order: 2 });
    const deal = async (id: string) => (await q(`select "stageId", priority, amount::float8 as amount, "expectedCloseDate" from "Opportunity" where id = $1`, [id])).rows[0];
    equal([(await choices(admin, "OPPORTUNITY")).map((choice) => choice.key), (await choices(admin, "OPPORTUNITY", typeA)).map((choice) => choice.key)],
      [["priority", "amount", "expectedCloseDate", "customFields.campus"], ["stageId", "priority", "amount", "expectedCloseDate", "customFields.campus", "customFields.hostel"]], "with all types shown there is no Stage and no field of one type; with one type there are both");
    equal((await choices(admin, "OPPORTUNITY", typeA)).find((choice) => choice.key === "stageId")?.options, [{ value: aNew, label: "Enquiry", closed: false, reasons: [] }, { value: aWon, label: "Enrolled", closed: true, reasons: [] }], "Stage offers that type's stages and says which close the opportunity");
    const stagePreview = await preview(admin, { module: "OPPORTUNITY", field: "stageId", value: aWon, selection: { ids: [o1, o2, o3] } });
    equal([stagePreview.change, stagePreview.valueLabel, groups(stagePreview.refused)], [2, "Enrolled", [["STAGE_OF_OTHER_TYPE", 1, ["Merit grant"]]]], "a stage is refused for an opportunity of another type");
    const stageRun = await apply(admin, { module: "OPPORTUNITY", field: "stageId", value: aWon, ids: [o1, o2, o3], note: "Fee paid" });
    equal([stageRun.changed, (await deal(o1)).stageId, (await deal(o3)).stageId, (await q(`select notes from "OpportunityStageHistory" where "opportunityId" = $1 and "toStageId" = $2`, [o1, aWon])).rows], [2, aWon, bNew, [{ notes: "Fee paid" }]], "the stage moves through the normal update, with the reason on the stage history");
    const stageUndo = await undo(admin, "OPPORTUNITY", stageRun.runId);
    equal([stageUndo.restored, (await deal(o1)).stageId, (await deal(o2)).stageId], [2, aNew, aNew], "and moves back on undo");
    const hostelRun = await apply(admin, { module: "OPPORTUNITY", field: "customFields.hostel", value: "Boys", ids: [o1, o3] });
    equal([hostelRun.changed, groups(hostelRun.refused)], [1, [["NOT_ON_TYPE", 1, ["Merit grant"]]]], "a field of one type is refused on an opportunity of another");
    const amountRun = await apply(admin, { module: "OPPORTUNITY", field: "amount", value: "5000", ids: [o1, o2, o3] });
    const again = await preview(admin, { module: "OPPORTUNITY", field: "amount", value: 5000, selection: { all: true } });
    equal([amountRun.changed, (await deal(o2)).amount, again.total, again.same, again.change], [3, 5000, 3, 3, 0], "the amount is set on all three; asked again, all three already have it");
    await apply(admin, { module: "OPPORTUNITY", field: "amount", value: 42, ids: [o3] });
    const amountUndo = await undo(admin, "OPPORTUNITY", amountRun.runId);
    equal([amountUndo.restored, amountUndo.changedSince, (await deal(o1)).amount, (await deal(o2)).amount, (await deal(o3)).amount], [2, 1, 100, null, 42], "undo puts back each one's own amount, an empty one included, and leaves the one changed since");
    await refused(() => preview(admin, { module: "OPPORTUNITY", field: "expectedCloseDate", value: "31/02/2027", selection: { ids: [o1] } }), 400, /can't be read\. Write dates as 2027-01-05 or 05\/01\/2027\.$/, "a day that doesn't exist says what to write");
    await apply(admin, { module: "OPPORTUNITY", field: "expectedCloseDate", value: "05/01/2027", ids: [o1] });
    equal(new Date((await deal(o1)).expectedCloseDate).toISOString(), "2027-01-05T00:00:00.000Z", "a typed date is read day first");
    const dateRun = await apply(admin, { module: "OPPORTUNITY", field: "expectedCloseDate", value: "2027-03-01T00:00:00.000Z", ids: [o1] });
    equal([dateRun.changed, new Date((await deal(o1)).expectedCloseDate).toISOString(), (await preview(admin, { module: "OPPORTUNITY", field: "expectedCloseDate", value: "2027-03-01T05:30:00+05:30", selection: { ids: [o1] } })).same], [1, "2027-03-01T00:00:00.000Z", 1], "a date is set, and the same moment written another way counts as the same");
    const closing = await apply(admin, { module: "OPPORTUNITY", field: "stageId", value: aWon, ids: [o2], note: "Paid in full" });
    await q(`update "StageDefinition" set "archivedAt" = now() where id = $1`, [aNew]);
    const stageGone = await undo(admin, "OPPORTUNITY", closing.runId);
    await q(`update "StageDefinition" set "archivedAt" = null where id = $1`, [aNew]);
    equal([closing.changed, stageGone.restored, groups(stageGone.refused), (await deal(o2)).stageId], [1, 0, [["STAGE_GONE", 1, ["BCA 2027"]]], aWon], "an opportunity isn't put back on a stage that has been removed since");
    await refused(() => preview(admin, { module: "OPPORTUNITY", field: "amount", value: "lots", selection: { ids: [o1] } }), 400, /number of 0 or more/, "an amount must be a number");
    await refused(() => preview(admin, { module: "OPPORTUNITY", field: "priority", value: "URGENT", selection: { ids: [o1] } }), 400, /Low, Medium or High/, "a priority must be one of the three");

    // A permission template: may not edit Scholarship opportunities, and Amount is read-only on Admission ones.
    const limited = await person(tenantId, "Limited Lata", { recordAccess: "ALL" }, { permissionTemplates: [{ permissions: { actions: { [`opportunity:${typeB}`]: { view: true, edit: false } }, fieldPermissions: { [`opportunity:${typeA}`]: { amount: "readonly" } } } }] });
    equal(groups((await preview(limited, { module: "OPPORTUNITY", field: "priority", value: "high", selection: { ids: [o1, o3] } })).refused), [["NOT_YOURS", 1, ["Merit grant"]]], "a type the template doesn't let them edit is not theirs to change");
    const lockedRun = await apply(limited, { module: "OPPORTUNITY", field: "amount", value: 7, ids: [o1, o3] });
    equal([lockedRun.changed, groups(lockedRun.refused).sort(), (await deal(o1)).amount, (await deal(o3)).amount], [0, [["FIELD_LOCKED", 1, ["MBA 2027"]], ["NOT_YOURS", 1, ["Merit grant"]]], 100, 42], "and a field that is read-only for a type is refused on that type's opportunities");
    equal((await choices(limited, "OPPORTUNITY", typeA)).some((choice) => choice.key === "amount"), false, "nor is it offered for that type");

    // ---- a dropdown other dropdowns depend on, changed alone (owner's answer 32): refused, nothing cleared
    // Course depends on University: MBA belongs to Manipal, BCA to Manipal and Amity.
    await updateLead(admin, a5, { customFields: { course: "BCA" } });
    const picked = [a1, a2, a4, a5, r1]; // Manipal + MBA, Amity alone, Manipal + MBA, Manipal + BCA, neither
    const uniPreview = await preview(admin, { module: "LEAD", field: "customFields.university", value: "Amity", selection: { ids: picked } });
    equal([uniPreview.change, uniPreview.ids, uniPreview.same, groups(uniPreview.refused), uniPreview.refused[0]?.label, uniPreview.refused[0]?.detail],
      [2, [a5, r1], 1, [["CHILD_LEFT_BEHIND", 2, ["Asha One", "Deepa Four"]]], "A dropdown that depends on this field holds a choice that wouldn't belong to the new value", "Its Course wouldn't belong to the new University. Change or empty Course on these records first."],
      "changing University alone: the leads whose Course wouldn't belong to it are refused in the preview, by name and with a reason of their own; the others change");
    const uniRun = await apply(admin, { module: "LEAD", field: "customFields.university", value: "Amity", ids: picked });
    equal([uniRun.changed, uniRun.same, groups(uniRun.refused), await custom(a1, "university"), await custom(a1, "course"), await custom(a4, "course"), await custom(a5, "university"), await custom(a5, "course"), await custom(r1, "university")],
      [2, 1, [["CHILD_LEFT_BEHIND", 2, ["Asha One", "Deepa Four"]]], "Manipal", "MBA", "MBA", "Amity", "BCA", "Amity"], "the change refuses the same leads; nothing is cleared, and no pair is left that doesn't fit");
    equal((await lines(a1, "customFields.university", admin.id)).filter((row: any) => row.change?.after === "Amity").length, 0, "a refused lead has no audit line for it");
    const emptyPreview = await preview(admin, { module: "LEAD", field: "customFields.university", value: null, selection: { ids: [a1, a2] } });
    equal([emptyPreview.ids, groups(emptyPreview.refused), emptyPreview.refused[0]?.detail], [[a2], [["CHILD_LEFT_BEHIND", 1, ["Asha One"]]], "Its Course needs a University. Empty Course on these records first."], "emptying University is refused where a Course needs one, and goes ahead where there is none");
    // The undo is held to the same rule: Ravi's lead got a Course since, which needs a University.
    await updateLead(admin, r1, { customFields: { course: "BCA" } });
    const uniUndo = await undo(admin, "LEAD", uniRun.runId);
    equal([uniUndo.restored, groups(uniUndo.refused), await custom(a5, "university"), await custom(r1, "university"), await custom(r1, "course")], [1, [["CHILD_LEFT_BEHIND", 1, ["Ravi's first"]]], "Manipal", "Amity", "BCA"],
      "the undo puts University back where the Course still belongs, and leaves the lead whose Course would be left without one");
    equal([(await choices(admin, "LEAD")).find((choice) => choice.key === "customFields.university")?.dependentLabels, (await choices(admin, "LEAD")).find((choice) => choice.key === "customFields.roll")?.dependentLabels], [["Course"], undefined], "the window is told that Course depends on University, so it can say so before the preview");
    // A person's own edit is never refused for this: the screens clear the child, the server leaves it.
    equal(((await updateLead(admin, a4, { customFields: { university: "Amity" } })) as any).customFields.course, "MBA", "the same change as a single edit by a person is not refused");
    await updateLead(admin, a4, { customFields: { university: "Manipal" } });

    // ---- "Don't run automations and webhooks for this change" (owner's answer 20)
    await q(`insert into "WebhookSubscription" (id, "tenantId", url, events, "isActive", "updatedAt") values ($1, $2, 'https://hooks.smoke.invalid/in', $3, true, now())`, [randomUUID(), tenantId, JSON.stringify(["LEAD_UPDATED", "OPPORTUNITY_UPDATED", "STAGE_CHANGED"])]);
    const appId = randomUUID();
    await q(`insert into "MarketplaceApp" (id, "tenantId", name, "ownerId", "webhookUrl", "isActive") values ($1, $2, 'Smoke app', $3, 'https://app.smoke.invalid/events', true)`, [appId, tenantId, admin.id]);
    await q(`insert into "TenantAppInstall" (id, "tenantId", "appId", status, "requestedBy") values ($1, $2, $3, 'INSTALLED', $4)`, [randomUUID(), tenantId, appId, admin.id]);
    for (const event of ["LEAD_UPDATED", "OPPORTUNITY_UPDATED", "STAGE_CHANGED"]) await q(`insert into "TenantAppEventSubscription" (id, "tenantId", "appId", "eventType") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, appId, event]);
    await createAutomation({ ...admin, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } }, {
      name: "On every lead change",
      trigger: { type: "LEAD_UPDATED" },
      isActive: true,
      workflow: {
        nodes: [{ id: "t", type: "custom", data: { type: "trigger", label: "Start" } }, { id: "task", type: "custom", data: { type: "create_task", label: "Task", title: "Look at the change" } }],
        edges: [{ id: "e1", source: "t", target: "task" }],
      },
    });
    // What an update set off for these records: webhook deliveries queued, automation runs (or queued events), connected-app events.
    const setOff = async (ids: string[]) => {
      const n = async (sql: string) => Number((await q(`select count(*)::int as n from ${sql}`, [tenantId, ids])).rows[0].n);
      return [
        await n(`"WebhookOutbox" where "tenantId" = $1 and payload ->> 'id' = any($2::text[])`),
        (await n(`"AutomationExecution" where "tenantId" = $1 and "entityId" = any($2::text[])`)) + (await n(`"AutomationEventBacklog" where "tenantId" = $1 and "entityId" = any($2::text[])`)),
        await n(`"TenantAppDelivery" where "tenantId" = $1 and payload ->> 'id' = any($2::text[])`),
      ];
    };
    const company = async (...ids: string[]) => Promise.all(ids.map(async (id) => (await leadRow(id))?.company ?? null));
    const q1 = await lead("Loud One", admin.id); const q2 = await lead("Loud Two", admin.id); const q3 = await lead("Quiet One", admin.id); const q4 = await lead("Quiet Two", admin.id);
    const loud = await apply(admin, { module: "LEAD", field: "company", value: "Loud Ltd", ids: [q1, q2] });
    equal([loud.changed, await setOff([q1, q2])], [2, [2, 2, 2]], "as before, each record of an ordinary run tells the webhook, the automation and the connected app");
    await refused(() => preview(rep, { module: "LEAD", field: "status", value: "CONTACTED", selection: { ids: [r1] }, quiet: true }), 403, /Only a workspace admin/, "someone who is not an admin can't ask for it in the preview");
    await refused(() => apply(rep, { module: "LEAD", field: "status", value: "CONTACTED", ids: [r1], quiet: true }), 403, /Only a workspace admin/, "nor at the change");
    equal([await statuses(r1), (await preview(rep, { module: "LEAD", field: "status", value: "CONTACTED", selection: { ids: [r1] }, quiet: false })).quiet], [["NEW"], false], "nothing was changed for them; without the tick their change is an ordinary one");
    const quietPreview = await preview(admin, { module: "LEAD", field: "company", value: "Quiet Ltd", selection: { ids: [q3, q4] }, quiet: true });
    equal([quietPreview.quiet, quietPreview.change, (await preview(admin, { module: "LEAD", field: "company", value: "Quiet Ltd", selection: { ids: [q3, q4] } })).quiet], [true, 2, false], "the preview says it will be used, and it is off unless asked for");
    const quietRun = await apply(admin, { module: "LEAD", field: "company", value: "Quiet Ltd", ids: [q3], quiet: true });
    await refused(() => apply(admin, { module: "LEAD", field: "company", value: "Quiet Ltd", ids: [q4], runId: quietRun.runId }), 409, /can't be continued/, "a batch without the tick can't join a quiet run");
    await refused(() => apply(admin, { module: "LEAD", field: "company", value: "Loud Ltd", ids: [q3], runId: loud.runId, quiet: true }), 409, /can't be continued/, "nor a quiet batch an ordinary one");
    const quietMore = await apply(admin, { module: "LEAD", field: "company", value: "Quiet Ltd", ids: [q4], runId: quietRun.runId, quiet: true });
    equal([quietRun.changed + quietMore.changed, await company(q3, q4), await setOff([q3, q4]), Number((await q(`select count(*)::int as n from "Task" where "tenantId" = $1 and "leadId" = any($2::text[])`, [tenantId, [q3, q4]])).rows[0].n)],
      [2, ["Quiet Ltd", "Quiet Ltd"], [0, 0, 0], 0], "an admin's quiet run changes the records and sets off no webhook, no automation and no connected-app event");
    equal([(await lines(q3, "company", admin.id)).map((row: any) => row.change), (await lines(q4, "company", admin.id)).length], [[{ before: null, after: "Quiet Ltd" }], 1], "each record still gets its own audit line");
    const quietRows = await runRows(quietRun.runId);
    equal([quietRows.map((row: any) => [row.action, row.after.quiet]), quietRows[0].after.name], [[["BULK_UPDATE", true], ["BULK_UPDATE", true]], "Company: Quiet Ltd (automations and webhooks not run)"], "the run's audit rows say it was used");
    const listedRuns = await changes(admin, "LEAD");
    equal([listedRuns.find((entry) => entry.id === quietRun.runId)?.quiet, listedRuns.find((entry) => entry.id === loud.runId)?.quiet], [true, false], "and so does the list of recent bulk changes");
    const quietUndo = await undo(admin, "LEAD", quietRun.runId);
    equal([quietUndo.restored, await company(q3, q4), await setOff([q3, q4]), (await runRows(quietRun.runId)).map((row: any) => [row.action, row.after.quiet]).at(-1), (await lines(q3, "company", admin.id)).length],
      [2, [null, null], [0, 0, 0], ["BULK_UNDO", true], 2], "the undo of a quiet run is quiet too, says so, and still writes each record's audit line");
    const loudUndo = await undo(admin, "LEAD", loud.runId);
    const afterLoudUndo = await setOff([q1, q2]);
    equal([loudUndo.restored, afterLoudUndo[0], afterLoudUndo[1]], [2, 4, 4], "the undo of an ordinary run tells the webhook and the automation again, as before");
    // Opportunities: a quiet stage move keeps its stage history and audit line, and tells nothing (stage-changed included).
    const quietStage = await apply(admin, { module: "OPPORTUNITY", field: "stageId", value: aWon, ids: [o1], note: "Corrected by an admin", quiet: true });
    equal([quietStage.changed, (await deal(o1)).stageId, await setOff([o1]), (await q(`select notes from "OpportunityStageHistory" where "opportunityId" = $1 and notes = 'Corrected by an admin'`, [o1])).rows.length, (await lines(o1, "stageId", admin.id)).length > 0],
      [1, aWon, [0, 0, 0], 1, true], "a quiet stage move writes the stage history and the audit line, and no opportunity-updated or stage-changed event");
    const loudStage = await undo(admin, "OPPORTUNITY", quietStage.runId);
    const loudPriority = await apply(admin, { module: "OPPORTUNITY", field: "priority", value: "HIGH", ids: [o1] });
    const afterPriority = await setOff([o1]);
    equal([loudStage.restored, (await deal(o1)).stageId, loudPriority.changed, afterPriority[0], afterPriority[2]], [1, aNew, 1, 1, 1], "its undo is quiet as well; an ordinary change of the same opportunity afterwards tells the webhook and the app once");

    // ---- another workspace
    const foreign = await preview(stranger, { module: "LEAD", field: "source", value: "Taken over", selection: { ids: [a1, r1] } });
    const foreignRun = await apply(stranger, { module: "LEAD", field: "source", value: "Taken over", ids: [a1, r1] });
    equal([foreign.change, groups(foreign.refused), foreignRun.changed, (await leadRow(a1)).source, (await leadRow(r1)).source], [0, [["GONE", 2, []]], 0, "Education fair", "Fair"], "another workspace finds none of these leads and changes none");
    equal([groups((await preview(stranger, { module: "OPPORTUNITY", field: "priority", value: "HIGH", selection: { ids: [o1] } })).refused), (await preview(stranger, { module: "LEAD", field: "source", value: "x", selection: { all: true } }).then(() => "answered", (error) => error.message))],
      [[["GONE", 1, []]], "No leads match any more. Reload the list."], "nor an opportunity, and its own select-all finds nothing of this workspace");
    await denied(() => preview(stranger, { module: "LEAD", field: "customFields.roll", value: "12345", selection: { ids: [a1] } }), "this workspace's custom field doesn't exist for it");
    equal([await changes(stranger, "LEAD"), await changes(stranger, "OPPORTUNITY"), await auditCount(`"userId" = $2`, [stranger.id])], [[], [], 0], "its list of bulk changes is empty, and it left no line in this workspace's audit log");
    await refused(() => undo(stranger, "LEAD", sourceRun.runId), 404, /wasn't found/, "and it can't undo a run of this workspace");

    // A workspace without statuses of its own keeps free text: "Hot lead" is stored as typed and still compared as one status.
    const theirs = randomUUID();
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, 'Their lead', 'NEW', $4, $4, now(), '{}')`, [theirs, otherTenantId, objects[otherTenantId].lead, stranger.id]);
    const hot = await apply(stranger, { module: "LEAD", field: "status", value: "Hot lead", ids: [theirs] });
    const hotAgain = await preview(stranger, { module: "LEAD", field: "status", value: "hot  lead", selection: { ids: [theirs] } });
    const hotUndo = await undo(stranger, "LEAD", hot.runId);
    equal([hot.changed, hotAgain.same, hotUndo.restored, (await q(`select status from "Lead" where id = $1`, [theirs])).rows[0].status, (await changes(admin, "LEAD")).some((entry) => entry.id === hot.runId)], [1, 1, 1, "NEW", false],
      "its own run changes, is recognised as the same status, undoes, and is not in the first workspace's list");

    console.log(`bulk-field-update-smoke: ${checks} checks passed`);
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
