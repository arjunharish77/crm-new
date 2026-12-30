/**
 * Local-only real-database check of what a portal must leave alone in the CRM once something is sent in
 * (docs/crm/modules/portals.md): a stage staff moved on, a lead's field or an opportunity's amount staff put right, a
 * long answer, the rules for files that need approval, where a field is used, and "Select all" with a field that is gone.
 * Two temporary workspaces, removed afterwards. Run: npx tsx scripts/portal-upkeep-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { newId } from "../src/lib/portals/blocks";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { applicationIds, transitionApplication } from "../src/lib/repositories/applications-postgres";
import { updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { updateOpportunityForTenant } from "../src/lib/repositories/opportunities-postgres";
import { createCustomFieldForTenant } from "../src/lib/server/admin-modules";
import { getCustomFieldUsageForTenant } from "../src/lib/server/custom-field-usage";
import { createExportSensitiveFieldRuleForTenant, sensitiveColumnsForExport } from "../src/lib/server/exports";
import { forgetPortalHosts } from "../src/lib/server/portals/hosts";
import { siteForPortal } from "../src/lib/server/portals/site";
import * as staff from "../src/lib/server/portals/staff";
import * as store from "../src/lib/server/portals/store";
import { saveAnswers, sendIn, startSubmission } from "../src/lib/server/portals/submissions";
import { accountById, markForSync, syncSubmission } from "../src/lib/server/portals/sync";
import { submissionById } from "../src/lib/server/portals/submission-row";
import { deletePrivateFile } from "../src/lib/storage/file-storage";

process.env.TENANT_CUSTOM_DOMAINS_ENABLED = "true";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const secret = () => randomUUID().replace(/-/g, "");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => { assert.match(String(error?.message), pattern, label); return true; }, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `pu.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: `Aa1!${secret()}` });
  const one = await workspace("Portal upkeep"), two = await workspace("Portal upkeep other"), { tenantId } = one, both = [one, two];
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    for (const { tenantId: id } of both) for (const key of ["PORTALS", "PRODUCT_CATALOG"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), id, key]);
    const as = async <T>(who: { tenantId: string; userId: string }, work: (user: any) => Promise<T>): Promise<T> => { const [{ roleId }] = await q(`select "roleId" from "User" where id = $1`, [who.userId]); return runWithTenantContext({ tenantId: who.tenantId, userId: who.userId, roleId }, async () => work(await getCurrentUserById(who.userId))); };
    const inside = <T>(work: () => Promise<T>, tenant = tenantId) => runWithTenantContext({ tenantId: tenant, userId: null, roleId: null }, work);

    // ---- Fields of the workspace, a programme with stages, and two portals: applications, and requests
    for (const [objectType, key, label, type] of [["LEAD", "school", "School", "TEXT"], ["LEAD", "hobby", "Hobby", "TEXT"], ["LEAD", "id_number", "ID number", "TEXT"], ["APPLICATION", "essay", "Essay", "TEXTAREA"], ["APPLICATION", "motto", "Motto", "TEXT"]]) await as(one, (user) => createCustomFieldForTenant(user, { objectType, key, label, type } as never));
    const fieldId = async (key: string) => (await q(`select id from "FieldDefinition" where "tenantId" = $1 and key = $2`, [tenantId, key]))[0].id as string;
    const value = async (record: string, key: string) => (await q(`select "valueString" as v from "CustomFieldValue" where "recordId" = $1 and "fieldDefinitionId" = $2`, [record, await fieldId(key)]))[0]?.v ?? null;
    const group = randomUUID(), university = randomUUID(), programme = randomUUID(), stages: Record<string, string> = {};
    await q('insert into "ProductCatalog" (id,"tenantId",name) values ($1,$2,$3)', [group, tenantId, "Catalogue"]);
    await q('insert into "University" (id,"tenantId","catalogId",name) values ($1,$2,$3,$4)', [university, tenantId, group, "City University"]);
    await q('insert into "Program" (id,"tenantId","universityId",name,"durationMonths") values ($1,$2,$3,$4,36)', [programme, tenantId, university, "Design"]);
    for (const [at, stage] of ["New", "Under review", "Offer", "Enrolled", "Closed"].entries()) { stages[stage] = randomUUID(); await q('insert into "ApplicationStage" (id,"tenantId","programId",name,"order","isClosed","isWon") values ($1,$2,$3,$4,$5,$6,$7)', [stages[stage], tenantId, programme, stage, at, at > 2, stage === "Enrolled"]); }
    const field = (key: string, type: string, label: string, rest: object = {}) => ({ id: newId(), key, type, label, required: false, width: "full", ...rest });
    const build = async (name: string, packKey: "education" | "request", fields: object[]) => {
      const { id } = await as(one, (user) => store.createPortal(user, { name, packKey }));
      await as(one, async (user) => {
        const now = await store.getPortal(user, id), document = structuredClone(now.portal.draft) as any;
        document.pages.find((page: any) => page.path === "privacy").sections = [{ id: newId(), type: "section", props: { width: "narrow" }, children: [{ id: newId(), type: "text", props: { html: "<p>We keep what you send for two years.</p>" } }] }];
        document.forms.find((form: any) => form.purpose === "SUBMISSION").steps = [{ id: "about", title: "About you", fields }];
        await store.saveDraft(user, id, { document, baseRevision: now.portal.draftRevision });
        await store.publishPortal(user, id, { to: "LIVE" } as never);
      });
      await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain", "checkedAt") values ($1, $2, $3, 'LIVE', $4, $5, 'CONNECTED', true, now())`, [randomUUID(), tenantId, id, `live-${id.slice(0, 8)}.example.test`, secret()]);
      return id;
    };
    const apply = await build("Apply here", "education", [field("programme", "programme", "Programme", { mapTo: "application.programId", required: true }), field("school", "text", "Your school", { mapTo: "lead.custom.school" }), field("hobby", "text", "Your hobby", { mapTo: "lead.custom.hobby" }), field("idno", "text", "Your ID", { mapTo: "lead.custom.id_number" }), field("essay", "textarea", "Your essay", { mapTo: "application.custom.essay", maxLength: 10000 }), field("motto", "text", "Your motto", { mapTo: "application.custom.motto" })]);
    const ask = await build("Ask here", "request", [field("about", "text", "What it is about", { mapTo: "opportunity.title", required: true }), field("budget", "number", "Your budget", { mapTo: "opportunity.value" }), field("words", "text", "Anything else")]);
    forgetPortalHosts();
    await as(one, async (user) => { const now = (await store.getPortal(user, apply)).portal.settings as any; await store.changePortal(user, apply, { settings: { ...now, pack: { ...now.pack, submittedStageId: stages["Under review"] } } }); });

    const site = async (portalId: string) => (await inside(() => siteForPortal(tenantId, portalId, false)))!;
    const person = async (portalId: string, name: string) => { const id = randomUUID(); await q(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", name, email, "emailVerifiedAt") values ($1, $2, $3, false, $4, $5, now())`, [id, tenantId, portalId, name, `${id.slice(0, 8)}@smoke.invalid`]); return (await inside(() => accountById(tenantId, id)))!; };
    const row = async (id: string) => (await inside(() => submissionById(tenantId, id)))!;
    const say = async (portalId: string, account: any, id: string, answers: object) => { const now = await row(id), s = await site(portalId); await inside(() => saveAnswers(s, account, id, { answers: { ...now.answers, ...answers }, revision: now.revision } as never)); const next = await row(id); await inside(() => sendIn(s, account, id, { revision: next.revision, declaration: true }, "10.0.0.1")); await again(id, false); };
    /** What a new paper, "Try again" or the worker does. */
    const again = async (id: string, mark = true) => { if (mark) await inside(() => markForSync(undefined, tenantId, id)); for (let round = 0; round < 40; round += 1) { await inside(() => syncSubmission(tenantId, id)); if ((await q(`select "syncStatus" as s from "PortalSubmission" where id = $1`, [id]))[0].s === "DONE") return; await new Promise((done) => setTimeout(done, 100)); } assert.fail(`never written to the CRM: ${(await q(`select "syncError" as e from "PortalSubmission" where id = $1`, [id]))[0].e}`); };
    const stage = async (application: string) => (await q(`select s.name from "Application" a join "ApplicationStage" s on s.id = a."stageId" where a.id = $1`, [application]))[0].name as string;
    const begin = async (portalId: string, account: any, wanted: object = {}) => { const s = await site(portalId); return (await inside(() => startSubmission(s, account, { requestKey: randomUUID(), ...wanted } as never))).id; };

    // ---- An application: the stage, the lead's fields, a long text
    const words = "Every morning I walk past the old mill, and I wonder who drew its windows, how they chose the stone, and why nobody mends the clock. ", essay = Array.from({ length: 80 }, (_none, at) => `${words}${randomUUID()} `).join("").slice(0, 9900).trim();
    const asha = await person(apply, "Asha Demo"), first = await begin(apply, asha, { programId: programme });
    await say(apply, asha, first, { programme, school: "Hill School", hobby: "Chess", idno: "4411", essay, motto: "Onwards" });
    const { applicationId, leadId } = await row(first) as { applicationId: string; leadId: string };
    equal(await stage(applicationId), "Under review", "sent in: it goes to the stage the portal names");
    equal([await value(applicationId, "essay") === essay, await value(applicationId, "motto")], [true, "Onwards"], "an answer of nearly 10,000 letters arrives, and the ones beside it");
    equal([await value(leadId, "school"), await value(leadId, "hobby")], ["Hill School", "Chess"], "and the lead gets its own");
    await as(one, (user) => updateLeadForTenant(user, leadId, { customFields: { school: "Corrected School" } } as never));
    await as(one, (user) => transitionApplication(user, applicationId, { stageId: stages.Offer, expectedStageId: stages["Under review"], reason: "Offer made" }));
    await again(first);
    equal([await stage(applicationId), await value(leadId, "school")], ["Offer", "Corrected School"], "written to the CRM again: the stage and what staff put right stay");
    await as(one, (user) => transitionApplication(user, applicationId, { stageId: stages.Closed, expectedStageId: stages.Offer, reason: "Declined" }));
    await again(first);
    equal(await stage(applicationId), "Closed", "a closed one is never opened by it");
    await as(one, (user) => transitionApplication(user, applicationId, { stageId: stages.New, expectedStageId: stages.Closed, reason: "Once more" })); await again(first);
    equal(await stage(applicationId), "New", "nor moved when staff put it back");
    await as(one, (user) => staff.reopenSubmission(user, first, { sections: ["about"], note: "Your hobby?" }));
    await say(apply, asha, first, { hobby: "Rowing" });
    equal([await value(leadId, "school"), await value(leadId, "hobby"), await stage(applicationId)], ["Corrected School", "Rowing", "New"], "sent in again: only the changed answer goes to the lead, and the stage is up to staff");

    // Moved on by staff before it was sent in.
    const bina = await person(apply, "Bina Demo"), early = await begin(apply, bina, { programId: programme }); await again(early);
    const earlyApplication = (await row(early)).applicationId!;
    await as(one, (user) => transitionApplication(user, earlyApplication, { stageId: stages.Offer, expectedStageId: stages.New, reason: "Known already" }));
    await say(apply, bina, early, { programme, school: "Lake School" });
    equal(await stage(earlyApplication), "Offer", "sent in after staff moved it further: it doesn't go back");

    // ---- A request: the title and the amount
    const chand = await person(ask, "Chand Demo"), request = await begin(ask, chand);
    await say(ask, chand, request, { about: "A gate", budget: 50000 });
    const opportunityId = (await row(request)).opportunityId!, worth = async () => { const [found] = await q(`select title, amount::float8 as amount from "Opportunity" where id = $1`, [opportunityId]); return [found.title, found.amount]; };
    equal(await worth(), ["A gate", 50000], "a request becomes an opportunity with its amount");
    await as(one, (user) => updateOpportunityForTenant(user, opportunityId, { amount: 45000, title: "A steel gate" } as never)); await again(request);
    equal(await worth(), ["A steel gate", 45000], "what staff put right stays");
    await as(one, (user) => staff.reopenSubmission(user, request, { sections: ["about"], note: "Your budget?" }));
    await say(ask, chand, request, { budget: 60000 });
    equal(await worth(), ["A steel gate", 60000], "sent in again: the changed amount, and not the old title");

    // ---- Files that need approval, and where a field is used
    const waits = () => as(one, () => sensitiveColumnsForExport(tenantId, "REPORTS", { reportKind: "TABLE", table: "PORTAL_SUBMISSIONS" }));
    equal(await waits(), [], "without a rule the file of submissions needs no approval");
    await as(one, (user) => createExportSensitiveFieldRuleForTenant(user, { moduleName: "LEADS", fieldKey: "id_number" }));
    equal(await waits(), ["id_number"], "a question that goes to a field with a rule: the file needs approval too");
    equal(await as(two, () => sensitiveColumnsForExport(two.tenantId, "REPORTS", { reportKind: "TABLE", table: "PORTAL_SUBMISSIONS" })), [], "another workspace's rule changes nothing");
    const used = async (key: string) => { const id = await fieldId(key); return (await as(one, (user) => getCustomFieldUsageForTenant(user, id))).uses.filter((use) => use.kind === "portal"); };
    equal(await used("school"), [{ kind: "portal", count: 1, names: ["Apply here"] }], "deleting a field a portal fills tells so");
    equal(await used("essay"), [{ kind: "portal", count: 1, names: ["Apply here"] }], "an application's field too");

    // ---- "Select all" with a filter on a field that is gone
    const filter = [{ conditions: [{ field: "customFields.motto", operator: "equals", value: "Onwards" }] }], chosen = () => as(one, (user) => applicationIds(user, "", { fields: filter, strictFields: true }));
    equal((await chosen()).ids, [applicationId], "a filter on an own field selects what matches");
    await q(`update "FieldDefinition" set "deletedAt" = now() where id = $1`, [await fieldId("motto")]);
    await refused(chosen(), /FILTER_UNSUPPORTED/, "once the field is gone nothing is selected, instead of everything");
    console.log(`portal-upkeep-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    const tenants = both.map((entry) => entry.tenantId);
    for (const { storageKey } of await q(`select "storageKey" from "FileObject" where "tenantId" = any($1::text[])`, [tenants])) await deletePrivateFile(storageKey).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((entry) => entry.table_name as string);
    for (const id of tenants) {
      for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [id]).catch(() => undefined);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]).catch(() => undefined);
    }
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
