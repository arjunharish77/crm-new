/**
 * Local-only real-database check that a merge happens once and whole, and that undoing it destroys nothing
 * (audit of January 2027, INT-08 and INT-09):
 *   - a workspace that blocks duplicate phones can still merge two leads and keep the other one's phone;
 *   - a failure anywhere in a merge leaves both records, their history and the match as they were;
 *   - an edit somebody saves while the merge runs is kept; two presses at once make one merge;
 *   - undoing a merge puts back only what the merge changed and nobody changed since, names what it kept,
 *     and does so for merge records written before this change too; opportunities and cases as well;
 *   - call campaign people follow the kept lead, one place per campaign, and go back when it is undone;
 *   - a call or WhatsApp message from a number only the merged-away lead had finds the kept lead.
 * Temporary workspace, removed afterwards.
 *
 * Run it on a DISPOSABLE cluster:   tsx scripts/merge-once-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createManualDedupeMatchForTenant, listMergeAuditsForTenant, mergeRecordsForTenant, unmergeForTenant } from "../src/lib/repositories/dedupe-postgres";
import { createLeadForTenant, updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { getInboundCallerContextForTenant, scopeInboundCallerContext } from "../src/lib/server/inbound-caller-context";
import { callerLeadOwner } from "../src/lib/server/telephony-agents";
import { findSingleLeadByPhone } from "../src/lib/server/telephony-lead-match";
import { getAgentPopupContextForTenant } from "../src/lib/server/telephony-settings";
import { findLeadByPhone, leadsWithPhone } from "../src/lib/server/whatsapp/store";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

// Children before parents, without a hand-kept list: pass over every workspace table until nothing is left.
async function removeWorkspaces(q: (sql: string, args?: unknown[]) => Promise<any[]>, ids: string[]) {
  const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name as string);
  for (let pass = 0; pass < 6; pass++) {
    for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [ids]).catch(() => undefined);
    if (await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).then(() => true, () => false)) return;
  }
  console.warn("cleanup: the temporary workspace was not fully removed");
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) {
    assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    // On GitHub Actions the default port is CI's own throwaway database (the "Database smoke tests" step).
    if (process.env.GITHUB_ACTIONS !== "true") assert.notEqual(new URL(url).port || "5432", "5432", "A disposable cluster on its own port is required");
  }
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (run: Promise<unknown>, code: RegExp, label: string) => { await assert.rejects(run, (error: unknown) => error instanceof Error && code.test(error.message), label); checks++; };

  const tenantId = randomUUID();
  const n = String(Date.now()).slice(-4) + String(process.pid % 100).padStart(2, "0");
  let serial = 0;
  const number = () => `+9198${n}${String(serial++).padStart(2, "0")}`;
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [tenantId, `Merge once smoke ${n}`]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata" } }]);
    const objectId = randomUUID(), fieldId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "updatedAt") values ($1, $2, $3, 'course', 'Course wanted', 'TEXT', true, now())`, [fieldId, tenantId, objectId]);
    const person = async (name: string, permissions: Record<string, unknown>) => {
      const [id, roleId] = [randomUUID(), randomUUID()];
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `${name} role`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now())`, [id, tenantId, `once.${id.slice(0, 8)}@smoke.invalid`, name, roleId]);
      return (await getCurrentUserById(id)) as any;
    };
    const admin = await person("Admin", { modules: { admin: "full" }, recordAccess: "ALL", isTenantAdmin: true });
    const counsellor = await person("Counsellor", { modules: { leads: "full", opportunities: "full" }, recordAccess: "OWN" });
    const noPhones = await person("No phones", { modules: { leads: "full", opportunities: "full", telephony: "full" }, recordAccess: "ALL", fieldPermissions: { leads: { phone: "hidden" } } });
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: user.id, roleId: user.roleId ?? null }, run);
    const lead = async (name: string, phone: string | null, more: Record<string, unknown> = {}, ownerId = admin.id): Promise<string> =>
      (await as(admin, () => createLeadForTenant(admin, { name, phone, ...more }, null, undefined, { ownerId }))).id;
    const pair = async (type: "LEAD" | "OPPORTUNITY" | "CASE", ids: string[]): Promise<string> => {
      if (type !== "CASE") return (await as(admin, () => createManualDedupeMatchForTenant(admin, type, ids))).id;
      const id = randomUUID();
      await q(`insert into "DedupeMatch" (id, "tenantId", "entityType", "recordIds", "matchedRuleType", status) values ($1, $2, 'CASE', $3, 'SAME_REQUESTER_EMAIL_OPEN', 'PENDING')`, [id, tenantId, [...ids].sort()]);
      return id;
    };
    const merge = (matchId: string, survivorId: string, loserId: string, keepFrom: Record<string, string> = {}, user = admin) => as(admin, () => mergeRecordsForTenant(user, { matchId, survivorId, loserId, keepFrom })) as Promise<any>;
    const undo = (mergeAuditId: string) => as(admin, () => unmergeForTenant(admin, mergeAuditId)) as Promise<any>;
    const rowOf = async (table: string, id: string) => (await q(`select to_jsonb(t) as row from "${table}" t where id::text = $1`, [id]))[0]?.row;
    const some = async (id: string, keys: string[], table = "Lead") => { const row = await rowOf(table, id); return keys.map((key) => row[key]); };
    const kept = (result: any) => (result.kept ?? []).map((field: any) => field.label).sort();

    // ---- The workspace blocks duplicate phones, and the kept lead takes the other one's phone ----
    await q(`insert into "DuplicateRule" (id, "tenantId", entity, name, fields, action, enabled) values ($1, $2, 'Lead', 'Same phone', array['phone'], 'BLOCK', true)`, [randomUUID(), tenantId]);
    const [oldPhone, newPhone] = [number(), number()];
    const a = await lead("Asha Old", oldPhone, { company: "Old school" }), b = await lead("Asha New", newPhone, { company: "New school" });
    const ab = await pair("LEAD", [a, b]);
    const abMerged = await merge(ab, a, b, { phone: b, name: a, company: a });
    equal(await some(a, ["name", "phone", "phoneNational", "company", "mergedIntoId"]), ["Asha Old", newPhone, newPhone.slice(3), "Old school", null], "duplicate rule: the kept lead takes the other one's phone");
    equal((await rowOf("Lead", b)).mergedIntoId, a, "and the other lead is merged into it");
    equal(await some(ab, ["status", "resolvedMergeAuditId"], "DedupeMatch"), ["MERGED", abMerged.mergeAuditId], "the match names its merge record");
    // Undone under the same rule: the phone goes back before the other lead does.
    equal(kept(await undo(abMerged.mergeAuditId)), [], "undoing it keeps nothing back");
    equal([await some(a, ["phone", "phoneNational"]), await some(b, ["phone", "mergedIntoId"])], [[oldPhone, oldPhone.slice(3)], [newPhone, null]], "and each lead has its own phone again");

    // A third lead really has that number: refused, and nothing has happened.
    const third = number(), c = await lead("Chitra", third), e = await lead("Esha", number()), f = await lead("Farah", null);
    await q(`update "DuplicateRule" set enabled = false where "tenantId" = $1`, [tenantId]);
    await as(admin, () => updateLeadForTenant(admin, f, { phone: third }));
    await q(`update "DuplicateRule" set enabled = true where "tenantId" = $1`, [tenantId]);
    const ef = await pair("LEAD", [e, f]);
    const untouched = async (ids: string[], matchId: string) => JSON.stringify([await q(`select * from "Lead" where id = any($1::text[]) order by id`, [ids]), await q(`select * from "Task" where "leadId" = any($1::text[]) order by id`, [ids]), await rowOf("DedupeMatch", matchId), await q(`select count(*) from "MergeAudit" where "tenantId" = $1`, [tenantId])]);
    await q(`insert into "Task" (id, "tenantId", title, "ownerId", "createdBy", "leadId", "updatedAt") values ($1, $2, 'Call back', $3, $3, $4, now())`, [randomUUID(), tenantId, admin.id, f]);
    let before = await untouched([e, f], ef);
    await refused(merge(ef, e, f, { phone: f }), /^DUPLICATE_RULE_BLOCK/, "a third lead with that phone stops the merge");
    equal(await untouched([e, f], ef), before, "and both leads, the task and the match are as they were");
    equal((await rowOf("Lead", c)).phone, third, "the third lead keeps its phone");
    await q(`delete from "DuplicateRule" where "tenantId" = $1`, [tenantId]);

    // ---- The very last step fails (an audit line for somebody who isn't here): everything is undone ----
    before = await untouched([e, f], ef);
    await refused(merge(ef, e, f, {}, { ...admin, id: randomUUID() }), /AUDIT_ACTOR_SCOPE_INVALID/, "a failure at the end of the merge");
    equal(await untouched([e, f], ef), before, "leaves nothing behind: no moved task, no merged lead, the match still waits");

    // ---- Somebody saves the kept lead while the merge runs ----
    const other = await pool.connect();
    await other.query("begin");
    await other.query(`update "Lead" set company = 'Typed meanwhile', "updatedAt" = now() where id = $1`, [e]);
    const waiting = merge(ef, e, f, { phone: f, name: e });
    await new Promise((resolve) => setTimeout(resolve, 400));
    await other.query("commit");
    other.release();
    const efMerged = await waiting;
    equal(await some(e, ["company", "phone"]), ["Typed meanwhile", third], "an edit saved while the merge ran is kept, and the chosen phone is taken");
    equal(Object.keys((await rowOf("MergeAudit", efMerged.mergeAuditId)).fieldChoices).sort(), ["phone", "phoneCountryCode", "phoneNational", "phoneReviewReason"], "the merge record names only what the merge changed");
    await refused(merge(ef, e, f), /^DEDUPE_MATCH_NOT_PENDING$/, "the same match can't be merged again");

    // ---- Two presses at once, and the same records through two matches ----
    const [g, h, i] = [await lead("Gita", number()), await lead("Gita K", number()), await lead("Gita Kumar", number())];
    const gh = await pair("LEAD", [g, h]);
    const both = await Promise.allSettled([merge(gh, g, h), merge(gh, h, g)]);
    equal(both.map((result) => result.status === "fulfilled" ? "merged" : result.reason.message).sort(), ["DEDUPE_MATCH_NOT_PENDING", "merged"], "two presses at once: one merge, the other is refused");
    const live = (await q(`select id from "Lead" where id = any($1::text[]) and "mergedIntoId" is null`, [[g, h]])).map((row) => row.id);
    equal([live.length, (await q(`select count(*)::int as n from "MergeAudit" where "tenantId" = $1 and "survivorId" = any($2::text[])`, [tenantId, [g, h]]))[0].n], [1, 1], "one of the two leads is left, with one merge record");
    const [j, k] = [await lead("Jaya", number()), await lead("Jaya S", number())];
    const overlapping = [await pair("LEAD", [i, j]), await pair("LEAD", [j, k]), await pair("LEAD", [i, k])];
    const three = await Promise.allSettled([merge(overlapping[0], i, j), merge(overlapping[1], j, k), merge(overlapping[2], k, i)]);
    const reasons = three.map((result) => result.status === "fulfilled" ? "merged" : result.reason.message);
    equal(reasons.every((reason) => ["merged", "RECORD_NOT_FOUND"].includes(reason)) && reasons.includes("merged"), true, `three overlapping merges at once never block each other (${reasons.join(", ")})`);
    equal((await q(`select count(*)::int as n from "Lead" a join "Lead" b on b.id = a."mergedIntoId" and b."mergedIntoId" = a.id where a."tenantId" = $1`, [tenantId]))[0].n, 0, "and no two leads are merged into each other");

    // A lead in the recycle bin is not merged: what it held would be lost with it, or a live lead would go there.
    const [binned, alive] = [await lead("Meena", number()), await lead("Meena R", number())];
    const withBinned = await pair("LEAD", [binned, alive]);
    await q(`update "Lead" set "deletedAt" = now() where id = $1`, [binned]);
    await refused(merge(withBinned, binned, alive), /^RECORD_NOT_FOUND$/, "a lead in the recycle bin can't be merged");
    equal([(await rowOf("Lead", alive)).mergedIntoId, (await rowOf("DedupeMatch", withBinned)).status], [null, "PENDING"], "and the other lead and the match stay as they were");

    // ---- Undone after people worked with the kept lead ----
    const [ravi, ravi2] = [await lead("Ravi One", number(), { email: "ravi1@smoke.invalid", company: "Left", source: "Fair" }), await lead("Ravi Two", number(), { email: "ravi2@smoke.invalid", company: "Right", source: "Website" }, counsellor.id)];
    await q(`insert into "CustomFieldValue" (id, "tenantId", "objectType", "fieldDefinitionId", "recordId", "valueString", "updatedAt") values ($1, $2, 'lead', $3, $4, 'BBA', now() - interval '1 day')`, [randomUUID(), tenantId, fieldId, ravi2]);
    const [stays, moved] = [randomUUID(), randomUUID()];
    for (const id of [stays, moved]) await q(`insert into "Task" (id, "tenantId", title, "ownerId", "createdBy", "leadId", "updatedAt") values ($1, $2, 'Call back', $3, $3, $4, now())`, [id, tenantId, admin.id, ravi2]);
    const [raviPhone, raviEmail] = await some(ravi, ["phone", "email"]);
    const raviMatch = await pair("LEAD", [ravi, ravi2]);
    const raviMerged = await merge(raviMatch, ravi, ravi2, { name: ravi2, email: ravi2, phone: ravi2, company: ravi, source: ravi2, ownerId: ravi2, status: ravi });
    const typed = number();
    await as(admin, () => updateLeadForTenant(admin, ravi, { name: "Ravi Kumar", phone: typed, company: "Typed later" }));
    await q(`update "CustomFieldValue" set "valueString" = 'MBA', "updatedAt" = now() + interval '1 minute' where "recordId" = $1`, [ravi]);
    await q(`update "Task" set "leadId" = $2 where id = $1`, [moved, c]);
    const raviUndone = await undo(raviMerged.mergeAuditId);
    equal(await some(ravi, ["name", "phone", "phoneNational", "company"]), ["Ravi Kumar", typed, typed.slice(3), "Typed later"], "undone: what people typed since stays");
    equal(await some(ravi, ["email", "source", "ownerId"]), [raviEmail, "Fair", admin.id], "what the merge changed and nobody touched goes back");
    equal(kept(raviUndone), ["Company", "Course wanted", "Name", "Phone"], "and the kept changes are named");
    equal(JSON.stringify(raviUndone).includes(typed), false, "by their names only, never their values");
    equal([(await rowOf("Lead", ravi2)).mergedIntoId, (await rowOf("Task", stays)).leadId, (await rowOf("Task", moved)).leadId], [null, ravi2, c], "the other lead is back with its task; a task somebody moved to a third lead stays there");
    equal((await q(`select "recordId", "valueString" from "CustomFieldValue" where "tenantId" = $1`, [tenantId])).map((row) => [row.recordId, row.valueString]), [[ravi, "MBA"]], "a custom field changed since stays with the lead it was changed on");
    await refused(undo(raviMerged.mergeAuditId), /^ALREADY_UNMERGED$/, "a merge is undone once");
    equal(raviPhone !== typed, true, "(the typed phone was a new one)");

    // ---- Merged on, then only the first merge undone: a custom field nobody changed goes back, also after a save of the same value ----
    const custom = (id: string) => q(`select "valueString" as value from "CustomFieldValue" where "tenantId" = $1 and "recordId" = $2`, [tenantId, id]).then((rows) => rows[0]?.value ?? null);
    const merging = (id: string, minutes: number) => q(`update "MergeAudit" set "createdAt" = now() - make_interval(mins => $2) where id = $1`, [id, minutes]);
    const [uma, uma2, uma3] = [await lead("Uma", number()), await lead("Uma K", number()), await lead("Uma K N", number())];
    await as(admin, () => updateLeadForTenant(admin, uma, { customFields: { course: "BBA" } }));
    await q(`update "CustomFieldValue" set "updatedAt" = now() - interval '1 day' where "recordId" = $1`, [uma]);
    const umaFirst = await merge(await pair("LEAD", [uma, uma2]), uma2, uma);
    await merging(umaFirst.mergeAuditId, 10);
    const umaSecond = await merge(await pair("LEAD", [uma2, uma3]), uma3, uma2);
    await as(admin, () => updateLeadForTenant(admin, uma3, { customFields: { course: "BBA" } }));
    equal([await custom(uma3), kept(await undo(umaFirst.mergeAuditId)), await custom(uma), await custom(uma3)], ["BBA", [], "BBA", null], "merged twice, the first merge undone: the custom field goes back to its lead, and nothing is called changed");
    await undo(umaSecond.mergeAuditId);

    // ---- A merge record from before this change: every field is in it, the phone without its parts ----
    const [meera, meera2] = [await lead("Meera", number(), { company: "First" }), await lead("Meera Old", number(), { company: "Second" })];
    const [meeraPhone] = await some(meera, ["phone"]);
    const meeraMerged = await merge(await pair("LEAD", [meera, meera2]), meera, meera2, { name: meera, company: meera2, phone: meera2 });
    const asItWas = await rowOf("Lead", meera);
    await q(`update "MergeAudit" set "fieldChoices" = $2, "survivorSnapshotBefore" = "survivorSnapshotBefore" - 'phoneCountryCode' - 'phoneNational', "repointedRows" = '{"repointed": [], "deleted": []}' where id = $1`,
      [meeraMerged.mergeAuditId, Object.fromEntries(["name", "email", "phone", "company", "source", "status", "ownerId", "tags", "phoneCountryCode", "phoneNational", "phoneReviewReason"].map((key) => [key, asItWas[key]]))]);
    await as(admin, () => updateLeadForTenant(admin, meera, { source: "Fair", company: "Typed later" }));
    equal(kept(await undo(meeraMerged.mergeAuditId)), ["Company", "Source"], "an old merge record: the later changes are named");
    equal(await some(meera, ["name", "phone", "phoneNational", "company", "source"]), ["Meera", meeraPhone, meeraPhone.slice(3), "Typed later", "Fair"], "and only what that merge changed goes back");
    const [nila, nila2] = [await lead("Nila", number()), await lead("Nila R", number())];
    const nilaMerged = await merge(await pair("LEAD", [nila, nila2]), nila, nila2);
    equal((await Promise.allSettled([undo(nilaMerged.mergeAuditId), undo(nilaMerged.mergeAuditId)])).map((result) => result.status === "fulfilled" ? "undone" : result.reason.message).sort(), ["ALREADY_UNMERGED", "undone"], "two presses on Undo: it is undone once");

    // ---- Opportunities and cases go the same way ----
    const typeId = randomUUID(), stageId = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [typeId, tenantId, objectId]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now())`, [stageId, tenantId, typeId]);
    const opportunity = async (title: string, amount: number, close: string) => {
      const id = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "expectedCloseDate", "ownerId", tags, "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, array['a', 'b'], now())`, [id, tenantId, objectId, c, typeId, stageId, title, amount, close, admin.id]);
      return id;
    };
    const [o1, o2] = [await opportunity("MBA", 1000, "2027-03-01"), await opportunity("MBA 2027", 2500.5, "2027-04-01")];
    const closeBefore = await some(o1, ["amount", "expectedCloseDate", "title"], "Opportunity");
    const oppMerged = await merge(await pair("OPPORTUNITY", [o1, o2]), o1, o2, { title: o2, amount: o2, expectedCloseDate: o2 });
    equal(Object.keys((await rowOf("MergeAudit", oppMerged.mergeAuditId)).fieldChoices).sort(), ["amount", "expectedCloseDate", "title"], "opportunities: only the differing fields are written (the same labels and owner are not)");
    await q(`update "Opportunity" set title = 'MBA, January intake' where id = $1`, [o1]);
    equal(kept(await undo(oppMerged.mergeAuditId)), ["Name"], "undone: the new name is kept");
    equal(await some(o1, ["amount", "expectedCloseDate", "title"], "Opportunity"), [closeBefore[0], closeBefore[1], "MBA, January intake"], "amount and closing date go back");
    const caseIds = { type: randomUUID(), status: randomUUID(), priority: randomUUID() };
    await q(`insert into "CaseType" (id, "tenantId", name) values ($1, $2, 'Question')`, [caseIds.type, tenantId]);
    await q(`insert into "CaseStatus" (id, "tenantId", name, category, "isClosedStatus") values ($1, $2, 'Open', 'OPEN', false)`, [caseIds.status, tenantId]);
    await q(`insert into "CasePriority" (id, "tenantId", name) values ($1, $2, 'Normal')`, [caseIds.priority, tenantId]);
    const ticket = async (caseNumber: number, subject: string) => {
      const id = randomUUID();
      await q(`insert into "Case" (id, "tenantId", "caseNumber", subject, "typeId", "statusId", "priorityId", "requesterEmail", "createdBy") values ($1, $2, $3, $4, $5, $6, $7, 'asker@smoke.invalid', $8)`, [id, tenantId, caseNumber, subject, caseIds.type, caseIds.status, caseIds.priority, admin.id]);
      return id;
    };
    const [t1, t2] = [await ticket(1, "Fees"), await ticket(2, "Fees and hostel")];
    const caseMerged = await merge(await pair("CASE", [t1, t2]), t1, t2, { subject: t2 });
    equal([(await rowOf("Case", t1)).subject, (await rowOf("Case", t2)).mergedIntoId], ["Fees and hostel", t1], "cases merge the same way");
    equal([kept(await undo(caseMerged.mergeAuditId)), (await rowOf("Case", t1)).subject, (await rowOf("Case", t2)).mergedIntoId], [[], "Fees", null], "and come apart again");

    // ---- Call campaigns: the kept lead has one place in each ----
    const [p, r] = [await lead("Priya", number(), {}, counsellor.id), await lead("Priya N", number())];
    const campaigns: string[] = [];
    for (const name of ["Only the other lead", "Callback promised to the other", "Kept lead done already", "Both waiting", "A voice bot calls them"]) {
      const id = randomUUID();
      campaigns.push(id);
      await q(`insert into "CallCampaign" (id, "tenantId", name, module, "audienceType", status) values ($1, $2, $3, 'LEAD', 'MANUAL', 'ACTIVE')`, [id, tenantId, name]);
    }
    const member = (campaign: number, leadId: string, status: string, attempts = 0) => q(`insert into "CallCampaignMember" (id, "tenantId", "campaignId", "leadId", status, attempts, "nextEligibleAt") values ($1, $2, $3, $4, $5, $6, $7)`, [randomUUID(), tenantId, campaigns[campaign], leadId, status, attempts, status === "CALLBACK_SCHEDULED" ? "2027-02-01T05:00:00Z" : null]);
    await member(0, r, "PENDING");
    await member(1, p, "PENDING"); await member(1, r, "CALLBACK_SCHEDULED", 1);
    await member(2, p, "COMPLETED", 2); await member(2, r, "PENDING");
    await member(3, p, "PENDING"); await member(3, r, "PENDING");
    await member(4, p, "QUEUED", 1); await member(4, r, "QUEUED", 1);
    const [botId, botCallId] = [randomUUID(), randomUUID()];
    await q(`insert into "VoiceBot" (id, "tenantId", name) values ($1, $2, 'Caller')`, [botId, tenantId]);
    await q(`insert into "VoiceBotCall" (id, "tenantId", "botId", trigger, phone, status, "leadId", "campaignMemberId") select $1, $2, $3, 'CAMPAIGN', '+919000000002', 'QUEUED', m."leadId", m.id from "CallCampaignMember" m where m."campaignId" = $4 and m."leadId" = $5`, [botCallId, tenantId, botId, campaigns[4], r]);
    const members = () => q(`select id, "campaignId", "leadId", status, attempts, "assignedTo", "nextEligibleAt", "createdAt" from "CallCampaignMember" where "tenantId" = $1 order by id`, [tenantId]);
    const membersBefore = await members();
    const priyaMerged = await merge(await pair("LEAD", [p, r]), p, r, { phone: p, ownerId: p });
    const after = await members();
    equal(campaigns.map((id) => after.filter((row) => row.campaignId === id).map((row) => [row.leadId === p ? "kept" : "other", row.status, row.attempts])),
      [[["kept", "PENDING", 0]], [["kept", "CALLBACK_SCHEDULED", 1]], [["kept", "COMPLETED", 2]], [["kept", "PENDING", 0]], [["kept", "QUEUED", 1]]], "call campaigns: one place each, with whichever lead had got further");
    equal((await rowOf("VoiceBotCall", botCallId)).status, "CANCELLED", "a voice bot doesn't call the same person a second time for the place that went");

    // ---- A number only the merged-away lead had ----
    const [priyaPhone, gonePhone] = [(await rowOf("Lead", p)).phone, (await rowOf("Lead", r)).phone];
    const finds = async (phone: string) => ({
      call: (await as(admin, () => findSingleLeadByPhone(tenantId, phone)))?.id ?? null,
      whatsapp: [await leadsWithPhone(pool, tenantId, phone), await findLeadByPhone(pool, tenantId, phone)],
      window: (await as(admin, () => getInboundCallerContextForTenant(admin, phone))).leadMatches.map((row: any) => row.id),
      rings: await as(admin, () => callerLeadOwner(tenantId, phone)).then((owner) => owner.found ? [owner.leadId, owner.ownerId] : owner.reason),
      popup: (await as(admin, () => getAgentPopupContextForTenant(admin, { phoneNumber: phone }))).lead?.id ?? null,
    });
    const isPriya = { call: p, whatsapp: [[p], p], window: [p], rings: [p, counsellor.id], popup: p };
    equal(await finds(gonePhone), isPriya, "a number only the merged-away lead had finds the kept lead: call, WhatsApp, window, who it rings, pop-up");
    equal(await finds(priyaPhone), isPriya, "the kept lead's own number still does");
    const nobody = { call: null, whatsapp: [[], null], window: [], rings: "LEAD_NOT_FOUND", popup: null };
    equal(await finds("+919000000001"), nobody, "an unknown number finds nobody");
    // Whoever may not see phone numbers doesn't learn the second one.
    const window = await as(noPhones, async () => scopeInboundCallerContext(noPhones, await getInboundCallerContextForTenant(noPhones, gonePhone)));
    equal([window.leadMatches.map((row: any) => [row.id, row.phone]), window.phoneNumber, JSON.stringify(window).includes(gonePhone.slice(3))], [[[p, null]], "", false], "without the right to see phones, the call window names the person and no number");
    equal((await as(noPhones, () => getAgentPopupContextForTenant(noPhones, { phoneNumber: gonePhone }))).lead, null, "and typing that number doesn't tell whose it was");
    equal((await as(counsellor, () => getAgentPopupContextForTenant(counsellor, { phoneNumber: gonePhone }))).lead?.id ?? null, p, "the kept lead's owner finds it");
    equal(JSON.stringify(await as(admin, () => listMergeAuditsForTenant(admin, "LEAD"))).includes(gonePhone.slice(3)), false, "nor does the merge history send the saved records to the screen");
    // Merged on: the last lead of the chain. And a lead that has the number today comes first.
    const s = await lead("Priya Nair", number());
    const onward = await merge(await pair("LEAD", [p, s]), s, p, { phone: s, ownerId: s });
    equal((await finds(gonePhone)).call, s, "after a second merge the number finds the lead that is left");
    await undo(onward.mergeAuditId);
    const today = await lead("Somebody else", gonePhone);
    equal([(await finds(gonePhone)).call, (await finds(gonePhone)).whatsapp], [today, [[today], today]], "a lead that has the number today comes before an old merge");
    await q(`update "Lead" set "deletedAt" = now() where id = any($1::text[])`, [[today, p]]);
    equal(await finds(gonePhone), nobody, "a deleted lead is never found this way");
    await q(`update "Lead" set "deletedAt" = null where id = $1`, [p]);

    await undo(priyaMerged.mergeAuditId);
    equal(await members(), membersBefore.map((row) => (row.campaignId === campaigns[4] && row.leadId === r ? { ...row, status: "PENDING" } : row)), "undone: every campaign has the two leads' places back as they were; the withdrawn bot call waits again");
    equal((await finds(gonePhone)).call, r, "and the number is the other lead's again");

    console.log(`Merge once smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    await removeWorkspaces(q, [tenantId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
