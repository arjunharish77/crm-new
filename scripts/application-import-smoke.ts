/** Local only. Applications from a CSV file: what each row is told, what is saved, the numbers after it, and undoing it. */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { applyApplicationImport, checkApplicationImport, recentApplicationImports, undoApplicationImport } from "../src/lib/server/application-import";
import { createApplication, saveNumberingRule } from "../src/lib/repositories/applications-postgres";
import { getPool } from "../src/lib/db/pool";

const db = createRequire(import.meta.url)("./db-utils.js");
let checks = 0;
const ok = (value: unknown, what: string) => { assert.ok(value, what); checks += 1; };
const same = (value: unknown, expected: unknown, what: string) => { assert.deepEqual(value, expected, what); checks += 1; };

async function main() {
    for (const url of [db.directDatabaseUrl(), db.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    const pool = getPool();
    const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
    const user = (await q(`select id, "tenantId", "roleId", email from "User" where email = 'admintest@test.com'`))[0];
    assert.ok(user);
    const tenant = user.tenantId as string;
    const admin = { ...user, isTenantAdmin: true };
    const template = (await q(`select "objectId" from "Lead" where "tenantId" = $1 limit 1`, [tenant]))[0];
    assert.ok(template, "A local lead is required");
    const [catalog, north, south, mba, bba, southMba, off] = Array.from({ length: 7 }, () => randomUUID());
    const [start, documents, enrolled, southStart, bbaClosed, course, july, january] = Array.from({ length: 8 }, () => randomUUID());
    const tag = randomUUID().slice(0, 8);
    const leads = Object.fromEntries(["one", "two", "three", "four", "five", "twinA", "twinB"].map((name) => [name, randomUUID()]));
    const digits = Number.parseInt(tag, 16) % 1_000_000;
    const phone = (n: number) => `98${String(digits).padStart(6, "0")}${String(n).padStart(2, "0")}`;
    const mail = (name: string) => `import-${name}-${tag}@example.com`;
    const row = (cells: Record<string, string>) => ({ program: `MBA ${tag}`, university: `North ${tag}`, ...cells });
    const problemOf = async (cells: Record<string, string>) => (await checkApplicationImport(admin, [row(cells)])).rows[0].problem;
    const made: string[] = [];
    let counter: string | null = null;
    try {
        counter = (await q(`select value::text from "ApplicationNumberCounter" where "tenantId" = $1`, [tenant]))[0]?.value ?? null;
        // Put back at the end. A database used often has counted past the numbers below.
        if (counter !== null) await q(`update "ApplicationNumberCounter" set value = 0 where "tenantId" = $1`, [tenant]);
        await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, $3)`, [catalog, tenant, `Import ${tag}`]);
        for (const [id, name] of [[north, "North"], [south, "South"]]) await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, $4)`, [id, tenant, catalog, `${name} ${tag}`]);
        for (const [id, university, name, active] of [[mba, north, "MBA", true], [bba, north, "BBA", true], [southMba, south, "MBA", true], [off, north, "Closed program", false]] as const) await q(`insert into "Program" (id, "tenantId", "universityId", name, "isActive") values ($1, $2, $3, $4, $5)`, [id, tenant, university, `${name} ${tag}`, active]);
        for (const [id, program, name, order, needs, won] of [[documents, mba, "Documents checked", 0, true, false], [start, mba, "Applied", 1, false, false], [enrolled, mba, "Enrolled", 2, false, true], [southStart, southMba, "Applied", 0, false, false], [bbaClosed, bba, "Enrolled", 0, false, true]] as const) {
            await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "order", "requiresVerifiedDocuments", "isWon", "isClosed") values ($1, $2, $3, $4, $5, $6, $7, $7)`, [id, tenant, program, name, order, needs, won]);
        }
        await q(`insert into "Course" (id, "tenantId", "programId", name) values ($1, $2, $3, 'Finance')`, [course, tenant, mba]);
        for (const [id, name] of [[july, "July 2027"], [january, "January 2027"]]) await q(`insert into "Intake" (id, "tenantId", "programId", name) values ($1, $2, $3, $4)`, [id, tenant, mba, name]);
        await saveNumberingRule(admin, { universityId: north, prefix: `IMP${tag}-`, padding: 4 });
        for (const [index, [name, id]] of Object.entries(leads).entries()) {
            const number = name === "twinB" ? 6 : index + 1;
            await q(`insert into "Lead" (id, "tenantId", "objectId", name, source, "ownerId", "createdBy", "updatedAt", tags, email, phone, "phoneCountryCode", "phoneNational") values ($1, $2, $3, $4, 'Website', $5, $5, now(), '{}', $6, $7, '91', $8)`,
                [id, tenant, template.objectId, `Import ${name}`, user.id, mail(name), `+91${phone(number)}`, phone(number)]);
        }

        // What each row is told. Nothing is saved by a check.
        same(await problemOf({ phone: phone(1) }), null, "a lead found by phone, however it is written");
        same(await problemOf({ phone: `'+91 ${phone(1).slice(0, 5)} ${phone(1).slice(5)}` }), null, "a phone with spaces and a spreadsheet's mark");
        same(await problemOf({ email: ` ${mail("one").toUpperCase()} ` }), null, "a lead found by email, whatever its capitals");
        ok((await problemOf({}))?.includes("no phone or email"), "neither phone nor email");
        ok((await problemOf({ phone: "12" }))?.includes("isn't a phone number"), "half a number");
        ok((await problemOf({ email: `nobody-${tag}@example.com` }))?.includes("No lead has"), "an unknown lead");
        ok((await problemOf({ phone: phone(1), email: mail("two") }))?.includes("different leads"), "two leads in one row");
        ok((await problemOf({ phone: phone(6) }))?.includes("2 leads have this phone"), "a number two leads share");
        same(await problemOf({ phone: phone(6), email: mail("twinB") }), null, "the email tells them apart");
        ok((await problemOf({ phone: phone(1), program: "" }))?.includes("no program"), "no program");
        ok((await problemOf({ phone: phone(1), university: "" }))?.includes("Several universities"), "a program two universities have");
        ok((await problemOf({ phone: phone(1), program: `Closed program ${tag}` }))?.includes("switched off"), "a program that is off");
        ok((await problemOf({ phone: phone(1), program: `BBA ${tag}` }))?.includes("no open stage"), "a program without a first stage");
        ok((await problemOf({ phone: phone(1), stage: "Nowhere" }))?.includes("no stage"), "an unknown stage");
        ok((await problemOf({ phone: phone(1), course: "Law" }))?.includes("no course"), "an unknown course");
        ok((await problemOf({ phone: phone(1), intake: "July 1999" }))?.includes("no intake"), "an unknown intake");
        ok((await problemOf({ phone: phone(1), owner: `nobody-${tag}@example.com` }))?.includes("owner's email"), "an unknown owner");
        ok((await problemOf({ phone: phone(1), created: "June" }))?.includes("Write the date"), "a date nobody can read");
        ok((await problemOf({ phone: phone(1), created: "2199-01-01" }))?.includes("future"), "a day to come");
        ok((await problemOf({ phone: phone(1), number: "=1+1" }))?.includes("application number"), "a formula as a number");
        const start1 = (await checkApplicationImport(admin, [row({ phone: phone(1) })])).rows[0];
        same([start1.stage, start1.applicant, start1.number], ["Applied", "Import one", null], "the first open stage that asks for nothing");
        const twice = await checkApplicationImport(admin, [row({ phone: phone(1), number: "SAME" }), row({ email: mail("one") }), row({ phone: phone(2), number: "same" })]);
        same([twice.ready, twice.rows[1].problem, twice.rows[2].problem], [1, "Row 2 is already this lead's application for this program", "Row 2 already has this number"], "rows that say the same");
        const lined = await checkApplicationImport(admin, [row({ phone: phone(1) }), row({ email: mail("one") })], [4, 9]);
        same(lined.rows.map((item) => [item.row, item.problem]), [[4, null], [9, "Row 4 is already this lead's application for this program"]], "the rows of the file, where empty ones count");
        const intakes = await checkApplicationImport(admin, [row({ phone: phone(1), intake: "july 2027" }), row({ phone: phone(1), intake: "January 2027" }), row({ phone: phone(1) })]);
        same(intakes.rows.map((item) => Boolean(item.problem)), [false, false, true], "another intake is another application; no intake can't be told apart");
        same((await q(`select count(*)::int as n from "Application" where "programId" = any($1::text[])`, [[mba, bba, southMba]]))[0].n, 0, "a check saves nothing");

        // Only admins, and only in their own workspace.
        const full = { ...user, isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", modules: { applications: "full" } } } };
        for (const act of [() => checkApplicationImport(full, [row({ phone: phone(1) })]), () => applyApplicationImport(full, [row({ phone: phone(1) })], "x.csv"), () => recentApplicationImports(full), () => undoApplicationImport(full, randomUUID())]) {
            await assert.rejects(act, (error: any) => error.status === 403); checks += 1;
        }

        // Saved: own numbers and dates are kept, the others follow on.
        const file = [
            row({ phone: phone(1), number: `IMP${tag}-0500`, stage: "Enrolled", created: "2026-06-30", course: "finance" }),
            row({ email: mail("two"), intake: "July 2027" }),
            row({ phone: phone(3), stage: "Documents checked" }),
            row({ phone: phone(4), program: "Nothing" }),
        ];
        const saved = await applyApplicationImport(admin, file, "old applications.csv");
        same([saved.ready, saved.problems], [3, 1], "the row with a problem is left out");
        const rows = await q(`select a.*, h.notes, h."changedAt" from "Application" a join "ApplicationStageHistory" h on h."applicationId" = a.id where a."requestKey" like $1 order by a."requestKey"`, [`import:${saved.importId}:%`]);
        made.push(...rows.map((item) => item.id));
        same(rows.map((item) => item.applicationNumber), [`IMP${tag}-0500`, `IMP${tag}-0501`, `IMP${tag}-0502`], "new numbers go on after the highest imported one");
        same(saved.rows.map((item) => item.number), [`IMP${tag}-0500`, `IMP${tag}-0501`, `IMP${tag}-0502`, null], "and the answer says them");
        same([rows[0].stageId, rows[0].courseId, rows[1].intakeId, rows[2].stageId], [enrolled, course, july, documents], "stage, course and intake");
        ok(rows.every((item) => item.ownerId === user.id && item.createdBy === user.id && item.notes === "Imported from a file"), "owner, maker and history");
        ok(new Date(rows[0].createdAt) < new Date("2026-07-01T00:00:00Z") && Date.now() - new Date(rows[1].createdAt).getTime() < 600_000, "the old date is kept; without one it is today");
        const history = await q(`select "recordId", at from "RecordHistory" where "recordType" = 'APPLICATION' and "recordId" = any($1::text[])`, [made]);
        same(history.length, 3, "one line of history each");
        ok(new Date(history.find((item) => item.recordId === rows[0].id).at) < new Date("2026-07-01T00:00:00Z"), "an old enrolment isn't this month's result of a target");
        same((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityType" = 'APPLICATION' and "entityId" = any($2::text[])`, [tenant, made]))[0].n, 3, "each is in the audit log");
        ok((await problemOf({ phone: phone(1) }))?.includes(`IMP${tag}-0500`), "a second import finds what is there");
        await assert.rejects(() => applyApplicationImport(admin, file, "again.csv"), (error: any) => error.status === 400); checks += 1;
        const next = await createApplication(admin, { leadId: leads.four, programId: mba, stageId: start, requestKey: randomUUID() });
        made.push(next.record.id);
        same(next.record.applicationNumber, `IMP${tag}-0503`, "an application made by hand goes on after them");

        // Two imports at the same moment: one saves, the other finds it done.
        const both = await Promise.allSettled([1, 2].map(() => applyApplicationImport(admin, [row({ phone: phone(5) })], "both.csv")));
        same(both.map((item) => item.status).sort(), ["fulfilled", "rejected"], "the same file twice at once");

        // Somebody makes an application with one of the file's numbers while the file is being saved.
        const other = await pool.connect();
        try {
            await other.query("begin");
            const meanwhile = randomUUID();
            await other.query(`insert into "Application" (id, "tenantId", "applicationNumber", "leadId", "programId", "stageId", "ownerId", "createdBy", "requestKey", "requestHash") values ($1, $2, $3, $4, $5, $6, $7, $7, $1, 'x')`, [meanwhile, tenant, `RACE-${tag}`, leads.twinA, mba, start, user.id]);
            const saving = assert.rejects(() => applyApplicationImport(admin, [row({ email: mail("twinB"), number: `RACE-${tag}` })], "race.csv"), (error: any) => error.status === 409 && /just now/.test(error.message));
            await new Promise((resolve) => setTimeout(resolve, 700));
            await other.query("commit");
            await saving; checks += 1;
            await q(`delete from "Application" where id = $1`, [meanwhile]);
        } finally { other.release(); }

        // Undo: what somebody worked on stays, and what the import didn't make isn't touched.
        await q(`update "Application" set "ownerId" = null, "updatedAt" = clock_timestamp() where id = $1`, [rows[1].id]);
        const listed = (await recentApplicationImports(admin)).find((item) => item.id === saved.importId);
        same([listed?.created, listed?.canUndo, listed?.fileName], [3, 2, "old applications.csv"], "the list says how many can be taken back");
        same(await undoApplicationImport(admin, saved.importId), { removed: 2, kept: 1 }, "undone");
        same((await q(`select id from "Application" where id = any($1::text[]) order by id`, [made])).map((item) => item.id), [rows[1].id, next.record.id].sort(), "the worked-on one and the one made by hand stay");
        same((await q(`select count(*)::int as n from "Lead" where id = any($1::text[]) and "deletedAt" is null`, [Object.values(leads)]))[0].n, 7, "the leads stay");
        same(await undoApplicationImport(admin, saved.importId), { removed: 0, kept: 1 }, "a second time does nothing");
        await assert.rejects(() => undoApplicationImport({ ...admin, tenantId: randomUUID() }, saved.importId)); checks += 1;
        await assert.rejects(() => undoApplicationImport(admin, randomUUID()), (error: any) => error.status === 404); checks += 1;

        // A full file is quick enough for one request.
        const started = Date.now();
        const many = await checkApplicationImport(admin, Array.from({ length: 2000 }, (_, index) => row({ email: index % 2 ? mail("three") : `x${index}-${tag}@example.com` })));
        same([many.rows.length, many.ready], [2000, 1], "2,000 rows");
        ok(Date.now() - started < 10_000, "2,000 rows are checked within seconds");
        await assert.rejects(() => checkApplicationImport(admin, Array.from({ length: 2001 }, () => row({}))), (error: any) => error.status === 400); checks += 1;
        console.log(JSON.stringify({ smoke: "application-import", checks, status: "passed" }));
    } finally {
        const programs = [mba, bba, southMba, off];
        await q(`delete from "AuditLog" where "tenantId" = $1 and ("entityId" in (select id from "Application" where "programId" = any($2::text[])) or "entityId" = any($3::text[]) or "entityType" = 'APPLICATION_IMPORT' or "entityId" in (select id from "ApplicationNumberRule" where "universityId" = $4))`, [tenant, programs, made, north]);
        await q(`delete from "Application" where "programId" = any($1::text[])`, [programs]);
        await q(`delete from "ApplicationNumberRule" where "universityId" = $1`, [north]);
        await q(`delete from "ProductCatalog" where id = $1`, [catalog]);
        await q(`delete from "Lead" where id = any($1::text[])`, [Object.values(leads)]);
        if (counter !== null) await q(`update "ApplicationNumberCounter" set value = $2::bigint where "tenantId" = $1`, [tenant, counter]);
        else await q(`delete from "ApplicationNumberCounter" where "tenantId" = $1`, [tenant]);
        await pool.end();
    }
}
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
