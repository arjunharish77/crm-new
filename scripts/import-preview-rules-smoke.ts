/**
 * Local-only real-database check of the import preview and the workspace's field rules (owner's answers 32 and 36, 25 Dec 2026):
 *   - the preview counts the rows the run will refuse for a field rule, for a choice that doesn't belong to its parent
 *     dropdown, for a parent dropdown changed without its dependent one, and for a value of the wrong kind, grouped by
 *     reason in plain words with example rows;
 *   - it writes nothing;
 *   - a row is judged against what an earlier row of the same file leaves on the record it updates, as the run does;
 *   - the run of the same file then creates, updates and refuses exactly the rows the preview said, with the same messages
 *     (leads and opportunities);
 *   - a row that is skipped as a duplicate is not judged; with "create duplicates" it is judged as a new record;
 *   - a file without custom columns, and a workspace without rules, are previewed as before;
 *   - it stays fast: 2,000 rows always, and as many as IMPORT_PREVIEW_TIMING_ROWS says when set (20,000 was measured).
 * And of the duplicate lookup, which the preview and the run make for a batch of rows at a time since 26 Dec 2026:
 *   - the batched lookup gives every row the answer the lookup for one row gives (kept in lib/server/import-duplicates.ts),
 *     compared row by row over several thousand mixed lead rows and over opportunity and activity rows: capitals and
 *     spaces, the oldest of several, merged-away and deleted records, rows without the key, another workspace's records,
 *     a due time that is no date (only that row fails);
 *   - a file that repeats a NEW email (or an opportunity's lead and title) is previewed as the run handles it: the
 *     later rows are skipped or update the record the first one creates, and are judged against what it leaves;
 *   - the run still sees what its earlier rows wrote, inside a batch and across batches;
 *   - how long the old and the new lookup take for the same rows is printed (and for IMPORT_PREVIEW_TIMING_ROWS rows).
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/import-preview-rules-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import * as leadsRepo from "../src/lib/repositories/leads-postgres";
import * as opportunitiesRepo from "../src/lib/repositories/opportunities-postgres";
import * as admins from "../src/lib/server/admin-modules";
import { previewImportForTenant, processImportJob } from "../src/lib/server/crm";
import { findDuplicateForImport, findDuplicatesForImport, type ImportDuplicateModule } from "../src/lib/server/import-duplicates";
import { importRowFailureReason } from "../src/lib/server/import-report";

// Each call as a request makes it: inside the person's workspace (what workspace isolation checks).
const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => run(user, ...args));
const createField = asRequest(admins.createCustomFieldForTenant);
const updateField = asRequest(admins.updateCustomFieldForTenant);
const createLead = asRequest(leadsRepo.createLeadForTenant);
const getLead = asRequest(leadsRepo.getLeadForTenant);
const createOpportunity = asRequest(opportunitiesRepo.createOpportunityForTenant);
const previewImport = asRequest(previewImportForTenant);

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
  const tenants = [randomUUID(), randomUUID(), randomUUID()];
  const [tenantId, plainTenantId, matchTenantId] = tenants;
  const count = async (sql: string, args: unknown[]) => Number((await q(`select count(*)::int as n from ${sql}`, args)).rows[0].n);
  try {
    const objectIds: Record<string, Record<string, string>> = {};
    const admin: Record<string, any> = {};
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Import preview smoke', now())`, [id]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { opportunityEnabled: true, generalSettings: { timezone: "Asia/Kolkata" } }]);
      objectIds[id] = {};
      for (const name of ["lead", "opportunity", "activity"]) {
        objectIds[id][name] = randomUUID();
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objectIds[id][name], id, name]);
      }
      const roleId = randomUUID(); const userId = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', $3, now())`, [roleId, id, { recordAccess: "ALL" }]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke person', 'x', $4, now())`, [userId, id, `preview.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
      admin[id] = { id: userId, tenantId: id, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
    }
    const anu = admin[tenantId];
    const field = async (input: Record<string, unknown>, user = anu) => (await createField(user, input)).id as string;
    const university = await field({ objectType: "LEAD", key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Amity", "Jain"], order: 1 });
    const course = await field({ objectType: "LEAD", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BCA", "MCA", "Counselling call"], order: 2 });
    const rollMessage = "Enter the roll number in digits (4 to 8).";
    await field({ objectType: "LEAD", key: "roll", label: "Roll number", type: "TEXT", order: 3, rules: { minLength: 4, maxLength: 8, format: "DIGITS", message: rollMessage } });
    await field({ objectType: "LEAD", key: "marks", label: "Marks", type: "NUMBER", order: 4 });
    await updateField(anu, course, { dependsOn: { parentId: university, optionParents: { MBA: ["Manipal", "Amity"], BCA: ["Manipal"], MCA: ["Jain"] } } });
    const mappings = [
      { source: "Name", target: "name" }, { source: "Email", target: "email" }, { source: "Roll", target: "customFields.roll" }, { source: "Marks", target: "customFields.marks" },
      { source: "University", target: "customFields.university" }, { source: "Course", target: "customFields.course" },
    ];
    const custom = async (leadId: string) => ((await getLead(anu, leadId)) as any).customFields;
    const alone = (child: string, value: string, parent: string, to: string) => `${child} is “${value}”, which isn't a choice when ${parent} is “${to}”. Give a ${child} that fits in the same change, or empty it.`;
    const LEFT = "University would change, but the lead's Course doesn't belong to the new University";
    const PAIR = "Course isn't a choice for its University";
    const WRONG_KIND = "A custom field has a value of the wrong kind (for example text in a number field).";
    // Runs the file as the worker does, and gives the finished job.
    const run = async (module: string, rows: unknown[], fields: unknown[], duplicateMode: string, user = anu) => {
      const jobId = randomUUID();
      await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, rows, "updatedAt") values ($1, $2, $3, $4, 'preview-smoke.csv', $5, 'QUEUED', $6, now())`,
        [jobId, user.tenantId, user.id, module, { fields, duplicateMode }, JSON.stringify(rows)]);
      return (await processImportJob(jobId)) as any;
    };
    const failuresOf = (job: any) => (job?.errors ?? []).map((row: any) => [row.row, importRowFailureReason(row.message)]);

    // ---- leads: rows of every kind
    const asha: any = await createLead(anu, { name: "Asha", email: "asha@smoke.invalid", customFields: { university: "Manipal", course: "BCA" } });
    const bina: any = await createLead(anu, { name: "Bina", email: "bina@smoke.invalid", customFields: { university: "Jain", course: "MCA" } });
    const chitra: any = await createLead(anu, { name: "Chitra", email: "chitra@smoke.invalid" });
    const rows = [
      { Name: "New fine", Email: "new1@smoke.invalid", University: "Manipal", Course: "MBA", Roll: "1234" }, //  1 created
      { Name: "New bad roll", Email: "new2@smoke.invalid", Roll: "12-34" },                                  //  2 refused: the field's rule
      { Name: "New wrong pair", Email: "new3@smoke.invalid", University: "Jain", Course: "BCA" },            //  3 refused: the choice doesn't belong
      { Name: "Asha", Email: "asha@smoke.invalid", University: "Jain" },                                     //  4 refused: University alone, BCA would be left
      { Name: "Asha", Email: "asha@smoke.invalid", University: "Jain", Course: "MCA" },                      //  5 updated: the pair
      { Name: "Asha", Email: "asha@smoke.invalid", Course: "BCA" },                                          //  6 refused: against the Jain that row 5 leaves
      { Name: "Bina", Email: "bina@smoke.invalid", University: "Manipal" },                                  //  7 refused: University alone, MCA would be left
      { Name: "Bina", Email: "bina@smoke.invalid", Course: "MCA" },                                          //  8 updated: nothing to change
      { Name: "Chitra", Email: "chitra@smoke.invalid", University: "Amity" },                                //  9 updated: no Course yet
      { Name: "Chitra", Email: "chitra@smoke.invalid", Course: "BCA" },                                      // 10 refused: against the Amity that row 9 leaves
      { Name: "New bad number", Email: "new4@smoke.invalid", Marks: "lots" },                                // 11 refused: not a number
      { Name: "New parent only", Email: "new5@smoke.invalid", University: "Amity" },                         // 12 created
      { Name: "Asha", Email: "asha@smoke.invalid", Roll: "ab" },                                             // 13 refused: the field's rule
      { Name: "No email", University: "Jain", Course: "MCA" },                                               // 14 created
    ];
    const before = [await count(`"Lead" where "tenantId" = $1`, [tenantId]), await count(`"CustomFieldValue" where "tenantId" = $1`, [tenantId]), await count(`"AuditLog" where "tenantId" = $1`, [tenantId])];
    const preview: any = await previewImport(anu, { module: "LEAD", rows, mappings, duplicateMode: "UPDATE" });
    equal([preview.total, preview.wouldCreate, preview.wouldUpdate, preview.wouldSkip, preview.wouldFail, preview.isDestructive], [14, 3, 3, 0, 8, true], "the preview counts the rows the field rules will refuse among the rows that won't be imported");
    equal(preview.sampleErrors, [
      { row: 2, message: `Roll number: ${rollMessage}` },
      { row: 3, message: "“BCA” isn't a choice for Course when University is “Jain”." },
      { row: 4, message: alone("Course", "BCA", "University", "Jain") },
      { row: 6, message: "“BCA” isn't a choice for Course when University is “Jain”." },
      { row: 7, message: alone("Course", "MCA", "University", "Manipal") },
      { row: 10, message: "“BCA” isn't a choice for Course when University is “Amity”." },
      { row: 11, message: WRONG_KIND },
      { row: 13, message: `Roll number: ${rollMessage}` },
    ], "each with the message the run will give it, in row order; rows 6 and 10 are judged against what rows 5 and 9 leave");
    equal(preview.failReasons.map((group: any) => [group.reason, group.count, group.examples.map((item: any) => item.row)]), [
      [PAIR, 3, [3, 6, 10]],
      [`Roll number: ${rollMessage}`, 2, [2, 13]],
      [LEFT, 2, [4, 7]],
      [WRONG_KIND, 1, [11]],
    ], "and grouped by reason in plain words, most rows first, with example rows");
    equal(preview.failReasons.reduce((total: number, group: any) => total + group.count, 0), preview.wouldFail, "the groups add up to the rows that won't be imported");
    equal([await count(`"Lead" where "tenantId" = $1`, [tenantId]), await count(`"CustomFieldValue" where "tenantId" = $1`, [tenantId]), await count(`"AuditLog" where "tenantId" = $1`, [tenantId]), await custom(asha.id)], [...before, { university: "Manipal", course: "BCA" }], "the preview wrote nothing");

    const job = await run("LEAD", rows, mappings, "UPDATE");
    equal([job?.stats?.created, job?.stats?.updated, job?.stats?.skipped, job?.stats?.failed], [preview.wouldCreate, preview.wouldUpdate, preview.wouldSkip, preview.wouldFail], "the run of the same file creates, updates and refuses as many rows as the preview said");
    equal(failuresOf(job), preview.sampleErrors.map((item: any) => [item.row, item.message]), "the same rows, for the same reasons");
    equal([await custom(asha.id), await custom(bina.id), await custom(chitra.id)], [{ university: "Jain", course: "MCA" }, { university: "Jain", course: "MCA" }, { university: "Amity" }], "nothing was cleared, and no pair is left that doesn't fit");
    equal([await count(`"Lead" where "tenantId" = $1 and email = any($2::text[])`, [tenantId, ["new2@smoke.invalid", "new3@smoke.invalid", "new4@smoke.invalid"]]), await count(`"Lead" where "tenantId" = $1 and email = any($2::text[])`, [tenantId, ["new1@smoke.invalid", "new5@smoke.invalid"]])], [0, 2], "a refused new row left no lead");

    // ---- a duplicate that is skipped isn't judged; one that is created anyway is judged as a new lead
    const dupRows = [{ Name: "Asha", Email: "asha@smoke.invalid", University: "Manipal" }, { Name: "Asha", Email: "asha@smoke.invalid", University: "Amity", Course: "MCA" }];
    const skipPreview: any = await previewImport(anu, { module: "LEAD", rows: dupRows, mappings, duplicateMode: "SKIP" });
    equal([skipPreview.wouldSkip, skipPreview.wouldFail, skipPreview.failReasons, skipPreview.isDestructive], [2, 0, [], false], "rows skipped as duplicates write nothing, so their values aren't judged");
    const createPreview: any = await previewImport(anu, { module: "LEAD", rows: dupRows, mappings, duplicateMode: "CREATE" });
    equal([createPreview.wouldCreate, createPreview.wouldFail, createPreview.failReasons.map((group: any) => [group.reason, group.count])], [1, 1, [[PAIR, 1]]], "with duplicates created, a parent alone is fine on the new lead and a wrong pair is not");
    const createJob = await run("LEAD", dupRows, mappings, "CREATE");
    equal([createJob?.stats?.created, createJob?.stats?.failed, failuresOf(createJob)], [1, 1, createPreview.sampleErrors.map((item: any) => [item.row, item.message])], "and the run agrees");

    // ---- nothing to judge: no custom columns, or a workspace without rules
    const plainPreview: any = await previewImport(anu, { module: "LEAD", rows: [{ Name: "Asha", Email: "asha@smoke.invalid" }, { Name: "Plain", Email: "plain@smoke.invalid" }], mappings, duplicateMode: "UPDATE" });
    equal([plainPreview.wouldUpdate, plainPreview.wouldCreate, plainPreview.wouldFail, plainPreview.failReasons], [1, 1, 0, []], "a file without custom columns is previewed as before");
    const other = admin[plainTenantId];
    await field({ objectType: "LEAD", key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Jain"], order: 1 }, other);
    await field({ objectType: "LEAD", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "MCA"], order: 2 }, other);
    await createLead(other, { name: "Asha", email: "asha@smoke.invalid", customFields: { university: "Manipal", course: "MBA" } });
    const freeRows = [{ Name: "Asha", Email: "asha@smoke.invalid", University: "Jain" }, { Name: "New", Email: "new@smoke.invalid", University: "Jain", Course: "MBA" }];
    const freePreview: any = await previewImport(other, { module: "LEAD", rows: freeRows, mappings, duplicateMode: "UPDATE" });
    const freeJob = await run("LEAD", freeRows, mappings, "UPDATE", other);
    equal([freePreview.wouldUpdate, freePreview.wouldCreate, freePreview.wouldFail, freeJob?.stats?.updated, freeJob?.stats?.created, freeJob?.stats?.failed], [1, 1, 0, 1, 1, 0], "a workspace that set no rules is refused nothing, in the preview and in the run; another workspace's rules don't reach it");

    // ---- opportunities: the record's own type decides the fields
    const typeId = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "isActive", "updatedAt") values ($1, $2, $3, 'Admission', true, now())`, [typeId, tenantId, objectIds[tenantId].opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 0, now())`, [randomUUID(), tenantId, typeId]);
    const campus = await field({ objectType: "OPPORTUNITY", key: "campus", label: "Campus", type: "DROPDOWN", options: ["North", "South"], order: 1 });
    const hostel = await field({ objectType: "OPPORTUNITY", key: "hostel", label: "Hostel", type: "DROPDOWN", options: ["Boys", "Girls", "Day scholar"], entityType: "OPPORTUNITY_TYPE", entityTypeId: typeId, order: 2 });
    await updateField(anu, hostel, { dependsOn: { parentId: campus, optionParents: { Boys: ["North"], Girls: ["South"] } } });
    const deal: any = await createOpportunity(anu, { title: "Admission 2027", leadId: asha.id, opportunityTypeId: typeId, customFields: { campus: "South", hostel: "Girls" } });
    const dealMappings = [{ source: "Lead", target: "leadId" }, { source: "Title", target: "title" }, { source: "Type", target: "opportunityTypeId" }, { source: "Campus", target: "customFields.campus" }, { source: "Hostel", target: "customFields.hostel" }];
    const dealRows = [
      { Lead: asha.id, Title: "Admission 2027", Type: typeId, Campus: "North" },                  // 1 refused: Campus alone, Girls would be left
      { Lead: asha.id, Title: "Second deal", Type: typeId, Campus: "North", Hostel: "Girls" },    // 2 refused: the choice doesn't belong
      { Lead: asha.id, Title: "Third deal", Type: typeId, Campus: "North", Hostel: "Boys" },      // 3 created
      { Lead: asha.id, Title: "Admission 2027", Type: typeId, Campus: "North", Hostel: "Boys" },  // 4 updated: the pair
    ];
    const dealPreview: any = await previewImport(anu, { module: "OPPORTUNITY", rows: dealRows, mappings: dealMappings, duplicateMode: "UPDATE" });
    equal([dealPreview.wouldCreate, dealPreview.wouldUpdate, dealPreview.wouldFail, dealPreview.failReasons.map((group: any) => [group.reason, group.count, group.examples.map((item: any) => item.row)])],
      [1, 1, 2, [["Campus would change, but the opportunity's Hostel doesn't belong to the new Campus", 1, [1]], ["Hostel isn't a choice for its Campus", 1, [2]]]], "an opportunity import is previewed the same way, by the fields of each record's type");
    const dealJob = await run("OPPORTUNITY", dealRows, dealMappings, "UPDATE");
    equal([dealJob?.stats?.created, dealJob?.stats?.updated, dealJob?.stats?.failed, failuresOf(dealJob)], [1, 1, 2, dealPreview.sampleErrors.map((item: any) => [item.row, item.message])], "and its run agrees, row for row");
    equal((await q(`select f.key, v."valueString" as value from "CustomFieldValue" v join "FieldDefinition" f on f.id = v."fieldDefinitionId" where v."tenantId" = $1 and v."recordId" = $2 order by f.key`, [tenantId, deal.id])).rows, [{ key: "campus", value: "North" }, { key: "hostel", value: "Boys" }], "the opportunity holds the pair of the row that fitted");

    // ---- a file that repeats a NEW email: the run makes the later rows duplicates of the lead the first one creates
    const twinRows = [
      { Name: "Twin", Email: "twin@smoke.invalid", University: "Manipal", Course: "BCA" },       // 1 created
      { Name: "Twin", Email: " TWIN@smoke.invalid ", University: "Jain" },                       // 2 refused: University alone, the BCA of row 1 would be left
      { Name: "Twin", Email: "twin@smoke.invalid", University: "Jain", Course: "MCA" },          // 3 updates the lead of row 1
      { Name: "Twin", Email: "Twin@Smoke.Invalid", Course: "BCA" },                              // 4 refused: against the Jain that row 3 leaves
      { Name: "Other twin", Email: "othertwin@smoke.invalid", Roll: "12-34" },                   // 5 refused: the field's rule, so no lead
      { Name: "Other twin", Email: "othertwin@smoke.invalid", Roll: "1234" },                    // 6 created: row 5 left nothing
      { Name: "Other twin", Email: "othertwin@smoke.invalid" },                                  // 7 updates the lead of row 6
      { Name: "No email twin" }, { Name: "No email twin" },                                      // 8, 9 created: no email, no duplicate
    ];
    const twinPreview: any = await previewImport(anu, { module: "LEAD", rows: twinRows, mappings, duplicateMode: "UPDATE" });
    equal([twinPreview.wouldCreate, twinPreview.wouldUpdate, twinPreview.wouldSkip, twinPreview.wouldFail], [4, 2, 0, 3], "a file that repeats a new email is previewed as the run handles it: the later rows update the lead the first one creates");
    equal(twinPreview.sampleErrors, [
      { row: 2, message: alone("Course", "BCA", "University", "Jain") },
      { row: 4, message: "“BCA” isn't a choice for Course when University is “Jain”." },
      { row: 5, message: `Roll number: ${rollMessage}` },
    ], "and they are judged against what the earlier rows of the file leave on that new lead");
    const twinJob = await run("LEAD", twinRows, mappings, "UPDATE");
    equal([twinJob?.stats?.created, twinJob?.stats?.updated, twinJob?.stats?.skipped, twinJob?.stats?.failed, failuresOf(twinJob)], [twinPreview.wouldCreate, twinPreview.wouldUpdate, twinPreview.wouldSkip, twinPreview.wouldFail, twinPreview.sampleErrors.map((item: any) => [item.row, item.message])], "the run agrees, row for row");
    equal([await count(`"Lead" where "tenantId" = $1 and lower(btrim(email)) = 'twin@smoke.invalid'`, [tenantId]), await count(`"Lead" where "tenantId" = $1 and email = 'othertwin@smoke.invalid'`, [tenantId])], [1, 1], "one lead for each repeated email");
    const skipTwins = [{ Name: "Skip twin", Email: "skiptwin@smoke.invalid" }, { Name: "Skip twin", Email: "SKIPTWIN@smoke.invalid  ", University: "Jain", Course: "BCA" }, { Name: "Lone", Email: "lone@smoke.invalid" }];
    const skipTwinPreview: any = await previewImport(anu, { module: "LEAD", rows: skipTwins, mappings, duplicateMode: "SKIP" });
    const skipTwinJob = await run("LEAD", skipTwins, mappings, "SKIP");
    equal([[skipTwinPreview.wouldCreate, skipTwinPreview.wouldSkip, skipTwinPreview.wouldFail], [skipTwinJob?.stats?.created, skipTwinJob?.stats?.skipped, skipTwinJob?.stats?.failed]], [[2, 1, 0], [2, 1, 0]], "with skip duplicates the repeated row is skipped (so its wrong pair isn't judged), in the preview and in the run");
    const createTwins = [{ Name: "Create twin", Email: "createtwin@smoke.invalid" }, { Name: "Create twin", Email: "createtwin@smoke.invalid" }];
    const createTwinPreview: any = await previewImport(anu, { module: "LEAD", rows: createTwins, mappings, duplicateMode: "CREATE" });
    const createTwinJob = await run("LEAD", createTwins, mappings, "CREATE");
    equal([[createTwinPreview.wouldCreate, createTwinPreview.wouldSkip, createTwinPreview.wouldUpdate], [createTwinJob?.stats?.created, createTwinJob?.stats?.skipped, createTwinJob?.stats?.updated]], [[2, 0, 0], [2, 0, 0]], "with create duplicates both rows are created, as before");
    const twinDeals = [
      { Lead: asha.id, Title: "Twin deal", Type: typeId, Campus: "South", Hostel: "Girls" },   // 1 created
      { Lead: asha.id, Title: "Twin deal", Type: typeId, Campus: "North" },                    // 2 refused: Campus alone, the Girls of row 1 would be left
      { Lead: asha.id, Title: "Twin deal", Type: typeId, Campus: "North", Hostel: "Boys" },    // 3 updates the opportunity of row 1
      { Lead: asha.id, Title: "twin deal", Type: typeId, Campus: "North", Hostel: "Boys" },    // 4 created: a title is matched exactly
    ];
    const twinDealPreview: any = await previewImport(anu, { module: "OPPORTUNITY", rows: twinDeals, mappings: dealMappings, duplicateMode: "UPDATE" });
    const twinDealJob = await run("OPPORTUNITY", twinDeals, dealMappings, "UPDATE");
    equal([[twinDealPreview.wouldCreate, twinDealPreview.wouldUpdate, twinDealPreview.wouldFail, twinDealPreview.sampleErrors.map((item: any) => [item.row, item.message])], [twinDealJob?.stats?.created, twinDealJob?.stats?.updated, twinDealJob?.stats?.failed, failuresOf(twinDealJob)]],
      [[2, 1, 1, [[2, "Hostel is “Girls”, which isn't a choice when Campus is “North”. Give a Hostel that fits in the same change, or empty it."]]], [2, 1, 1, [[2, "Hostel is “Girls”, which isn't a choice when Campus is “North”. Give a Hostel that fits in the same change, or empty it."]]]], "an opportunity file that repeats a new lead and title is previewed as its run handles it");

    // ---- the run looks duplicates up a batch of rows at a time and still sees what its earlier rows wrote
    // 260 rows, 37 different new emails written in three ways: repeats inside a batch of 100 and across batches.
    const waveRows = Array.from({ length: 260 }, (_, n) => ({ Name: `Wave ${n % 37}`, Email: [`wave${n % 37}@smoke.invalid`, `WAVE${n % 37}@Smoke.Invalid`, `  wave${n % 37}@smoke.invalid `][n % 3] }));
    const wavePreview: any = await previewImport(anu, { module: "LEAD", rows: waveRows, mappings, duplicateMode: "SKIP" });
    const waveJob = await run("LEAD", waveRows, mappings, "SKIP");
    equal([[wavePreview.wouldCreate, wavePreview.wouldSkip, wavePreview.wouldFail], [waveJob?.stats?.created, waveJob?.stats?.skipped, waveJob?.stats?.failed], await count(`"Lead" where "tenantId" = $1 and lower(btrim(email)) like 'wave%@smoke.invalid'`, [tenantId])], [[37, 223, 0], [37, 223, 0], 37], "a run of 260 rows with 37 new emails creates 37 leads and skips the repeats, inside a batch and across batches, as the preview said");
    const waveAgain = await run("LEAD", waveRows, mappings, "UPDATE");
    equal([waveAgain?.stats?.created, waveAgain?.stats?.updated, waveAgain?.stats?.failed, await count(`"Lead" where "tenantId" = $1 and lower(btrim(email)) like 'wave%@smoke.invalid'`, [tenantId])], [0, 260, 0, 37], "the same file again with update duplicates updates every row and creates nothing");

    // ---- the batched lookup against the lookup for one row, row by row
    const matcher = admin[matchTenantId];
    const inWorkspace = <T>(user: any, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, work);
    // Both lookups over the same rows: the old one row by row, the new one 500 rows at a time. An answer is an id, null, or the error's message.
    const bothLookups = async (user: any, module: ImportDuplicateModule, payloads: Array<Record<string, unknown>>) => inWorkspace(user, async () => {
      const startedOld = Date.now();
      const old: Array<string | null> = [];
      for (const payload of payloads) old.push(await findDuplicateForImport(user, module, payload).catch((error) => `error: ${String(error?.message).slice(0, 60)}`));
      const oldSeconds = (Date.now() - startedOld) / 1000;
      const startedNew = Date.now();
      const batched: Array<string | null> = [];
      for (let start = 0; start < payloads.length; start += 500) {
        for (const answer of await findDuplicatesForImport(user, module, payloads.slice(start, start + 500))) batched.push(answer.error ? `error: ${String((answer.error as any)?.message).slice(0, 60)}` : answer.id);
      }
      return { old, batched, oldSeconds, newSeconds: (Date.now() - startedNew) / 1000 };
    });
    const firstDifference = (old: unknown[], batched: unknown[]) => { const at = old.findIndex((answer, index) => answer !== batched[index]); return at < 0 && old.length === batched.length ? null : { row: at + 1, old: old[at], batched: batched[at], rows: [old.length, batched.length] }; };
    // Leads of every kind in a workspace of its own: 1,500 emails stored in three spellings; a newer second lead with the
    // same email; an older one that is merged away; two created at the same moment; the oldest deleted; one whose only
    // lead is merged away; an empty and a blank email. The same emails in another workspace must never be the answer.
    const leadObject = objectIds[matchTenantId].lead;
    await q(
      `insert into "Lead" (id, "tenantId", "objectId", name, email, "createdAt", "updatedAt")
       select 'm-' || $1 || '-' || n, $1, $2, 'Match ' || n,
              case n % 3 when 0 then '  M' || n || '@MATCH.SMOKE.INVALID ' when 1 then 'm' || n || '@match.smoke.invalid' else 'M' || n || '@Match.Smoke.Invalid' end,
              timestamptz '2026-01-01' + make_interval(mins => n), now()
         from generate_series(1, 1500) n`, [matchTenantId, leadObject]);
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, "createdAt", "updatedAt") select 'm2-' || $1 || '-' || n, $1, $2, 'Newer ' || n, 'm' || n || '@match.smoke.invalid', timestamptz '2026-06-01' + make_interval(mins => n), now() from generate_series(10, 1500, 10) n`, [matchTenantId, leadObject]);
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, "createdAt", "updatedAt", "mergedIntoId") select 'm3-' || $1 || '-' || n, $1, $2, 'Merged ' || n, 'm' || n || '@match.smoke.invalid', timestamptz '2025-01-01', now(), 'm-' || $1 || '-' || n from generate_series(25, 1500, 25) n`, [matchTenantId, leadObject]);
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, "createdAt", "updatedAt") select 'a-' || $1 || '-' || n, $1, $2, 'Same moment ' || n, 'm' || n || '@match.smoke.invalid', timestamptz '2026-01-01' + make_interval(mins => n), now() from generate_series(40, 1500, 40) n`, [matchTenantId, leadObject]);
    await q(`update "Lead" set "deletedAt" = now() where "tenantId" = $1 and id in (select 'm-' || $1 || '-' || n from generate_series(50, 1500, 50) n)`, [matchTenantId]);
    await q(`update "Lead" set "mergedIntoId" = 'm-' || $1 || '-1' where "tenantId" = $1 and id in (select 'm-' || $1 || '-' || n from generate_series(77, 1500, 77) n)`, [matchTenantId]);
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, "createdAt", "updatedAt") values ('e1-' || $1, $1, $2, 'Empty email', '', timestamptz '2026-02-01', now()), ('e2-' || $1, $1, $2, 'Blank email', '   ', timestamptz '2026-01-15', now()), ('e3-' || $1, $1, $2, 'No email', null, timestamptz '2025-01-01', now())`, [matchTenantId, leadObject]);
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, "createdAt", "updatedAt") select 'x-' || $1 || '-' || n, $1, $2, 'Elsewhere ' || n, 'm' || n || '@match.smoke.invalid', timestamptz '2020-01-01', now() from generate_series(1, 2200, 7) n`, [plainTenantId, objectIds[plainTenantId].lead]);
    await q(`analyze "Lead"`);
    const spellings = [
      (n: number) => `m${n}@match.smoke.invalid`, (n: number) => `M${n}@MATCH.SMOKE.INVALID`, (n: number) => `   m${n}@Match.smoke.invalid  `,
      (n: number) => `m${n}@match.smoke.invalid\t`, (n: number) => `m${n} @match.smoke.invalid`, (n: number) => `m${n}@match.smoke.invalid`,
    ];
    const leadPayloads: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 4200; i++) {
      const n = ((i * 7919) % 2200) + 1; // 1 to 1500 are leads that exist, the rest are new
      if (i % 53 === 0) leadPayloads.push({ name: "No email" });
      else if (i % 59 === 0) leadPayloads.push({ name: "Blank email", email: i % 2 ? " " : "     " });
      else if (i % 61 === 0) leadPayloads.push({ name: "A number", email: 12345 + (i % 3) });
      else leadPayloads.push({ name: `Row ${i}`, email: spellings[i % spellings.length](n) });
    }
    const leadLookups = await bothLookups(matcher, "LEAD", leadPayloads);
    equal(firstDifference(leadLookups.old, leadLookups.batched), null, `the batched lookup gives each of ${leadPayloads.length} mixed lead rows the answer the lookup for one row gives`);
    const kinds = { found: leadLookups.old.filter((answer) => answer && !answer.startsWith("error")).length, none: leadLookups.old.filter((answer) => answer === null).length };
    check(kinds.found > 1000 && kinds.none > 1000 && new Set(leadLookups.old).size > 900 && leadLookups.old.includes(`e2-${matchTenantId}`) && leadLookups.old.some((answer) => answer?.startsWith("a-")) && !leadLookups.old.some((answer) => answer?.startsWith("x-") || answer?.startsWith("m3-")),
      `and the rows are mixed: ${kinds.found} with a duplicate, ${kinds.none} without, the oldest of several, the blank email, never a merged-away lead or another workspace's`);
    console.log(`import-preview-rules-smoke: duplicate lookup of ${leadPayloads.length} lead rows: one query per row ${leadLookups.oldSeconds.toFixed(1)} s, batched ${leadLookups.newSeconds.toFixed(1)} s`);
    check(leadLookups.newSeconds < 60, `the batched lookup of ${leadPayloads.length} rows took ${leadLookups.newSeconds.toFixed(1)} s, under 60 s`);
    equal((await inWorkspace(matcher, () => findDuplicatesForImport(matcher, "LEAD", [null, { name: "x" }, { email: "m1@match.smoke.invalid" }]))).map((answer) => answer.id), [null, null, `m-${matchTenantId}-1`], "a row that couldn't be read and a row without an email have no duplicate, and cost no query of their own");

    // Opportunities: exactly the lead and the title; the oldest of several; not a merged-away one.
    const matchTypeId = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "isActive", "updatedAt") values ($1, $2, $3, 'Admission', true, now())`, [matchTypeId, matchTenantId, objectIds[matchTenantId].opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 0, now())`, [randomUUID(), matchTenantId, matchTypeId]);
    const dealIds: string[] = [];
    for (let n = 1; n <= 40; n++) {
      for (const title of n % 4 === 0 ? [`Deal ${n}`, `Deal ${n}`, `deal ${n}`] : n % 5 === 0 ? [`Deal ${n} `] : [`Deal ${n}`]) {
        dealIds.push(((await createOpportunity(matcher, { title, leadId: `m-${matchTenantId}-${n}`, opportunityTypeId: matchTypeId })) as any).id);
      }
    }
    // Every eighth lead's oldest "Deal n" is merged away; the second of the same title is then the answer.
    await q(`update "Opportunity" o set "mergedIntoId" = (select min(id) from "Opportunity" other where other."tenantId" = o."tenantId" and other.id <> o.id) where o."tenantId" = $1 and o.id in (select distinct on ("leadId") id from "Opportunity" where "tenantId" = $1 and "leadId" in (select 'm-' || $1 || '-' || n from generate_series(8, 40, 8) n) order by "leadId", "createdAt", id)`, [matchTenantId]);
    const dealPayloads: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 600; i++) {
      const n = (i % 55) + 1;
      const leadId = `m-${matchTenantId}-${n}`;
      dealPayloads.push([{ leadId, title: `Deal ${n}` }, { leadId, title: `deal ${n}` }, { leadId, title: `Deal ${n} ` }, { leadId, title: ` Deal ${n}` }, { leadId }, { title: `Deal ${n}` }, { leadId: `x-${plainTenantId}-1`, title: `Deal ${n}` }, { leadId, title: `Deal ${n}`, opportunityTypeId: matchTypeId }][i % 8]);
    }
    const dealLookups = await bothLookups(matcher, "OPPORTUNITY", dealPayloads);
    equal(firstDifference(dealLookups.old, dealLookups.batched), null, `and each of ${dealPayloads.length} opportunity rows`);
    check(dealLookups.old.filter(Boolean).length > 60 && dealLookups.old.filter((answer) => answer === null).length > 150 && dealLookups.old.every((answer) => answer === null || dealIds.includes(answer)), "some with a duplicate and some without");

    // Activities: lead, type and due time; a text that is no date fails its own row only, with the same message.
    const activityTypeId = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Call', now())`, [activityTypeId, matchTenantId, objectIds[matchTenantId].activity]);
    await q(
      `insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "dueAt", "createdBy", "createdAt", "updatedAt")
       select 'act-' || $1 || '-' || n, $1, $2, $3, 'm-' || $1 || '-' || n, timestamptz '2027-01-10 10:00:00+05:30' + make_interval(days => n), $4, timestamptz '2026-03-01' + make_interval(mins => n), now() from generate_series(1, 60) n`,
      [matchTenantId, objectIds[matchTenantId].activity, activityTypeId, matcher.id]);
    const due = (n: number) => new Date(Date.parse("2027-01-10T04:30:00.000Z") + n * 86400000);
    const activityPayloads: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 320; i++) {
      const n = (i % 80) + 1;
      const leadId = `m-${matchTenantId}-${n}`;
      const at = due(n);
      activityPayloads.push([
        { leadId, typeId: activityTypeId, dueAt: at.toISOString() },
        { leadId, typeId: activityTypeId, dueAt: at.toISOString().replace("T04:30:00.000Z", " 10:00:00+05:30") },
        { leadId, typeId: activityTypeId, dueAt: at.toISOString().slice(0, 10) },
        { leadId, typeId: activityTypeId, dueAt: i % 40 === 3 ? "not a date" : at.toISOString().replace("T04:30:00.000Z", " 10:00") },
        { leadId, typeId: activityTypeId },
        { leadId, typeId: randomUUID(), dueAt: at.toISOString() },
        { leadId: `m-${matchTenantId}-${n + 100}`, typeId: activityTypeId, dueAt: at.toISOString() },
        { typeId: activityTypeId, dueAt: at.toISOString() },
      ][i % 8]);
    }
    const activityLookups = await bothLookups(matcher, "ACTIVITY", activityPayloads);
    equal(firstDifference(activityLookups.old, activityLookups.batched), null, `and each of ${activityPayloads.length} activity rows, the ones whose due time is no date included`);
    check(activityLookups.old.filter((answer) => answer?.startsWith("act-")).length >= 40 && activityLookups.old.filter((answer) => answer?.startsWith("error")).length === 8 && activityLookups.old.filter((answer) => answer === null).length > 100, "some with a duplicate, some without, and eight that fail by themselves");

    // ---- a large file: how long the preview takes. Half the rows match leads that are there (Manipal, BCA), half are new.
    // `plain`: the same file without its custom columns, which is what the preview looked at before it checked
    // field rules; printed beside the full one so the two can be compared under the same conditions.
    const timed = async (size: number, limitSeconds: number, plain = false) => {
      const existing = Math.floor(size / 2);
      const tag = `${plain ? "p" : "t"}${size}`;
      await q(
        `insert into "Lead" (id, "tenantId", "objectId", name, email, "updatedAt")
         select $4 || '-' || $1 || '-' || n, $1, $2, 'Existing ' || n, $4 || n || '@big.smoke.invalid', now() from generate_series(1, $3::int) n`,
        [tenantId, objectIds[tenantId].lead, existing, tag]);
      for (const [fieldId, value] of [[university, "Manipal"], [course, "BCA"]]) {
        await q(
          `insert into "CustomFieldValue" (id, "tenantId", "objectType", "fieldDefinitionId", "recordId", "valueString", "updatedAt")
           select gen_random_uuid()::text, $1, 'LEAD', $2, $5 || '-' || $1 || '-' || n, $3, now() from generate_series(1, $4::int) n`,
          [tenantId, fieldId, value, existing, tag]);
      }
      // Fresh statistics, as a workspace of this size has: the duplicate lookup's plan must not depend on stale ones.
      await q(`analyze "Lead"`); await q(`analyze "CustomFieldValue"`);
      const big: Record<string, unknown>[] = [];
      let refusedExpected = 0;
      for (let n = 1; n <= existing; n++) {
        // Every tenth existing lead gets a University alone that its Course doesn't belong to; every seventh a bad roll number.
        if (plain) { big.push({ Name: `Existing ${n}`, Email: `${tag}${n}@big.smoke.invalid` }); continue; }
        if (n % 10 === 0 || n % 7 === 0) refusedExpected += 1;
        big.push({ Name: `Existing ${n}`, Email: `${tag}${n}@big.smoke.invalid`, ...(n % 10 === 0 ? { University: "Jain" } : { University: "Manipal", Course: "MBA" }), Roll: n % 7 === 0 ? "12-34" : "123456" });
      }
      for (let n = 1; n <= size - existing; n++) {
        // Every ninth new lead has a Course that doesn't belong to its University.
        if (plain) { big.push({ Name: `New ${n}`, Email: `${tag}new${n}@big.smoke.invalid` }); continue; }
        if (n % 9 === 0) refusedExpected += 1;
        big.push({ Name: `New ${n}`, Email: `${tag}new${n}@big.smoke.invalid`, University: "Amity", Course: n % 9 === 0 ? "BCA" : "MBA", Roll: "4321" });
      }
      // The duplicate lookup by itself, the old way and the new, over this file's rows (only for the plain file of a
      // large run, and always for the small one: with isolation on the old way takes minutes for 20,000 rows).
      if (plain || size <= 2000) {
        const lookups = await bothLookups(anu, "LEAD", big.map((row) => ({ name: row.Name, email: row.Email })));
        equal(firstDifference(lookups.old, lookups.batched), null, `the batched lookup agrees with the lookup for one row on each of the ${big.length} rows of the large file`);
        console.log(`import-preview-rules-smoke: duplicate lookup of ${big.length} rows against ${await count(`"Lead" where "tenantId" = $1`, [tenantId])} leads: one query per row ${lookups.oldSeconds.toFixed(1)} s, batched ${lookups.newSeconds.toFixed(1)} s`);
      }
      const started = Date.now();
      const result: any = await previewImport(anu, { module: "LEAD", rows: big, mappings, duplicateMode: "UPDATE" });
      const seconds = (Date.now() - started) / 1000;
      console.log(`import-preview-rules-smoke: preview of ${big.length} rows${plain ? " without custom columns" : ""} took ${seconds.toFixed(1)} s (${JSON.stringify({ wouldCreate: result.wouldCreate, wouldUpdate: result.wouldUpdate, wouldFail: result.wouldFail })})`);
      equal([result.total, result.wouldFail, result.wouldCreate + result.wouldUpdate, result.failReasons.reduce((total: number, group: any) => total + group.count, 0)], [size, refusedExpected, size - refusedExpected, refusedExpected], `every one of ${size} rows is checked, none sampled`);
      check(seconds < limitSeconds, `the preview of ${size} rows took ${seconds.toFixed(1)} s, under ${limitSeconds} s`);
    };
    await timed(2000, 30);
    const large = Number(process.env.IMPORT_PREVIEW_TIMING_ROWS ?? 0) || 0;
    if (large > 2000) {
      await timed(large, 300, true);
      await timed(large, 300);
    }

    console.log(`import-preview-rules-smoke: ${checks} checks passed`);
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
