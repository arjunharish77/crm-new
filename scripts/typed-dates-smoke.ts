/**
 * Local-only real-database check that a date typed the way the CRM shows it is stored as that day (audit of
 * January 2027, INT-17). The CRM shows 5 January 2004 as 05/01/2004; sent back in, it was stored as 1 May, and
 * 25/01/2004 was refused. One reader now reads every typed date (src/lib/typed-date.ts). Checked here, in a
 * workspace set to India, through the functions an import row, the API and a connected app use:
 *   - a custom Date field and a custom Date and time field of a lead, on create and on update;
 *   - an opportunity's expected close date, on create and on update;
 *   - an import of leads with a date column, one of activities with "Due at" and one of opportunities with an
 *     expected close date (new ones and ones it updates): the preview and the run
 *     agree row by row, a refused row says what to write, and nothing of a refused row is saved.
 * Temporary workspace, removed afterwards.
 *
 * Run it on a DISPOSABLE cluster:   tsx scripts/typed-dates-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { FieldRuleError } from "../src/lib/field-rules";
import { createLeadForTenant, updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { createOpportunityForTenant, updateOpportunityForTenant } from "../src/lib/repositories/opportunities-postgres";
import { createCustomFieldForTenant } from "../src/lib/server/admin-modules";
import { previewImportForTenant, processImportJob } from "../src/lib/server/crm";
import { importRowFailureReason } from "../src/lib/server/import-report";
import { serverError } from "../src/lib/server/http";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

const WRITE = "Write dates as 2027-01-05 or 05/01/2027.";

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

  const tenantId = randomUUID();
  const n = String(Date.now()).slice(-6) + String(process.pid % 100).padStart(2, "0");
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [tenantId, `Typed dates smoke ${n}`]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { opportunityEnabled: true, generalSettings: { timezone: "Asia/Kolkata" } }]);
    const objects: Record<string, string> = {};
    for (const name of ["lead", "opportunity", "activity"]) {
      objects[name] = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[name], tenantId, name]);
    }
    const [roleId, userId, typeId, stageId, activityTypeId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', $3, now())`, [roleId, tenantId, { recordAccess: "ALL" }]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke person', 'x', $4, now())`, [userId, tenantId, `dates.${n}@smoke.invalid`, roleId]);
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [typeId, tenantId, objects.opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'Applied', 1, now())`, [stageId, tenantId, typeId]);
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Follow up', now())`, [activityTypeId, tenantId, objects.activity]);
    const admin: any = { id: userId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
    // Each call as a request makes it: inside the person's workspace.
    const as = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId, userId, roleId: null }, run);
    const refusalOf = (run: () => Promise<unknown>) => as(run).then(() => null, (caught) => caught);

    await as(() => createCustomFieldForTenant(admin, { objectType: "LEAD", key: "dob", label: "Date of birth", type: "DATE", order: 1 }));
    await as(() => createCustomFieldForTenant(admin, { objectType: "LEAD", key: "visit", label: "Campus visit", type: "DATETIME", order: 2 }));
    const storedOf = async (leadId: string, key: string) => {
      const row = (await q(`select v."valueDate" from "CustomFieldValue" v join "FieldDefinition" f on f.id = v."fieldDefinitionId" where v."tenantId" = $1 and v."recordId" = $2 and f.key = $3`, [tenantId, leadId, key]))[0];
      return row?.valueDate ? new Date(row.valueDate).toISOString() : null;
    };
    const leadCount = async () => (await q(`select count(*)::int as n from "Lead" where "tenantId" = $1`, [tenantId]))[0].n as number;

    // ---- A lead's own Date field, as an import row, the API and a connected app write it ----
    for (const [typed, day] of [["05/01/2004", "2004-01-05"], ["12/11/2003", "2003-11-12"], ["25/01/2004", "2004-01-25"], ["2004-01-05", "2004-01-05"], ["5 Jan 2004", "2004-01-05"]]) {
      const lead: any = await as(() => createLeadForTenant(admin, { name: `Born ${typed}`, customFields: { dob: typed } }, null, undefined, { creatorOwns: true }));
      equal([await storedOf(lead.id, "dob"), lead.customFields?.dob], [`${day}T00:00:00.000Z`, `${day}T00:00:00.000Z`], `${typed} is stored, and read back, as ${day}`);
    }
    const before = await leadCount();
    for (const typed of ["13/25/2004", "31/02/2004", "05/01/04", "soon"]) {
      const error = await refusalOf(() => createLeadForTenant(admin, { name: `Born ${typed}`, customFields: { dob: typed } }, null, undefined, { creatorOwns: true }));
      equal([error instanceof FieldRuleError, error?.message, error?.fieldErrors], [true, `Date of birth: ${WRITE}`, { dob: WRITE }], `${typed} is refused with what to write`);
    }
    equal(await leadCount(), before, "a refused date leaves no lead behind");
    const answer = serverError("Failed to create lead", new FieldRuleError({ dob: WRITE }, `Date of birth: ${WRITE}`));
    equal([answer.status, (await answer.json()).message], [400, `Date of birth: ${WRITE}`], "the API answers 400 with that sentence");

    const asha: any = await as(() => createLeadForTenant(admin, { name: "Asha", email: `asha.${n}@smoke.invalid`, customFields: { dob: "2004-03-03" } }, null, undefined, { creatorOwns: true }));
    await as(() => updateLeadForTenant(admin, asha.id, { customFields: { dob: "07/08/2004", visit: "05/01/2027, 09:15 PM" } }));
    equal([await storedOf(asha.id, "dob"), await storedOf(asha.id, "visit")], ["2004-08-07T00:00:00.000Z", "2027-01-05T15:45:00.000Z"], "an update reads the day first, and a time as the workspace's (India)");
    const refused = await refusalOf(() => updateLeadForTenant(admin, asha.id, { company: "Not saved", customFields: { visit: "13/25/2027 10:00" } }));
    equal([refused?.message, await storedOf(asha.id, "visit"), (await q(`select company from "Lead" where id = $1`, [asha.id]))[0].company], [`Campus visit: ${WRITE}`, "2027-01-05T15:45:00.000Z", null], "a refused update changes nothing");

    // ---- An opportunity's expected close date ----
    // The database keeps a day as its own midnight: compared with the same day written the year first.
    const closesOn = async (id: string, day: string) => (await q(`select "expectedCloseDate" = $2::timestamptz as same from "Opportunity" where id = $1`, [id, day]))[0].same;
    const deal: any = await as(() => createOpportunityForTenant(admin, { leadId: asha.id, opportunityTypeId: typeId, title: "Asha MBA", expectedCloseDate: "05/01/2027" }, undefined, { creatorOwns: true }));
    equal(await closesOn(deal.id, "2027-01-05"), true, "a close date typed 05/01/2027 is 5 January");
    await as(() => updateOpportunityForTenant(admin, deal.id, { expectedCloseDate: "25/01/2027" }));
    equal(await closesOn(deal.id, "2027-01-25"), true, "25/01/2027 is accepted on an update");
    await as(() => updateOpportunityForTenant(admin, deal.id, { expectedCloseDate: "2027-02-10" }));
    equal(await closesOn(deal.id, "2027-02-10"), true, "a date written the year first is saved as before");
    const closeRefused = await refusalOf(() => updateOpportunityForTenant(admin, deal.id, { expectedCloseDate: "13/25/2027" }));
    equal([closeRefused?.message, await closesOn(deal.id, "2027-02-10")], [`Expected close date: ${WRITE}`, true], "a close date nobody can read is refused, and the old one stays");

    // ---- Imports: the preview and the run agree, row by row ----
    const run = async (module: string, rows: unknown[], fields: unknown[], duplicateMode = "SKIP") => {
      const jobId = randomUUID();
      await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, rows, "updatedAt") values ($1, $2, $3, $4, 'typed-dates-smoke.csv', $5, 'QUEUED', $6, now())`, [jobId, tenantId, userId, module, { fields, duplicateMode }, JSON.stringify(rows)]);
      return (await processImportJob(jobId)) as any;
    };
    const failuresOf = (job: any) => (job?.errors ?? []).map((row: any) => [row.row, importRowFailureReason(row.message)]);

    const leadRows = [
      { Name: "Row one", Email: `row1.${n}@smoke.invalid`, Born: "05/01/2004" },
      { Name: "Row two", Email: `row2.${n}@smoke.invalid`, Born: "25/01/2004" },
      { Name: "Row three", Email: `row3.${n}@smoke.invalid`, Born: "13/25/2004" },
      { Name: "Row four", Email: `row4.${n}@smoke.invalid`, Born: "2004-01-05" },
      { Name: "Row five", Email: `row5.${n}@smoke.invalid`, Born: "05/01/04" },
    ];
    const leadMappings = [{ source: "Name", target: "name" }, { source: "Email", target: "email" }, { source: "Born", target: "customFields.dob" }];
    const leadPreview: any = await as(() => previewImportForTenant(admin, { module: "LEAD", rows: leadRows, mappings: leadMappings, duplicateMode: "SKIP" } as never, { everyFailure: true }));
    equal([leadPreview.wouldCreate, leadPreview.wouldFail], [3, 2], "the preview of a file of leads: three rows to create, two with a date nobody can read");
    equal(leadPreview.failReasons.map((group: any) => [group.reason, group.examples.map((item: any) => item.row)]), [[`Date of birth: ${WRITE}`, [3, 5]]], "and it says what to write, with the rows");
    const leadJob = await run("LEAD", leadRows, leadMappings);
    equal([leadJob.stats.created, leadJob.stats.failed, failuresOf(leadJob)], [3, 2, [[3, `Date of birth: ${WRITE}`], [5, `Date of birth: ${WRITE}`]]], "the run refuses the same rows with the same sentence");
    const born = await q(`select l.name, v."valueDate" from "Lead" l join "CustomFieldValue" v on v."recordId" = l.id join "FieldDefinition" f on f.id = v."fieldDefinitionId" and f.key = 'dob' where l."tenantId" = $1 and l.name like 'Row %' order by l.name`, [tenantId]);
    equal(born.map((row) => [row.name, new Date(row.valueDate).toISOString().slice(0, 10)]), [["Row four", "2004-01-05"], ["Row one", "2004-01-05"], ["Row two", "2004-01-25"]], "the imported days are the days typed");
    equal((await q(`select count(*)::int as n from "Lead" where "tenantId" = $1 and name in ('Row three', 'Row five')`, [tenantId]))[0].n, 0, "a refused row leaves no lead behind");

    const activityRows = [
      { Type: activityTypeId, Lead: asha.id, Notes: `Day first ${n}`, Due: "05/01/2027" },
      { Type: activityTypeId, Lead: asha.id, Notes: `With a time ${n}`, Due: "25/01/2027 10:00" },
      { Type: activityTypeId, Lead: asha.id, Notes: `No such month ${n}`, Due: "13/25/2027" },
      { Type: activityTypeId, Lead: asha.id, Notes: `Year first ${n}`, Due: "2027-01-05" },
    ];
    const activityMappings = [{ source: "Type", target: "typeId" }, { source: "Lead", target: "leadId" }, { source: "Notes", target: "notes" }, { source: "Due", target: "dueAt" }];
    const activityPreview: any = await as(() => previewImportForTenant(admin, { module: "ACTIVITY", rows: activityRows, mappings: activityMappings, duplicateMode: "CREATE" } as never, { everyFailure: true }));
    equal([activityPreview.wouldCreate, activityPreview.wouldFail, activityPreview.failReasons.map((group: any) => group.reason)], [3, 1, [`Due at: ${WRITE}`]], "the preview of a file of activities refuses the due date nobody can read");
    const activityJob = await run("ACTIVITY", activityRows, activityMappings, "CREATE");
    equal([activityJob.stats.created, failuresOf(activityJob)], [3, [[3, `Due at: ${WRITE}`]]], "and the run does the same");
    const due = await q(`select notes, "dueAt" = '2027-01-05'::timestamptz as "fifth", "dueAt" from "Activity" where "tenantId" = $1 and notes like $2 order by notes`, [tenantId, `% ${n}`]);
    equal(due.map((row) => [row.notes, row.fifth]), [[`Day first ${n}`, true], [`With a time ${n}`, false], [`Year first ${n}`, true]], "05/01/2027 is due on the same day as 2027-01-05");
    equal(new Date(due[1].dueAt).toISOString(), "2027-01-25T04:30:00.000Z", "and a time without a zone is the workspace's time");

    // Opportunities: a new one, one that updates an existing opportunity (05/01/2027 was stored as 1 May there), and two nobody can read.
    const other: any = await as(() => createOpportunityForTenant(admin, { leadId: asha.id, opportunityTypeId: typeId, title: `Update me ${n}`, expectedCloseDate: "2027-03-03" }, undefined, { creatorOwns: true }));
    const dealRows = [
      { Lead: asha.id, Type: typeId, Title: `New deal ${n}`, Closes: "05/01/2027" },
      { Lead: asha.id, Type: typeId, Title: `Update me ${n}`, Closes: "05/01/2027" },
      { Lead: asha.id, Type: typeId, Title: `No such month ${n}`, Closes: "13/25/2027" },
      { Lead: asha.id, Type: typeId, Title: "Asha MBA", Closes: "31/02/2027" },
    ];
    const dealMappings = [{ source: "Lead", target: "leadId" }, { source: "Type", target: "opportunityTypeId" }, { source: "Title", target: "title" }, { source: "Closes", target: "expectedCloseDate" }];
    const dealPreview: any = await as(() => previewImportForTenant(admin, { module: "OPPORTUNITY", rows: dealRows, mappings: dealMappings, duplicateMode: "UPDATE" } as never, { everyFailure: true }));
    equal([dealPreview.wouldCreate, dealPreview.wouldUpdate, dealPreview.failReasons.map((group: any) => [group.reason, group.examples.map((item: any) => item.row)])], [1, 1, [[`Expected close date: ${WRITE}`, [3, 4]]]], "the preview of a file of opportunities refuses the close dates nobody can read");
    const dealJob = await run("OPPORTUNITY", dealRows, dealMappings, "UPDATE");
    equal([dealJob.stats.created, dealJob.stats.updated, failuresOf(dealJob)], [1, 1, [[3, `Expected close date: ${WRITE}`], [4, `Expected close date: ${WRITE}`]]], "and the run refuses the same rows with the same sentence");
    const imported = (await q(`select id from "Opportunity" where "tenantId" = $1 and title = $2`, [tenantId, `New deal ${n}`]))[0];
    equal([await closesOn(imported.id, "2027-01-05"), await closesOn(other.id, "2027-01-05"), await closesOn(deal.id, "2027-02-10")], [true, true, true], "05/01/2027 is 5 January in a new and in an updated opportunity, and a refused row changes nothing");

    console.log(`Typed dates smoke: ${checks} checks passed.`);
  } finally {
    const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name as string);
    for (let pass = 0; pass < 6; pass++) {
      for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
      if (await q(`delete from "Tenant" where id = $1`, [tenantId]).then(() => true, () => false)) break;
    }
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
