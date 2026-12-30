/** Local only. The workspace's own fields of applications: values, rights, what a stage asks for, lists, files, several at once, a portal's answers. */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { enterTenantContext } from "../src/lib/db/tenant-context";
import {
    applicationOptions, changeApplications, createApplication, getApplication, getApplicationEligibility, getApplicationWorkflow, listApplications, saveApplicationAnswers, saveApplicationFields, transitionApplication,
} from "../src/lib/repositories/applications-postgres";
import { createCustomFieldForTenant } from "../src/lib/server/admin-modules";
import { applyApplicationImport, checkApplicationImport, undoApplicationImport } from "../src/lib/server/application-import";

const db = createRequire(import.meta.url)("./db-utils.js");
let checks = 0;
const ok = (value: unknown, what: string) => { assert.ok(value, what); checks += 1; };
const same = (value: unknown, expected: unknown, what: string) => { assert.deepEqual(value, expected, what); checks += 1; };
const refused = async (work: () => Promise<unknown>, status: number, words: RegExp, what: string) => { await assert.rejects(work, (error: any) => error.status === status && words.test(error.message), what); checks += 1; };

async function main() {
    for (const url of [db.directDatabaseUrl(), db.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    const pool = getPool(), q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
    const user = (await q(`select id, "tenantId", "roleId", email from "User" where email = 'admintest@test.com'`))[0];
    assert.ok(user);
    // As a request does: with isolation on, the CRM reads and writes as this workspace.
    enterTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId });
    const tenant = user.tenantId as string, admin = { ...user, isTenantAdmin: true };
    const template = (await q(`select "objectId" from "Lead" where "tenantId" = $1 limit 1`, [tenant]))[0];
    const tag = randomUUID().slice(0, 8), [catalog, university, mba, bba, start, interview, bbaStart, bbaInterview, lead, second] = Array.from({ length: 10 }, () => randomUUID());
    const key = (name: string) => `${name}_${tag}`, fields: Record<string, string> = {}, made: string[] = [];
    const staff = (template: Record<string, unknown> | null, grants: unknown = "full") => ({ ...user, isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", modules: { applications: grants } } }, permissionTemplates: template ? [{ permissions: template }] : [] });
    try {
        await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, $3)`, [catalog, tenant, `Fields ${tag}`]);
        await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, $4)`, [university, tenant, catalog, `North ${tag}`]);
        for (const [id, name] of [[mba, "MBA"], [bba, "BBA"]]) await q(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $2, $3, $4)`, [id, tenant, university, `${name} ${tag}`]);
        for (const [id, program, name, order] of [[start, mba, "Applied", 0], [interview, mba, "Interview", 1], [bbaStart, bba, "Applied", 0], [bbaInterview, bba, "Interview", 1]] as const) await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "order") values ($1, $2, $3, $4, $5)`, [id, tenant, program, name, order]);
        for (const [id, mail] of [[lead, "fields"], [second, "file"]]) await q(`insert into "Lead" (id, "tenantId", "objectId", name, source, "ownerId", "createdBy", "updatedAt", tags, email) values ($1, $2, $3, $4, 'Website', $5, $5, now(), '{}', $6)`, [id, tenant, template.objectId, `Fields ${tag}`, user.id, `${mail}-${tag}@example.com`]);
        for (const [name, label, type, more] of [["hostel", "Hostel", "BOOLEAN", {}], ["score", "Test score", "NUMBER", {}], ["mode", "Study mode", "DROPDOWN", { options: ["Online", "Campus"] }], ["sponsor", "Sponsor", "TEXT", { entityType: "PROGRAM", entityTypeId: mba }]] as const) {
            fields[name] = (await createCustomFieldForTenant(admin as never, { objectType: "APPLICATION", key: key(name), label: `${label} ${tag}`, type, ...more } as never) as any).id;
        }
        await q(`update "ApplicationStage" set "requiredFieldIds" = $2::jsonb where id = $1`, [interview, JSON.stringify([fields.score, fields.sponsor])]);
        await q(`update "ApplicationStage" set "requiredFieldIds" = $2::jsonb where id = $1`, [bbaInterview, JSON.stringify([fields.score])]);

        // Which fields an application has.
        const mine = (rows: Array<{ key: string }>) => rows.map((row) => row.key).filter((name) => name.endsWith(tag)).sort();
        same(mine((await applicationOptions(admin, "", mba, null) as any).fields), ["hostel", "mode", "score", "sponsor"].map(key), "every field for its own program");
        same(mine((await applicationOptions(admin, "", bba, null) as any).fields), ["hostel", "mode", "score"].map(key), "without another program's field");

        const create = async (programId: string, stageId: string, customFields?: Record<string, unknown>, as: any = admin) => { const { record } = await createApplication(as, { leadId: lead, programId, stageId, requestKey: randomUUID(), ...(customFields ? { customFields } : {}) }); made.push(record.id); return record.id as string; };
        const values = async (id: string, as: any = admin) => (await getApplication(as, id) as any).customFields;
        const one = await create(mba, start, { [key("mode")]: "Online", [key("hostel")]: false });
        same(await values(one), { [key("mode")]: "Online", [key("hostel")]: false }, "values given when it is created");
        const other = await create(bba, bbaStart, { [key("sponsor")]: "Nobody" });
        same(await values(other), {}, "a field of another program isn't kept");
        await saveApplicationFields(admin, one, { customFields: { [key("score")]: 61, [key("mode")]: null } });
        same(await values(one), { [key("hostel")]: false, [key("score")]: 61 }, "changed, and one emptied");
        const history = await q(`select before, after from "AuditLog" where "tenantId" = $1 and "entityType" = 'APPLICATION' and "entityId" = $2 and action = 'UPDATE' order by "createdAt" desc limit 1`, [tenant, one]);
        same(history[0].after.customFields, { [key("score")]: 61, [key("mode")]: null }, "the history holds what changed, and only that");

        // Rights: hidden and read-only fields, the template's own actions, and another workspace.
        const limited = staff({ actions: { application: { view: true, create: true, edit: true, export: true } }, fieldPermissions: { application: { [key("score")]: "hidden", [key("hostel")]: "readonly" } } });
        same(await values(one, limited), { [key("hostel")]: false }, "a hidden field isn't there");
        ok(!mine((await getApplicationWorkflow(limited, one) as any).fields).includes(key("score")), "nor is its name");
        await saveApplicationFields(limited, one, { customFields: { [key("score")]: 5, [key("hostel")]: true, [key("sponsor")]: "Own" } });
        same(await values(one), { [key("hostel")]: false, [key("score")]: 61, [key("sponsor")]: "Own" }, "only what the person may change is changed");
        await refused(() => saveApplicationFields(staff({ actions: { application: { view: true, create: false, edit: false } } }), one, { customFields: { [key("sponsor")]: "No" } }), 403, /./, "a template without Edit");
        await refused(() => saveApplicationFields(staff(null, { read: true }), one, { customFields: { [key("sponsor")]: "No" } }), 403, /./, "a role without the right");
        same(await getApplication({ ...admin, tenantId: randomUUID() }, one), null, "another workspace sees nothing");
        await refused(() => saveApplicationFields({ ...admin, tenantId: randomUUID() }, one, { customFields: { [key("sponsor")]: "No" } }), 404, /./, "and changes nothing");

        // What a stage asks for.
        const two = await create(mba, start), move = (id: string, more: Record<string, unknown> = {}, as: any = admin) => transitionApplication(as, id, { expectedStageId: start, stageId: interview, reason: "Ready for it", ...more });
        same(((await getApplicationWorkflow(admin, two) as any).stages.find((stage: any) => stage.id === interview).asksFor as any[]).map((field) => field.key).sort(), [key("score"), key("sponsor")], "the stage names what is empty");
        await refused(() => move(two), 409, new RegExp(`Test score ${tag}`), "refused while a field is empty");
        await refused(() => move(two, { customFields: { [key("score")]: 70 } }), 409, new RegExp(`Sponsor ${tag}`), "and while another one is");
        same(await values(two), {}, "a refused move saves nothing");
        await move(two, { customFields: { [key("score")]: 70, [key("sponsor")]: "Employer" } });
        same((await getApplication(admin, two) as any).stageId, interview, "filled in with the move");
        same(await values(two), { [key("score")]: 70, [key("sponsor")]: "Employer" }, "and kept");

        // Several at once: only empty ones are filled.
        const three = await create(mba, start, { [key("score")]: 88 }), four = await create(bba, bbaStart), five = await create(mba, start);
        const bulk = await changeApplications(admin, { ids: [three, four], stageName: "Interview", reason: "All together", customFields: { [key("score")]: 50, [key("sponsor")]: "Same" } });
        same([bulk.changed, bulk.refused.length], [2, 0], "both moved");
        same([(await values(three))[key("score")], (await values(three))[key("sponsor")], (await values(four))[key("score")]], [88, "Same", 50], "a value that was there stays");
        same((await changeApplications(admin, { ids: [five], stageName: "Interview", reason: "Without values" })).refused.length, 1, "one without the values is refused and named");

        // The list: found by a field; a hidden one finds nothing.
        const find = async (field: string, operator: string, value: unknown, as: any = admin) => (await listApplications(as, tag, 1, { limit: 100, fields: [{ logic: "AND", conditions: [{ field: `customFields.${key(field)}`, operator, value }] }] })).data.map((row: any) => row.id).sort();
        same(await find("score", "greater_than", 80), [three], "more than");
        same(await find("sponsor", "equals", "Same"), [three], "equals");
        same(await find("score", "greater_than", 80, limited), [], "a hidden field finds nothing");
        await assert.rejects(() => listApplications(admin, "", 1, { strictFields: true, fields: [{ logic: "AND", conditions: [{ field: "customFields.none", operator: "equals", value: "x" }] }] }), /FILTER_UNSUPPORTED/); checks += 1;

        // A file.
        const cells = (more: Record<string, unknown>) => ({ email: `file-${tag}@example.com`, program: `MBA ${tag}`, university: `North ${tag}`, ...more });
        const wrong = await checkApplicationImport(admin, [cells({ fields: { [key("score")]: "many" } })]);
        ok(wrong.rows[0].problem?.includes("Test score"), `a cell that isn't a number is named: ${wrong.rows[0].problem}`);
        const applied = await applyApplicationImport(admin, [cells({ fields: { [key("score")]: "42", [key("hostel")]: "yes", [key("mode")]: "campus" } })], "fields.csv");
        const imported = (await q(`select "recordId" from "CustomFieldValue" where "tenantId" = $1 and "fieldDefinitionId" = $2 and "valueNumber" = 42`, [tenant, fields.score]))[0].recordId;
        same(await values(imported), { [key("score")]: 42, [key("hostel")]: true, [key("mode")]: "Campus" }, "read and written in their own spelling");
        await undoApplicationImport(admin, applied.importId);
        same((await q(`select 1 from "CustomFieldValue" where "tenantId" = $1 and "recordId" = $2`, [tenant, imported])).length, 0, "undone with their values");

        // A portal's answers: no field rights, wrong ones left out, eligibility filled.
        await saveApplicationAnswers(admin, five, { custom: { [key("mode")]: "Online", [key("score")]: "not a number", [key("unknown")]: 1 }, facts: { educationLevel: "BACHELORS", percentage: 64 } });
        same(await values(five), { [key("mode")]: "Online" }, "an answer a field can't hold is left out");
        const { facts, version } = await getApplicationEligibility(admin, five) as any;
        same([facts.educationLevel, facts.percentage, facts.examInformationProvided, version], ["BACHELORS", 64, false, 1], "the facts, one version on");
        await saveApplicationAnswers(admin, five, { custom: { [key("mode")]: "Online" }, facts: { percentage: 64 } });
        same((await getApplicationEligibility(admin, five) as any).version, 1, "the same answers change nothing");
        console.log(`Application fields smoke passed (${checks} checks).`);
    } finally {
        const ids = (await q(`select id from "Application" where "tenantId" = $1 and "programId" = any($2::text[])`, [tenant, [mba, bba]])).map((row) => row.id);
        await q(`delete from "AuditLog" where "tenantId" = $1 and "entityId" = any($2::text[])`, [tenant, [...ids, ...Object.values(fields)]]);
        await q(`delete from "CustomFieldValue" where "tenantId" = $1 and "fieldDefinitionId" = any($2::text[])`, [tenant, Object.values(fields)]);
        await q(`delete from "ApplicationStageHistory" where "tenantId" = $1 and "applicationId" = any($2::text[])`, [tenant, ids]);
        await q(`delete from "Application" where "tenantId" = $1 and id = any($2::text[])`, [tenant, ids]);
        await q(`delete from "FieldDefinition" where "tenantId" = $1 and id = any($2::text[])`, [tenant, Object.values(fields)]);
        await q(`delete from "Lead" where id = any($1::text[])`, [[lead, second]]);
        await q(`delete from "ApplicationStage" where "programId" = any($1::text[])`, [[mba, bba]]);
        await q(`delete from "Program" where id = any($1::text[])`, [[mba, bba]]);
        await q(`delete from "University" where id = $1`, [university]);
        await q(`delete from "ProductCatalog" where id = $1`, [catalog]);
        await pool.end();
    }
}
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
