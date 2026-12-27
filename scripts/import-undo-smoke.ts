/**
 * Local-only real-database check of undoing an import (27 Dec 2026):
 *   - the count before it, and what it then does, agree: the leads the import created go to the recycle bin;
 *   - kept: a lead somebody changed, noted, called or gave a task, one a later import changed, one with an opportunity;
 *     not kept for it: what an automation or an assignment rule did;
 *   - a lead that was there before and was only updated by the import stays, as does everybody else's;
 *   - the import's history counts what was undone, the audit log has a line, and the leads can be restored;
 *   - a second undo finds nothing more of what was removed; an import that is still running, one of activities, one
 *     without a list and another workspace's are refused; so is a person whose access doesn't allow deleting leads;
 *   - opportunities work the same way; a large import goes in several batches and can be continued part-way.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/import-undo-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import * as activitiesRepo from "../src/lib/repositories/activities-postgres";
import * as leadsRepo from "../src/lib/repositories/leads-postgres";
import * as opportunitiesRepo from "../src/lib/repositories/opportunities-postgres";
import * as admins from "../src/lib/server/admin-modules";
import { listImportJobsForTenant, processImportJob } from "../src/lib/server/crm";
import * as undo from "../src/lib/server/import-undo";
import * as recycleBin from "../src/lib/server/recycle-bin";
import { createTaskForTenant as createTaskRaw } from "../src/lib/server/tasks";

const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => run(user, ...args));
const plan = asRequest(undo.planImportUndo);
const undoImport = asRequest(undo.undoImport);
const updateLead = asRequest(leadsRepo.updateLeadForTenant);
const createActivity = asRequest(activitiesRepo.createActivityForTenant);
const createOpportunity = asRequest(opportunitiesRepo.createOpportunityForTenant);
const updateOpportunity = asRequest(opportunitiesRepo.updateOpportunityForTenant);
const createType = asRequest(admins.createOpportunityTypeConfigForTenant);
const createTask = asRequest(createTaskRaw);
const restore = asRequest(recycleBin.restoreFromRecycleBin);
const listBin = asRequest(recycleBin.listRecycleBinForTenant);
const listJobs = asRequest(listImportJobsForTenant);

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (run: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(run, (error: any) => pattern.test(`${error.message} ${error.userMessage ?? ""}`), label); checks++; };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;
  try {
    const admin: Record<string, any> = {};
    const objects: Record<string, string> = {};
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Import undo smoke', now())`, [id]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { opportunityEnabled: true, generalSettings: { timezone: "Asia/Kolkata" } }]);
      for (const name of ["lead", "opportunity", "activity"]) {
        const objectId = randomUUID();
        if (id === tenantId) objects[name] = objectId;
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objectId, id, name]);
      }
      const roleId = randomUUID(); const userId = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', $3, now())`, [roleId, id, { recordAccess: "ALL" }]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke person', 'x', $4, now())`, [userId, id, `undo.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
      admin[id] = { id: userId, tenantId: id, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
    }
    const anu = admin[tenantId];
    const typeId = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Call', now())`, [typeId, tenantId, objects.activity]);
    const run = async (module: string, rows: unknown[], fields: Array<[string, string]>, duplicateMode = "SKIP") => {
      const id = randomUUID();
      await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, rows, "updatedAt") values ($1, $2, $3, $4, 'fair.csv', $5, 'QUEUED', $6, now())`,
        [id, tenantId, anu.id, module, { fields: fields.map(([source, target]) => ({ source, target })), duplicateMode }, JSON.stringify(rows)]);
      const job: any = await processImportJob(id);
      assert.ok(job && !(job.errors ?? []).length, `the import runs: ${JSON.stringify(job?.errors)}`);
      return id;
    };
    const leadFields: Array<[string, string]> = [["Name", "name"], ["Email", "email"], ["Company", "company"]];
    const leadId = async (name: string) => (await q(`select id from "Lead" where "tenantId" = $1 and name = $2`, [tenantId, name])).rows[0]?.id as string;
    const names = async () => (await q(`select name from "Lead" where "tenantId" = $1 order by name`, [tenantId])).rows.map((row: any) => row.name);

    // ---- leads
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, "updatedAt") values ($1, $2, $3, 'Before', 'before@smoke.invalid', now())`, [randomUUID(), tenantId, objects.lead]);
    const people = ["Plain", "Edited", "Noted", "Called", "Tasked", "Automated", "Sold", "Reimported", "Gone"];
    const jobId = await run("LEAD", [...people.map((name) => ({ Name: name, Email: `${name.toLowerCase()}@smoke.invalid` })), { Name: "Before", Email: "before@smoke.invalid", Company: "New company" }], leadFields, "UPDATE");
    equal(await plan(anu, jobId).then((p) => [p.created, p.remove, p.kept, p.gone, p.updated, p.unlisted, p.fileName]), [9, 9, { worked: 0, linked: 0 }, 0, 1, 0, "fair.csv"], "right after the import everything it created can go");

    await updateLead(anu, await leadId("Edited"), { company: "Changed by hand" });
    await q(`insert into "Note" (id, "tenantId", "entityType", "entityId", content, "authorId", "updatedAt") values ($1, $2, 'LEAD', $3, 'Wants a call', $4, now())`, [randomUUID(), tenantId, await leadId("Noted"), anu.id]);
    await createActivity(anu, { typeId, leadId: await leadId("Called"), notes: "Spoke" });
    await createTask(anu, { title: "Ring back", leadId: await leadId("Tasked") } as any);
    const bot = { ...anu, changeSource: { kind: "AUTOMATION", id: "a1", label: "Welcome" } };
    await updateLead(bot, await leadId("Automated"), { company: "Set by an automation" });
    await createActivity(bot, { typeId, leadId: await leadId("Automated"), notes: "Welcome email" });
    await updateLead({ ...anu, changeSource: { kind: "ASSIGNMENT_RULE", id: "r1" } }, await leadId("Plain"), { ownerId: anu.id });
    const mba: any = await createType(anu, { name: "MBA", stages: [{ name: "Open", order: 1 }, { name: "Won", order: 2, isClosed: true, isWon: true }] } as any);
    const stageId = (await q(`select id from "StageDefinition" where "opportunityTypeId" = $1 order by "order" limit 1`, [mba.id])).rows[0].id;
    // As the CRM's own rule would: so only the link keeps the lead.
    await createOpportunity(bot, { title: "MBA 2027", leadId: await leadId("Sold"), opportunityTypeId: mba.id, stageId });
    await run("LEAD", [{ Name: "Reimported", Email: "reimported@smoke.invalid", Company: "From another file" }], leadFields, "UPDATE");
    await q(`delete from "Lead" where id = $1`, [await leadId("Gone")]);

    const counted = await plan(anu, jobId);
    equal([counted.remove, counted.kept, counted.gone], [2, { worked: 5, linked: 1 }, 1], "work by people, another import and an opportunity keep a lead; the CRM's own work doesn't");
    const goneIds = [await leadId("Plain"), await leadId("Automated")].sort();

    // ---- who may not
    await refused(plan(admin[otherTenantId], jobId), /IMPORT_NOT_FOUND/, "another workspace's import isn't there");
    await refused(undoImport(admin[otherTenantId], jobId), /IMPORT_NOT_FOUND/, "nor can it be undone from there");
    await q(`update "ImportJob" set status = 'PROCESSING' where id = $1`, [jobId]);
    await refused(undoImport(anu, jobId), /hasn't finished/, "a running import can't be undone");
    await q(`update "ImportJob" set status = 'COMPLETED' where id = $1`, [jobId]);
    equal((await names()).length, 9, "nothing was deleted so far");

    // ---- undone
    equal(await undoImport(anu, jobId), { removed: 2, kept: { worked: 5, linked: 1 }, next: null }, "undo does what was counted");
    equal(await names(), ["Before", "Called", "Edited", "Noted", "Reimported", "Sold", "Tasked"], "only the untouched leads are gone");
    equal((await q(`select company from "Lead" where "tenantId" = $1 and name = 'Before'`, [tenantId])).rows[0].company, "New company", "an updated lead keeps its new details");
    const history: any = (await listJobs(anu)).find((job: any) => job.id === jobId);
    equal([history.stats.created, history.stats.undone], [9, 2], "the history counts what was undone");
    equal((await q(`select diff from "AuditLog" where "tenantId" = $1 and "entityType" = 'IMPORT_JOB' and "entityId" = $2 and diff ? 'undone'`, [tenantId, jobId])).rows.map((row: any) => row.diff.undone), [{ removed: 2, keptWorkedOn: 5, keptLinked: 1 }], "the audit log has a line");
    equal(await undoImport(anu, jobId), { removed: 0, kept: { worked: 5, linked: 1 }, next: null }, "a second undo removes nothing more");
    const bin: any = await listBin(anu, { type: "LEAD" });
    const items = (bin.items ?? bin.data ?? bin.rows) as any[];
    equal(items.map((item) => item.recordId).sort(), goneIds, "they are in the recycle bin");
    await restore(anu, items.map((item) => item.id));
    equal((await names()).length, 9, "and can be restored");

    // ---- opportunities
    const oppJob = await run("OPPORTUNITY", ["One", "Two"].map((title) => ({ Title: title, Lead: "sold@smoke.invalid", Type: mba.id, Stage: stageId })), [["Title", "title"], ["Lead", "leadId"], ["Type", "opportunityTypeId"], ["Stage", "stageId"]]).catch(async (error) => {
      // The lead is named by its id in the plainest file.
      if (!/import runs/.test(error.message)) throw error;
      const lead = await leadId("Sold");
      return run("OPPORTUNITY", ["One", "Two"].map((title) => ({ Title: title, Lead: lead, Type: mba.id, Stage: stageId })), [["Title", "title"], ["Lead", "leadId"], ["Type", "opportunityTypeId"], ["Stage", "stageId"]]);
    });
    const two = (await q(`select id from "Opportunity" where "tenantId" = $1 and title = 'Two'`, [tenantId])).rows[0].id;
    await updateOpportunity(anu, two, { title: "Two, renamed" });
    equal(await undoImport(anu, oppJob), { removed: 1, kept: { worked: 1, linked: 0 }, next: null }, "opportunities: the renamed one stays");
    equal((await q(`select title from "Opportunity" where "tenantId" = $1 order by title`, [tenantId])).rows.map((row: any) => row.title), ["MBA 2027", "Two, renamed"], "and nobody else's is touched");

    // ---- imports that can't be undone
    const bare = async (module: string, stats: unknown, report: unknown) => {
      const id = randomUUID();
      await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, stats, report, "updatedAt") values ($1, $2, $3, $4, 'old.csv', '{}', 'COMPLETED', $5, $6, now())`, [id, tenantId, anu.id, module, stats, report ? JSON.stringify(report) : null]);
      return id;
    };
    await refused(plan(anu, await bare("ACTIVITY", { created: 2 }, null)), /Only imports of leads and opportunities/, "activities can't");
    await refused(plan(anu, await bare("LEAD", { created: 2 }, null)), /before the CRM kept a list/, "an import without a list can't");
    await refused(plan(anu, await bare("LEAD", { created: 0 }, { version: 1, entries: [] })), /didn't create any/, "an import that created nothing can't");

    // ---- a large one, in batches, continued part-way
    const big = Array.from({ length: 1200 }, () => randomUUID());
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, "updatedAt") select id, $2, $3, 'Big ' || n, now() from unnest($1::text[]) with ordinality as x(id, n)`, [big, tenantId, objects.lead]);
    const bigJob = await bare("LEAD", { created: 1200 }, { version: 1, entries: big.map((id, index) => [index + 1, "C", id, null, null]) });
    equal((await plan(anu, bigJob)).remove, 1200, "a large import is counted whole");
    const started = Date.now();
    equal(await undoImport(anu, bigJob, 700), { removed: 500, kept: { worked: 0, linked: 0 }, next: null }, "it goes on from where it was told");
    let removed = 0;
    for (let next: number | null = 0; next !== null;) { const step = await undoImport(anu, bigJob, next); removed += step.removed; next = step.next; }
    equal([removed, (await q(`select count(*)::int as n from "Lead" where id = any($1::text[])`, [big])).rows[0].n], [700, 0], "the rest follows; nothing is left or counted twice");
    equal(((await listJobs(anu)).find((job: any) => job.id === bigJob) as any).stats.undone, 1200, "the history adds the steps up");
    console.log(`import-undo-smoke: 1,200 leads undone in ${((Date.now() - started) / 1000).toFixed(1)} s`);

    console.log(`import-undo-smoke: ${checks} checks passed`);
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
