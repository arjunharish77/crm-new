/**
 * Local-only real-database check of what an automation knows about its record
 * (src/lib/server/automation-current-values.ts, `workflow.config.currentValues`):
 *   - with the switch on, conditions read the lead's own custom fields, the lead of an opportunity, and the
 *     values of now (also after a wait); a message without a "To" goes to the lead's address, with its name;
 *   - with it off, an automation from before keeps working exactly as it did;
 *   - an application starts automations: created, stage changed, document uploaded and reviewed; its messages
 *     belong to its lead, "owner" is its own owner, and a fallback sent later finds the same address;
 *   - a lead merged into another is that other one; a record without an opportunity has no opportunity values.
 * Temporary tenant, removed afterwards; nothing is sent (messages stay in the queue and are deleted).
 * Run: npx tsx scripts/automation-current-values-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { deletePrivateFile } from "../src/lib/storage/file-storage";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createAutomationForTenant, processDueAutomationJobsForTenant, runAutomationsForEvent } from "../src/lib/repositories/automations-postgres";
import { createLeadForTenant, updateLeadForTenant } from "../src/lib/server/crm";
import { createOpportunityTypeConfigForTenant } from "../src/lib/server/admin-modules";
import { applicationForAutomation, createApplication, reviewApplicationDocument, transitionApplication, uploadApplicationDocument } from "../src/lib/repositories/applications-postgres";
import { listStagesForType } from "../src/lib/repositories/stages-postgres";
import { processDueAutomationFallbacks } from "../src/lib/server/automation-engagement";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Current values smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"recordAccess":"ALL","modules":{"admin":"full"}}', now())`, [roleId, tenantId]);
    const adminId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Admin', 'x', $4, now())`, [adminId, tenantId, `values.${adminId.slice(0, 8)}@smoke.invalid`, roleId]);
    const admin = { id: adminId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } } as any;
    const inWorkspace = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: adminId, roleId }, work);
    for (const name of ["lead", "opportunity", "activity"]) await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now()) on conflict do nothing`, [randomUUID(), tenantId, name]);
    const objectId = async (name: string) => (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = $2`, [tenantId, name]))[0].id;
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, 'course_wanted', 'Course wanted', 'TEXT', true, true, now())`, [randomUUID(), tenantId, await objectId("lead")]);

    const automation = (name: string, trigger: string, steps: Array<Record<string, unknown>>, on: boolean) => inWorkspace(() => createAutomationForTenant(admin, {
      name, trigger: { type: trigger },
      workflow: {
        config: on ? { currentValues: true } : {},
        nodes: [{ id: "trigger", data: { type: "trigger" } }, ...steps.map((data, index) => ({ id: `s${index}`, data }))],
        edges: steps.map((_, index) => ({ source: index ? `s${index - 1}` : "trigger", target: `s${index}`, label: steps[index - 1]?.type === "condition" ? "Yes" : undefined })),
      },
    }));
    // A condition with a No branch that ends in a stop step, so a run shows which way it went.
    const steps = async (id: string) => ((await q(`select "executionLog" from "AutomationExecution" where "automationId" = $1 order by "startedAt" desc, id limit 1`, [id]))[0]?.executionLog?.steps ?? []) as any[];
    const step = async (id: string, node: string) => (await steps(id)).find((item) => item.node === node);
    const sent = async (needle: string) => q(`select recipient, body from "CommunicationOutbox" where "tenantId" = $1 and body like $2`, [tenantId, `%${needle}%`]);

    const lead: any = await inWorkspace(() => createLeadForTenant(admin, { name: "Asha Example", email: "asha@example.com", source: "WEBSITE", customFields: { course_wanted: "MBA" } }));
    const type = await inWorkspace(() => createOpportunityTypeConfigForTenant(admin, { name: "Values type" }));
    const stageId = (await inWorkspace(() => listStagesForType(admin, type.id)))[0].id;
    const opportunityId = randomUUID();
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, $4, $5, $6, 'Values deal', 70000, $7, $7, now(), '{}')`,
      [opportunityId, tenantId, await objectId("opportunity"), lead.id, type.id, stageId, adminId]);
    const opportunity = (await q(`select * from "Opportunity" where id = $1`, [opportunityId]))[0];

    const byCourse = { type: "condition", label: "Course", field: "lead.course_wanted", operator: "equals", value: "MBA" };
    const bySource = { type: "condition", label: "Source", field: "lead.source", operator: "equals", value: "WEBSITE" };
    const mail = (text: string) => ({ type: "send_email", label: "Mail", subject: "Hello", message: `${text} {{lead.name}}` });

    for (const on of [false, true]) {
      const word = on ? "on" : "off";
      // A custom field of the lead itself.
      const custom = await automation(`Custom ${word}`, "SMOKE_CUSTOM", [byCourse], on);
      const own = await automation(`Opportunity ${word}`, "SMOKE_OPPORTUNITY", [bySource], on);
      const letter = await automation(`Letter ${word}`, "SMOKE_LETTER", [mail(`letter-${word}`)], on);
      const listed = await automation(`Listed ${word}`, "SMOKE_LISTED", [mail(`listed-${word}`)], on);
      await inWorkspace(async () => {
        const row = (await q(`select * from "Lead" where id = $1`, [lead.id]))[0];
        await runAutomationsForEvent(admin, "SMOKE_CUSTOM", "LEAD", lead.id, row);
        await runAutomationsForEvent(admin, "SMOKE_OPPORTUNITY", "OPPORTUNITY", opportunityId, opportunity);
        await runAutomationsForEvent(admin, "SMOKE_LETTER", "OPPORTUNITY", opportunityId, opportunity);
        await runAutomationsForEvent(admin, "SMOKE_LISTED", "LEAD", lead.id, { id: lead.id, leadId: lead.id, listId: "x" });
      });
      check((await step(custom.id, "s0")).result === (on ? "yes" : "no"), `${word}: a condition on the lead's custom field ${on ? "matches" : "stays as it was"}`);
      check((await step(own.id, "s0")).result === (on ? "yes" : "no"), `${word}: a condition on the lead of an opportunity ${on ? "matches" : "stays as it was"}`);
      const [toOpportunity, toListed] = [await sent(`letter-${word}`), await sent(`listed-${word}`)];
      check(toOpportunity.length === (on ? 1 : 0), `${word}: an email step on an opportunity ${on ? "is sent to its lead" : "sends nothing, as before"}`);
      check(toListed.length === (on ? 1 : 0), `${word}: an email step for a lead added to a list ${on ? "is sent" : "sends nothing, as before"}`);
      if (on) check(toOpportunity[0].recipient === "asha@example.com" && toOpportunity[0].body.includes("Asha Example"), "to the lead's address, with the lead's name");
      else check((await step(letter.id, "s0")).status === "SKIPPED" && /up-to-date details/.test((await step(letter.id, "s0")).result), "off: the run history says why, and what to do");
      await q(`update "AutomationV2" set "isActive" = false where "tenantId" = $1`, [tenantId]);
    }

    // After a wait, a condition sees what changed meanwhile.
    for (const on of [false, true]) {
      const waits = await automation(`Waits ${on}`, "SMOKE_WAIT", [{ type: "wait", label: "Wait", duration: 1, unit: "hours" }, { type: "condition", label: "Still website", field: "lead.source", operator: "equals", value: "WEBSITE" }], on);
      const row = (await q(`select * from "Lead" where id = $1`, [lead.id]))[0];
      await inWorkspace(() => runAutomationsForEvent(admin, "SMOKE_WAIT", "LEAD", lead.id, row));
      await inWorkspace(() => updateLeadForTenant(admin, lead.id, { source: "REFERRAL" }));
      await q(`update "AutomationQueue" set "runAt" = now() - interval '1 minute' where "automationId" = $1`, [waits.id]);
      await inWorkspace(() => processDueAutomationJobsForTenant(admin, 10));
      check((await step(waits.id, "s1"))?.result === (on ? "no" : "yes"), on ? "on: after a wait, the condition reads the lead as it is now" : "off: after a wait, it reads the lead as it was, as before");
      await inWorkspace(() => updateLeadForTenant(admin, lead.id, { source: "WEBSITE" }));
      await q(`update "AutomationV2" set "isActive" = false where "tenantId" = $1`, [tenantId]);
    }

    // What a webhook or a waiting step stores doesn't grow by the lead: only the run itself sees it.
    const stored = await q(`select record from "AutomationQueue" where "tenantId" = $1`, [tenantId]);
    check(stored.every((item) => !JSON.stringify(item.record).includes("currentValues")), "a waiting step doesn't store the extra copy");

    // An "Update opportunity" step on an activity of that opportunity changes the opportunity.
    const change = await automation("Change", "SMOKE_CHANGE", [{ type: "update_opportunity", label: "Priority", updates: [{ field: "priority", value: "HIGH" }] }], false);
    await inWorkspace(() => runAutomationsForEvent(admin, "SMOKE_CHANGE", "ACTIVITY", randomUUID(), { id: "x", leadId: lead.id, opportunityId }));
    check((await q(`select priority from "Opportunity" where id = $1`, [opportunityId]))[0].priority === "HIGH" && (await step(change.id, "s0")).status === "COMPLETED", "an update step on an activity's opportunity reaches it");

    // Applications: two programmes whose stages have the same names, each with its own ids.
    await q(`update "AutomationV2" set "isActive" = false where "tenantId" = $1`, [tenantId]);
    const catalog = randomUUID(), university = randomUUID();
    await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Values catalog')`, [catalog, tenantId]);
    await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, 'Values university')`, [university, tenantId, catalog]);
    const programme = async (name: string, stages: Array<[string, boolean]>) => {
      const id = randomUUID();
      await q(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $2, $3, $4)`, [id, tenantId, university, name]);
      const ids: Record<string, string> = {};
      for (const [stage, needsDocuments] of stages) {
        ids[stage] = randomUUID();
        await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "requiresVerifiedDocuments") values ($1, $2, $3, $4, $5)`, [ids[stage], tenantId, id, stage, needsDocuments]);
      }
      return { id, stages: ids };
    };
    const mba = await programme("MBA", [["New", false], ["Contacted", false], ["Submitted", true]]);
    const bba = await programme("BBA", [["New", false], ["Contacted", false]]);
    const checklist = randomUUID();
    await q(`insert into "ApplicationChecklist" (id, "tenantId", "programId", name) values ($1, $2, $3, 'Transcript')`, [checklist, tenantId, mba.id]);
    const outcome = async (id: string, node: string) => { const found = await step(id, node); return `${found?.status} ${found?.result ?? ""}`; };
    const stageOf = async (id: string) => (await applicationForAutomation(tenantId, id))?.stageName;
    const runs = async (id: string) => Number((await q(`select count(*)::int as n from "AutomationExecution" where "automationId" = $1`, [id]))[0].n);
    const move = (stageName: string) => ({ type: "change_application_stage", label: "Move", stageName });

    const welcome = await automation("Welcome", "APPLICATION_CREATED", [mail("application-new {{application.number}} {{application.program}}"), move("contacted")], false);
    const moved = await automation("Moved", "APPLICATION_STAGE_CHANGED", [{ type: "condition", label: "From new", field: "application.fromStageName", operator: "equals", value: "New" }, mail("application-moved {{application.stage}}")], false);
    const start = { leadId: lead.id, programId: mba.id, stageId: mba.stages.New, requestKey: randomUUID() };
    const first = await inWorkspace(() => createApplication(admin, start));
    check((await sent("application-new")).length === 1 && (await sent("application-new"))[0].body.includes(first.record.applicationNumber) && (await sent("application-new"))[0].body.includes("MBA") && (await sent("application-new"))[0].recipient === "asha@example.com", "a new application writes to its lead, with its number and programme, without the switch");
    check(await stageOf(first.record.id) === "Contacted", "and the step moves it to the stage of that name");
    check((await runs(moved.id)) === 0, "a move made by an automation starts no other automation");
    await inWorkspace(() => createApplication(admin, start));
    check((await runs(welcome.id)) === 1, "the same request sent twice starts it once");
    const second = await inWorkspace(() => createApplication(admin, { leadId: lead.id, programId: bba.id, stageId: bba.stages.New, requestKey: randomUUID() }));
    check(await stageOf(second.record.id) === "Contacted" && (await q(`select "stageId" from "Application" where id = $1`, [second.record.id]))[0].stageId === bba.stages.Contacted, "one automation covers another programme's stage of the same name");
    const history = await q(`select h.notes, h."changedById" from "ApplicationStageHistory" h where h."applicationId" = $1 order by h."changedAt" desc limit 1`, [second.record.id]);
    check(history[0].notes === "Moved by an automation", "the application's history says an automation moved it");
    await q(`update "AutomationV2" set "isActive" = false where id = $1`, [welcome.id]);

    await inWorkspace(() => transitionApplication(admin, first.record.id, { expectedStageId: mba.stages.Contacted, stageId: mba.stages.New, reason: "Back to the start" }));
    check((await outcome(moved.id, "s0")).includes("no") && (await sent("application-moved")).length === 0, "a condition on the stage it came from");
    await inWorkspace(() => transitionApplication(admin, first.record.id, { expectedStageId: mba.stages.New, stageId: mba.stages.Contacted, reason: "Spoke to the applicant" }));
    check((await sent("application-moved")).length === 1 && (await sent("application-moved"))[0].body.includes("Contacted"), "a stage change made by a person, with the stage's name");
    await inWorkspace(() => transitionApplication(admin, first.record.id, { expectedStageId: mba.stages.Contacted, stageId: mba.stages.Contacted, reason: "Same again" }));
    check((await runs(moved.id)) === 2, "choosing the stage it is already in starts nothing");
    await q(`update "AutomationV2" set "isActive" = false where id = $1`, [moved.id]);

    // The stage's own rules hold for the step; the run history says why it did nothing.
    const uploaded = await automation("Uploaded", "APPLICATION_DOCUMENT_UPLOADED", [{ type: "condition", label: "Which", field: "application.documentName", operator: "equals", value: "Transcript" }, move("Submitted")], false);
    const pdf = Buffer.from("%PDF-1.4\nSynthetic test file\n%%EOF");
    const upload = { checklistItemId: checklist, filename: "transcript.pdf", requestKey: randomUUID() };
    const file = await inWorkspace(() => uploadApplicationDocument(admin, first.record.id, upload, pdf));
    check((await outcome(uploaded.id, "s0")).includes("yes") && (await outcome(uploaded.id, "s1")).startsWith("SKIPPED") && /Transcript/.test(await outcome(uploaded.id, "s1")) && await stageOf(first.record.id) === "Contacted", "a stage that needs verified documents isn't entered early, and the reason names the document");
    await inWorkspace(() => uploadApplicationDocument(admin, first.record.id, upload, pdf));
    check((await runs(uploaded.id)) === 1, "the same upload sent twice starts it once");
    const complete = { type: "condition", label: "Complete", field: "application.documentsLeft", operator: "equals", value: "0" };
    const reviewed = await automation("Reviewed", "APPLICATION_DOCUMENT_REVIEWED", [complete, move("Submitted"), move("No such stage")], false);
    const refused = await automation("Refused", "APPLICATION_DOCUMENT_REVIEWED", [{ type: "condition", label: "Refused", field: "application.documentStatus", operator: "equals", value: "REJECTED" }, mail("application-document {{application.document}}: {{application.rejectionReason}}")], false);
    await inWorkspace(() => reviewApplicationDocument(admin, first.record.id, file.id, { version: 0, status: "REJECTED", rejectionReason: "Pages are missing" }));
    check((await outcome(reviewed.id, "s0")).includes("no") && (await sent("application-document"))[0]?.body.includes("Transcript: Pages are missing"), "a rejected document can be written about, with the reason");
    const again = await inWorkspace(() => uploadApplicationDocument(admin, first.record.id, { ...upload, requestKey: randomUUID() }, pdf));
    await inWorkspace(() => reviewApplicationDocument(admin, first.record.id, again.id, { version: 0, status: "VERIFIED" }));
    check((await outcome(reviewed.id, "s0")).includes("yes") && await stageOf(first.record.id) === "Submitted", "when the last required document is verified, the application moves on by itself");
    check((await outcome(reviewed.id, "s2")) === "SKIPPED its program has no stage called “No such stage”" || /no stage called “No such stage”/.test(await outcome(reviewed.id, "s2")), "a stage name the programme doesn't have is explained");
    const onLead = await automation("On a lead", "SMOKE_LEAD_MOVE", [move("New")], true);
    await inWorkspace(() => runAutomationsForEvent(admin, "SMOKE_LEAD_MOVE", "LEAD", lead.id, { id: lead.id }));
    check(/only works on an application/.test(await outcome(onLead.id, "s0")), "the step does nothing on a lead");

    // A message about an application belongs to its lead: its timeline, limits and unsubscribe link.
    const rowsOf = async (needle: string) => q(`select id, recipient, body, "entityType", "entityId" from "CommunicationOutbox" where "tenantId" = $1 and body like $2`, [tenantId, `%${needle}%`]);
    check((await rowsOf("application-moved"))[0].entityType === "LEAD" && (await rowsOf("application-moved"))[0].entityId === lead.id, "an application's message is kept with its lead");
    check((await q(`select count(*)::int as n from "Activity" where "tenantId" = $1 and "leadId" = $2 and notes like '%application-moved%'`, [tenantId, lead.id]))[0].n === 1, "and is on the lead's timeline");

    // {{owner.name}} is the application's own owner, an opportunity's own owner, else the lead's.
    const other = async (name: string) => { const id = randomUUID(); await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `values.${id.slice(0, 8)}@smoke.invalid`, name, roleId]); return id; };
    await q(`update "Application" set "ownerId" = $2 where id = $1`, [first.record.id, await other("Application Owner")]);
    await q(`update "Opportunity" set "ownerId" = $2 where id = $1`, [opportunityId, await other("Deal Owner")]);
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [lead.id, adminId]);
    await automation("Owners", "SMOKE_OWNER", [mail("owner-is {{owner.name}}")], true);
    const about = async (entityType: string, id: string, record: Record<string, unknown>) => inWorkspace(() => runAutomationsForEvent(admin, "SMOKE_OWNER", entityType, id, record));
    await about("APPLICATION", first.record.id, (await applicationForAutomation(tenantId, first.record.id))!);
    await about("OPPORTUNITY", opportunityId, (await q(`select * from "Opportunity" where id = $1`, [opportunityId]))[0]);
    await about("LEAD", lead.id, (await q(`select * from "Lead" where id = $1`, [lead.id]))[0]);
    check(JSON.stringify((await rowsOf("owner-is")).map((row) => row.body.match(/owner-is (Application Owner|Deal Owner|Admin)/)?.[1]).sort()) === JSON.stringify(["Admin", "Application Owner", "Deal Owner"]), "the owner is that of the record that started the run");

    // An application without an opportunity: a condition on the opportunity's stage doesn't read the application's.
    const none = await automation("No opportunity", "SMOKE_NO_DEAL", [{ type: "condition", label: "Deal stage", field: "opportunity.stageName", operator: "contains_data" }], true);
    await inWorkspace(async () => runAutomationsForEvent(admin, "SMOKE_NO_DEAL", "APPLICATION", first.record.id, (await applicationForAutomation(tenantId, first.record.id))!));
    check((await step(none.id, "s0")).result === "no", "a record without an opportunity has no opportunity values");

    // The delayed second try of a message whose step has no "To": the address is found again.
    const later = await automation("Fallback", "SMOKE_FALLBACK", [{ ...mail("first-try"), fallbackChannel: "EMAIL", fallbackMessage: "second-try {{lead.name}} {{application.number}}", fallbackDelayMinutes: 5 }], false);
    const gap = await automation("Fallback gap", "SMOKE_FALLBACK", [{ ...mail("first-gap"), fallbackChannel: "EMAIL", fallbackMessage: "second-gap {{application.document}}", fallbackDelayMinutes: 5 }], false);
    await inWorkspace(async () => runAutomationsForEvent(admin, "SMOKE_FALLBACK", "APPLICATION", first.record.id, (await applicationForAutomation(tenantId, first.record.id))!));
    for (const [flow, needle] of [[later, "first-try"], [gap, "first-gap"]] as const) await q(`insert into "AutomationMessageLink" ("tenantId", "outboxId", "automationId", "nodeId", "entityType", "entityId", "fallbackState", "fallbackDueAt", "fallbackReason") values ($1, $2, $3, 's0', 'APPLICATION', $4, 'DUE', now() - interval '1 minute', 'HARD_BOUNCE')`, [tenantId, (await rowsOf(needle))[0].id, flow.id, first.record.id]);
    await processDueAutomationFallbacks();
    const second2 = await rowsOf("second-try");
    check(second2.length === 1 && second2[0].recipient === "asha@example.com" && second2[0].body.includes("Asha Example") && second2[0].body.includes(first.record.applicationNumber) && second2[0].entityId === lead.id, "a fallback sent later goes to the lead's address, with the same values");
    check((await rowsOf("second-gap")).length === 0 && (await q(`select "fallbackReason" from "AutomationMessageLink" where "automationId" = $1`, [gap.id]))[0].fallbackReason === "DOCUMENT_NOT_KNOWN", "one that names the document isn't sent with a gap");

    // The lead was merged into another one after the application was made.
    const kept: any = await inWorkspace(() => createLeadForTenant(admin, { name: "Asha Kept", email: "asha.kept@example.com", source: "REFERRAL" }));
    await q(`update "Lead" set "mergedIntoId" = $2 where id = $1`, [lead.id, kept.id]);
    await automation("Merged", "SMOKE_MERGED", [mail("after-merge")], true);
    await inWorkspace(async () => runAutomationsForEvent(admin, "SMOKE_MERGED", "APPLICATION", first.record.id, (await applicationForAutomation(tenantId, first.record.id))!));
    check((await rowsOf("after-merge"))[0]?.recipient === "asha.kept@example.com" && (await rowsOf("after-merge"))[0].entityId === kept.id, "a merged lead is the one it was merged into");

    // Applications switched off: a run still waiting doesn't move them any more.
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'PRODUCT_CATALOG', 'DISABLED') on conflict ("tenantId", "moduleKey") do update set status = 'DISABLED'`, [randomUUID(), tenantId]);
    const off = await automation("Switched off", "SMOKE_OFF", [move("New")], false);
    await inWorkspace(async () => runAutomationsForEvent(admin, "SMOKE_OFF", "APPLICATION", first.record.id, (await applicationForAutomation(tenantId, first.record.id))!));
    check(/switched off/.test(await outcome(off.id, "s0")) && await stageOf(first.record.id) === "Submitted", "with applications switched off, the step moves nothing");
    console.log(`automation-current-values-smoke: ${checks} checks passed`);
  } finally {
    for (const file of await q(`select "storageKey" from "FileObject" where "tenantId" = $1`, [tenantId])) await deletePrivateFile(file.storageKey).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}
main().then(() => process.exit(process.exitCode ?? 0), (error) => { console.error(error); process.exit(1); });
