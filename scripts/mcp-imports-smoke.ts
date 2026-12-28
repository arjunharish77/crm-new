/**
 * Local-only real-database check of "Import help" for AI apps (28 Dec 2026, docs/crm/modules/mcp.md): an app
 * checks a list of leads and prepares an import, and nothing is imported until an admin starts it in the CRM.
 * It tries everything that works through imports on the waiting one. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/mcp-imports-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import * as approveRoute from "../src/app/api/integrations/csv/jobs/[id]/approve/route";
import * as rejectRoute from "../src/app/api/integrations/csv/jobs/[id]/reject/route";
import * as rowsRoute from "../src/app/api/integrations/csv/jobs/[id]/rows/route";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { signAuthToken } from "../src/lib/server/auth";
import { failStaleImportJob, getImportJobReportForTenant, listImportJobsForTenant, processImportJob } from "../src/lib/server/crm";
import { isTransferInQueue } from "../src/lib/server/job-queue";
import { createAgent } from "../src/lib/server/mcp/agents";
import { closeForgottenImports, MAX_WAITING } from "../src/lib/server/mcp/imports";
import { createUserSession } from "../src/lib/server/sessions";
import { recoverStaleTransfers } from "../src/lib/server/transfer-recovery";
import { importsModule } from "../src/mcp/modules/imports";
import { as, connect, localPool, mcpFixtures, rpc, tool, type Person } from "./lib/mcp-smoke";

const NOT_FOR_YOU = "This tool isn't available to this account.";
const NAMES = importsModule.tools.map((entry) => entry.name);
const [PHONE_A, PHONE_B] = ["9833344455", "9833344466"];

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  try {
    const [tenantId, other] = [await make.workspace("MCP smoke imports"), await make.workspace("MCP smoke imports other")];
    const [admin, second, stranger] = [await make.admin(tenantId), await make.admin(tenantId), await make.admin(other)];
    const rep = await make.person(tenantId, "rep", { recordAccess: "ALL", modules: { leads: "full" } });
    const partner = await make.person(tenantId, "partner", { recordAccess: "OWN", isPartnerRole: true });
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Hides', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { budget: "hidden", company: "hidden", source: "readonly" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [second.id, template]);
    for (const [key, label, type, options] of [["budget", "Budget", "NUMBER", null], ["course", "Course", "DROPDOWN", ["MBA", "BBA"]], ["cf_pan", "PAN number", "TEXT", null], ["cf_ok", "WhatsApp consent", "BOOLEAN", null]] as const) {
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, options, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, true, true, now())`, [randomUUID(), tenantId, make.of(tenantId).objects.lead, key, label, type, options ? JSON.stringify(options) : null]);
    }
    await make.lead(rep, "Asha Already", null, "asha.imports@smoke.invalid");
    await make.lead(stranger, "Zorb Elsewhere", null, "bina.imports@smoke.invalid");
    // Contacts stay hidden from AI apps here (the default), and rows can still be prepared.
    await make.open(admin, [admin, second, rep, partner], "CHANGE", { changesEnabled: true });
    await make.open(stranger, [stranger], "CHANGE", { changesEnabled: true });
    const pass = { admin: (await connect(admin)).pass, second: (await connect(second)).pass, rep: (await connect(rep)).pass, stranger: (await connect(stranger)).pass };
    const names = async (key: string) => ((await rpc(key, "tools/list")).json.result.tools as Array<{ name: string }>).map((entry) => entry.name);
    const works = async (key: string, name: string, args: Record<string, unknown> = {}) => {
      const answer = await tool(key, name, args);
      check(answer.ok, `${name} works: ${answer.text.slice(0, 500)} ${answer.status}`);
      return answer.data;
    };
    const refuses = async (key: string, name: string, args: Record<string, unknown>, words: RegExp | string, label: string) => {
      const answer = await tool(key, name, args);
      check(!answer.ok && (typeof words === "string" ? answer.text === words : words.test(answer.text)), `${label}: ${answer.text.slice(0, 500)} ${answer.status}`);
      return answer.text;
    };
    const tokenFor = async (who: Person) => {
      const session = await createUserSession({ userId: who.id, tenantId: who.tenantId, userAgent: "mcp-imports-smoke", ipAddress: "127.0.0.1" } as any);
      return signAuthToken({ sub: who.id, tenantId: who.tenantId, sid: session.id } as any, { expiresIn: "1h" });
    };
    const press = async (handler: unknown, who: Person, id: string, method = "POST") => {
      const token = await tokenFor(who);
      return runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: null, requestScoped: true } as any, async () => {
        const response = await (handler as (request: Request, context: any) => Promise<Response>)(new Request("http://localhost/api/integrations/csv/jobs", { method, headers: { "x-forwarded-for": "127.0.0.1", authorization: `Bearer ${token}` } }), { params: Promise.resolve({ id }) });
        return { status: response.status, body: await response.json() as any };
      });
    };
    const job = async (id: string) => (await q(`select * from "ImportJob" where id = $1`, [id])).rows[0];
    const leads = async (tenant = tenantId) => Number((await q(`select count(*)::int as count from "Lead" where "tenantId" = $1`, [tenant])).rows[0].count);

    // --- Who is offered it: workspace admins, never an agent ---
    check((await names(pass.admin)).filter((name) => NAMES.includes(name)).length === NAMES.length, "an admin has the three tools");
    check(!(await names(pass.rep)).some((name) => NAMES.includes(name)), "a counsellor who sees every lead has none");
    for (const name of NAMES) await refuses(pass.rep, name, { listName: "x", columns: ["name"], rows: [{ values: ["x"] }] }, NOT_FOR_YOU, `${name} as a counsellor`);
    await assert.rejects(() => connect(partner), "a partner can't connect"); checks++;
    await assert.rejects(() => as(admin, () => createAgent(admin as any, { name: "Import desk", responsibleId: admin.id, confirmerId: null, records: "ALL", recordsOfId: null, templateId: null, tools: ["prepare_lead_import"], showContacts: true, limits: {} })), "an agent can't be given it"); checks++;

    // --- The fields ---
    const described = await works(pass.admin, "describe_lead_import");
    const fields = (answer: any) => answer.fields.map((entry: any) => entry.field) as string[];
    check(["name", "phone", "email", "status", "customFields.course", "customFields.budget"].every((name) => fields(described).includes(name)), `the fields: ${JSON.stringify(described)}`);
    check(described.fields.find((entry: any) => entry.field === "customFields.course").choices.join() === "MBA,BBA" && described.rowsPerPart === 200, "their choices and the size of a part");
    check(!fields(described).some((name) => /cf_|doNot|owner/i.test(name)) && described.leftOut.fields.includes("WhatsApp consent"), "consent, identity numbers and the owner are left out, and it says so");
    const narrow = await works(pass.second, "describe_lead_import");
    check(!/budget|company|"source"/i.test(JSON.stringify(narrow)), `hidden and read-only fields aren't named: ${JSON.stringify(narrow)}`);

    // --- Checking ---
    const columns = ["name", "phone", "email", "customFields.course"];
    const good = [
      { values: ["Bina Import", PHONE_A, "bina.imports@smoke.invalid", "mba"] },
      { values: ["Asha Import", null, "ASHA.imports@smoke.invalid", null] },
      { values: ["Chitra Import", `+91 ${PHONE_B}`, null, "BBA"] },
      { values: ["Bina Again", null, "bina.imports@smoke.invalid", null] },
    ];
    const checked = await works(pass.admin, "check_lead_import", { columns, rows: [...good, { values: ["", "123", "zorb(at)smoke", "Zorbcourse"] }] });
    check(checked.wouldAdd === 2 && checked.wouldSkip === 2 && checked.haveProblems === 1 && checked.skippedRows.join() === "2,4", `the counts; another workspace's lead is no duplicate: ${JSON.stringify(checked)}`);
    check(checked.problems.length === 4 && checked.problems.every((entry: any) => entry.row === 5), "problems by row and field");
    check(!/Bina|Asha|Chitra|smoke\.invalid|98333|zorb|"123"/i.test(JSON.stringify(checked)), "no name, number or address comes back");
    check((await q(`select 1 from "ImportJob" where "tenantId" = $1`, [tenantId])).rows.length === 0, "checking saves nothing");
    for (const column of ["doNotEmail", "doNotWhatsapp", "customFields.cf_ok"]) await refuses(pass.admin, "prepare_lead_import", { listName: "Fair", columns: ["name", column], rows: [{ values: ["Zorb", true] }] }, /(can't set|no field)/, `${column} can't be set`);
    const hidden = await refuses(pass.second, "check_lead_import", { columns: ["name", "customFields.budget"], rows: [{ values: ["Zorb", 5] }] }, /There is no field/, "a hidden field");
    check(hidden.replace("customFields.budget", "X") === (await refuses(pass.second, "check_lead_import", { columns: ["name", "customFields.nosuch"], rows: [{ values: ["Zorb", 5] }] }, /There is no field/, "a field that isn't there")).replace("customFields.nosuch", "X"), "a hidden field reads like one that doesn't exist");

    // --- Preparing: it waits, whatever tries to pick it up ---
    const before = await leads();
    const bad = await refuses(pass.admin, "prepare_lead_import", { listName: "Fair", columns, rows: [{ values: ["Zorbname", "123", null, null] }] }, /Nothing was prepared: 1 of the 1 rows/, "a list with a problem");
    check(!/Zorbname|"123"/.test(bad), "the refusal doesn't repeat the row");
    await refuses(pass.admin, "prepare_lead_import", { listName: `Call ${PHONE_A}`, columns, rows: good }, /list's name/, "a phone number as the list's name");
    const prepared = await works(pass.admin, "prepare_lead_import", { listName: "Education fair, part 1", columns, rows: good });
    check(prepared.wouldAdd === 2 && prepared.wouldSkip === 2 && /Waiting/.test(prepared.status) && !/Bina|smoke\.invalid|98333/.test(JSON.stringify(prepared)), `prepared: ${JSON.stringify(prepared)}`);
    const id = prepared.importId as string;
    const waiting = async (after: string) => {
      const row = await job(id);
      check(row.status === "PENDING_APPROVAL" && row.rows.length === 4 && Number(row.attempts) === 0 && await leads() === before, `still waiting, and no lead was added, after ${after}: ${row.status}`);
    };
    await waiting("preparing");
    check((await job(id)).mapping.duplicateMode === "SKIP" && !(await isTransferInQueue("import", id)), "it only adds, and nothing is in the queue");
    check(await processImportJob(id) === null, "the worker's own function doesn't take it");
    await waiting("the worker's function");
    await q(`update "ImportJob" set "updatedAt" = now() - interval '3 days', "leaseExpiresAt" = now() - interval '3 days' where id = $1`, [id]);
    await recoverStaleTransfers();
    check(!(await isTransferInQueue("import", id)), "the recovery of lost jobs doesn't queue it");
    await waiting("the recovery of lost jobs");
    await failStaleImportJob(id, 9);
    await failStaleImportJob(id, 0, true);
    await closeForgottenImports();
    await waiting("the closing of stale jobs");

    // --- In the CRM ---
    const listed = await as(rep, () => listImportJobsForTenant(rep as any)) as any[];
    check(listed[0].prepared.add === 2 && listed[0].prepared.app === "Claude" && listed[0].preparedBy === "Smoke admin" && !/Bina|smoke\.invalid|98333/.test(JSON.stringify(listed)), `the list says who and which app, and nothing of the rows: ${JSON.stringify(listed)}`);
    for (const [handler, method] of [[rowsRoute.GET, "GET"], [approveRoute.POST, "POST"], [rejectRoute.POST, "POST"]] as const) {
      check((await press(handler, rep, id, method)).status === 403, "only an admin sees the rows, starts or rejects");
      check((await press(handler, stranger, id, method)).status >= 400, "another workspace's admin gets nothing");
    }
    await waiting("others trying");
    const window = await press(rowsRoute.GET, admin, id, "GET");
    check(window.status === 200 && window.body.rows.length === 4 && window.body.check.add === 2 && window.body.rows[0].values.includes("bina.imports@smoke.invalid") && window.body.rows.map((row: any) => row.isDuplicate).join() === "false,true,false,true", `the admin sees the rows: ${JSON.stringify(window.body)}`);
    const own = await works(pass.second, "prepare_lead_import", { listName: "Second", columns: ["name"], rows: [{ values: ["Devi Import"] }] });
    await q(`update "ImportJob" set mapping = jsonb_set(mapping, '{fields}', '[{"source":"name","target":"name"},{"source":"company","target":"company"}]') where id = $1`, [own.importId]);
    const partly = await press(rowsRoute.GET, second, own.importId, "GET");
    check(partly.body.hiddenColumns === 1 && !JSON.stringify(partly.body).includes("company"), "a column hidden from this admin isn't shown");
    check((await press(approveRoute.POST, admin, own.importId)).status === 403, "a field its preparer can't fill any more: not started");
    await q(`update "ImportJob" set mapping = jsonb_set(mapping, '{fields}', '[{"source":"name","target":"name"}]') where id = $1`, [own.importId]);
    await q(`update "User" set status = 'SUSPENDED' where id = $1`, [second.id]);
    const left = await press(approveRoute.POST, admin, own.importId);
    check(left.status === 403 && /can't import leads any more/.test(left.body.message) && (await job(own.importId)).status === "PENDING_APPROVAL", "its preparer has left: not started");
    check((await press(rejectRoute.POST, admin, own.importId)).status === 200 && (await job(own.importId)).rows === null, "rejected: the rows are gone");
    check(await leads() === before && await processImportJob(own.importId) === null, "a rejected import never runs");

    // A lead that arrived in between is skipped when the import runs.
    await make.lead(rep, "Bina Arrived", null, "bina.imports@smoke.invalid");
    const started = await press(approveRoute.POST, admin, id);
    check(started.status === 200 && started.body.status === "QUEUED", `an admin starts it: ${JSON.stringify(started)}`);
    await processImportJob(id);
    const done = await job(id);
    check(done.stats.created === 1 && done.stats.skipped === 3 && done.stats.failed === 0 && done.rows === null, `duplicates are looked up again, and the rows are gone: ${JSON.stringify(done.stats)} ${JSON.stringify(done.errors)}`);
    const added = (await q(`select name, phone, "doNotEmail", "doNotCall" from "Lead" where "tenantId" = $1 and name = 'Chitra Import'`, [tenantId])).rows[0];
    check(added?.phone === `+91${PHONE_B}` && !added.doNotEmail && !added.doNotCall && await leads(other) === 1, "the lead, in this workspace only");

    // --- The same list twice, by whoever: one import ---
    const settle = async (importId: string) => check((await press(rejectRoute.POST, admin, importId)).status === 200, "put away");
    const twice = { listName: "Fair two", columns: ["name", "phone"], rows: [{ values: ["Farah Import", "9833344411"] }] };
    const both = await Promise.all([tool(pass.admin, "prepare_lead_import", twice), tool(pass.admin, "prepare_lead_import", { ...twice, listName: "Fair three" })]);
    check(both.filter((answer) => answer.ok).length === 1 && both.some((answer) => !answer.ok && /the same list is waiting already, as "Fair (two|three)"/.test(answer.text) && /section=imports/.test(answer.text)), `asked twice at once, one waits: ${both.map((answer) => answer.text.slice(0, 200)).join(" | ")}`);
    await refuses(pass.admin, "prepare_lead_import", twice, /the same list is waiting already/, "asked again after no answer");
    await settle(both.find((answer) => answer.ok)!.data.importId);
    const again = await works(pass.admin, "prepare_lead_import", twice);
    check(/automations/.test(again.whenStarted) && /send messages/.test(again.whenStarted), "once it is put away it can be prepared again; the answer says what starting it does");
    await settle(again.importId);

    // --- Phones that are there already, foreign numbers, and the workspace's duplicate rule ---
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [second.id]);
    const repeats = { listName: "Repeats", columns: ["name", "phone"], rows: [{ values: ["Gauri Import", PHONE_B] }, { values: ["Hari Import", "9833344422"] }, { values: ["Hari Again", "+91 98333 44422"] }, { values: ["Imran Import", "971547908902"] }] };
    const warned = await works(pass.admin, "check_lead_import", { columns: repeats.columns, rows: repeats.rows });
    check(warned.wouldAdd === 4 && warned.possibleRepeats.inTheCrm.join() === "1" && warned.possibleRepeats.earlierInTheList.join() === "3" && warned.readAsForeignNumber.rows.join() === "4", `warned by row number: ${JSON.stringify(warned)}`);
    check((await works(pass.stranger, "check_lead_import", { columns: repeats.columns, rows: [repeats.rows[0]] })).possibleRepeats === undefined, "nothing about another workspace's phones");
    const watch = await works(pass.admin, "prepare_lead_import", repeats);
    check(watch.possibleRepeats.inTheCrm.join() === "1" && watch.readAsForeignNumber.rows.join() === "4" && !/98333|97154|Gauri|Hari|Imran/.test(JSON.stringify(watch)), "the prepare answer warns too, with no detail");
    const looked = (await press(rowsRoute.GET, admin, watch.importId, "GET")).body;
    check(looked.rows.map((row: any) => row.notes.join()).join("|") === "Its phone number is in the CRM already||Same phone number as an earlier row|Read as a number from another country", `the window marks them: ${JSON.stringify(looked.rows)}`);
    const shownList = (await as(rep, () => listImportJobsForTenant(rep as any)) as any[]).find((entry) => entry.id === watch.importId);
    check(!("foreign" in shownList.prepared) && shownList.prepared.fail === 0, "the list of imports says no row numbers");
    const hidesPhone = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Hides phones', $3, now())`, [hidesPhone, tenantId, JSON.stringify({ fieldPermissions: { lead: { phone: "hidden", budget: "hidden" } } })]);
    const looker = await make.admin(tenantId);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [looker.id, hidesPhone]);
    const unseen = (await press(rowsRoute.GET, looker, watch.importId, "GET")).body;
    check(unseen.hiddenColumns === 1 && !/phone|number|98333|97154/i.test(JSON.stringify(unseen)) && unseen.rows[0].notes.join() === "Something in a column hidden from you needs a check", `an admin who may not see phones reads nothing about them: ${JSON.stringify(unseen)}`);

    const ruleId = randomUUID();
    await q(`insert into "DuplicateRule" (id, "tenantId", entity, name, fields, action, enabled) values ($1, $2, 'Lead', 'Same phone', array['phone'], 'BLOCK', true)`, [ruleId, tenantId]);
    const ruled = await works(pass.admin, "check_lead_import", { columns: repeats.columns, rows: repeats.rows });
    check(ruled.wouldAdd === 2 && ruled.wouldBeRefused === 2 && ruled.refusedByDuplicateRule.rows.join() === "1,3" && !ruled.possibleRepeats, `a duplicate rule refuses them: ${JSON.stringify(ruled)}`);
    const blocked = (await press(rowsRoute.GET, admin, watch.importId, "GET")).body;
    check(blocked.check.add === 2 && blocked.check.fail === 2 && blocked.rows[0].problem === 'Blocked by the duplicate rule "Same phone"' && blocked.rows[2].problem === blocked.rows[0].problem, `so does the window: ${JSON.stringify(blocked.check)}`);
    const blockedUnseen = (await press(rowsRoute.GET, looker, watch.importId, "GET")).body;
    check(blockedUnseen.check.fail === 2 && blockedUnseen.rows[0].problem === "A duplicate rule of this workspace refuses it", "a rule about a hidden field isn't named");
    await refuses(pass.admin, "prepare_lead_import", { ...repeats, listName: "None left", rows: [repeats.rows[0]] }, /none of these rows would be added/, "a list the rule refuses whole");
    check((await press(approveRoute.POST, looker, watch.importId)).status === 200, "started");
    await processImportJob(watch.importId);
    const ran = await job(watch.importId);
    check(ran.stats.created === blocked.check.add && ran.stats.failed === blocked.check.fail && ran.errors.map((entry: any) => entry.row).join() === "1,3", `the import does what the window said: ${JSON.stringify([ran.stats, ran.errors])}`);
    await q(`delete from "DuplicateRule" where id = $1`, [ruleId]);

    // --- Rules that changed while it waited: every refused row, as the person the import runs as ---
    const courses = await works(pass.admin, "prepare_lead_import", { listName: "Budgets", columns: ["name", "customFields.budget"], rows: Array.from({ length: 6 }, (_, index) => ({ values: [`Jaya Import ${"abcdef"[index]}`, 900 + index] })) });
    const budget = (await q(`select id from "FieldDefinition" where "tenantId" = $1 and key = 'budget'`, [tenantId])).rows[0].id;
    await q(`insert into "FieldValidationRule" (id, "tenantId", "fieldDefinitionId", type, config) values ($1, $2, $3, 'RULES', $4)`, [randomUUID(), tenantId, budget, JSON.stringify({ max: 500 })]);
    const seen = (await press(rowsRoute.GET, admin, courses.importId, "GET")).body;
    check(seen.check.fail === 6 && seen.rows.every((row: any) => /Budget/.test(row.problem)), `all six are marked, with the field: ${JSON.stringify(seen.rows)}`);
    const other6 = (await press(rowsRoute.GET, looker, courses.importId, "GET")).body;
    check(other6.check.fail === 6 && other6.rows.every((row: any) => row.problem === "Something in a column hidden from you doesn't follow the CRM's rules") && !/budget|90[0-5]/i.test(JSON.stringify({ ...other6, columns: other6.columns.map((column: any) => column.label) }).replace(/"row":\d+/g, "")), `an admin who can't see the field gets the same count, and no name of it: ${JSON.stringify(other6)}`);
    await press(approveRoute.POST, looker, courses.importId);
    await processImportJob(courses.importId);
    check((await job(courses.importId)).stats.failed === 6, "and that is what happens");
    await q(`delete from "FieldValidationRule" where "tenantId" = $1`, [tenantId]);

    // --- The preparer has left: the window says so, and gives no results ---
    const orphan = await works(pass.second, "prepare_lead_import", { listName: "Orphan", columns: ["name"], rows: [{ values: ["Kiran Import"] }] });
    await refuses(pass.admin, "prepare_lead_import", { listName: "Mine", columns: ["name"], rows: [{ values: ["Kiran Import"] }] }, /the same list is waiting already, as "Orphan"/, "a list another admin has waiting");
    await q(`update "User" set status = 'SUSPENDED' where id = $1`, [second.id]);
    const stuck = await press(rowsRoute.GET, admin, orphan.importId, "GET");
    check(stuck.status === 200 && /can't import leads any more/.test(stuck.body.cannotStart) && stuck.body.check.add === 0 && stuck.body.rows.length === 1, "an import nobody can start says why");
    await settle(orphan.importId);

    // --- A failed import keeps nobody's details; a waiting one stays in the list ---
    for (const neverStarted of [true, false]) {
      const lost = await works(pass.admin, "prepare_lead_import", { listName: "Lost", columns: ["name"], rows: [{ values: ["Lata Import"] }, { values: ["Mina Import"] }] });
      await press(approveRoute.POST, admin, lost.importId);
      if (!neverStarted) await q(`update "ImportJob" set status = 'PROCESSING', attempts = 9, progress = $2 where id = $1`, [lost.importId, JSON.stringify({ next: 1, created: 1, updated: 0, skipped: 0, errors: [], report: [[1, "C", "x", null, null]], reportNext: 1 })]);
      await failStaleImportJob(lost.importId, neverStarted ? 0 : 9, neverStarted);
      const failed = await job(lost.importId);
      check(failed.status === "FAILED" && failed.rows === null && failed.progress === null && failed.stats.total === 2 && failed.report.entries.length === (neverStarted ? 0 : 1), `a failed import: no rows, and still its counts and report: ${JSON.stringify(failed.stats)}`);
      const report = await as(admin, () => getImportJobReportForTenant(admin as any, lost.importId));
      check(report!.csv.split("\r\n").length === 4 && !/Lata|Mina/.test(report!.csv), "its row report still works");
    }
    const patient = await works(pass.admin, "prepare_lead_import", { listName: "Patient", columns: ["name"], rows: [{ values: ["Nadia Import"] }] });
    await q(`update "ImportJob" set "createdAt" = now() - interval '10 days' where id = $1`, [patient.importId]);
    await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, stats, errors, "createdAt", "updatedAt") select gen_random_uuid()::text, $1, $2, 'LEAD', 'later.csv', '{}', 'COMPLETED', '{}', '[]', now(), now() from generate_series(1, 55)`, [tenantId, admin.id]);
    const list = await as(admin, () => listImportJobsForTenant(admin as any)) as any[];
    check(list.length === 51 && list.at(-1).id === patient.importId, `the latest 50 and the one that waits: ${list.length}`);
    await settle(patient.importId);

    // --- Not too many, and not for ever ---
    const small = (index: number) => ({ listName: `List ${index}`, columns: ["name"], rows: [{ values: [`Esha Import ${"abcdefgh"[index]}`] }] });
    const made = await Promise.all(Array.from({ length: MAX_WAITING + 2 }, (_, index) => tool(pass.admin, "prepare_lead_import", small(index))));
    check(made.filter((answer) => answer.ok).length === MAX_WAITING && made.filter((answer) => !answer.ok).every((answer) => /waiting already/.test(answer.text)), `only ${MAX_WAITING} wait at a time, also when asked at once: ${made.map((answer) => answer.text.slice(0, 80)).join(" | ")}`);
    const oldest = made.find((answer) => answer.ok)!.data.importId;
    await q(`update "ImportJob" set "createdAt" = now() - interval '15 days' where id = $1`, [oldest]);
    await closeForgottenImports();
    const closed = await job(oldest);
    check(closed.status === "REJECTED" && closed.rows === null && /14 days/.test(closed.errors[0].message), "a forgotten one is closed with its rows");
    check(Number((await q(`select count(*)::int as count from "ImportJob" where "tenantId" = $1 and status = 'PENDING_APPROVAL'`, [tenantId])).rows[0].count) === MAX_WAITING - 1, "the others still wait");

    const logs = JSON.stringify([(await q(`select * from "McpActivity" where "tenantId" = $1`, [tenantId])).rows, (await q(`select * from "AuditLog" where "tenantId" = $1 and "entityType" = 'IMPORT_JOB'`, [tenantId])).rows]);
    check(logs.includes("prepare_lead_import") && !/Bina|Asha|Chitra|Devi|Farah|Gauri|Hari|Imran|Jaya|Kiran|Lata|Nadia|Zorb|smoke\.invalid|98333|97154/.test(logs), "neither log holds anything of the rows");
    console.log(`mcp-imports-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["DuplicateRule", "ImportJob", "FieldValidationRule", "CustomFieldValue", "FieldDefinition"]) await q(`delete from "${table}" where "tenantId" = any($1)`, [make.tenants]).catch((error) => console.error(table, error.message));
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
