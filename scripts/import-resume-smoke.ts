/**
 * Local-only real-database check of an import that stops part-way and starts again (INT-21):
 *   - an import runs in a program of its own, which is killed while it writes its 31st row; the next run goes on
 *     where the first one stopped: no lead, opportunity or activity twice, and the counts are those of one run;
 *   - the row report names the outcome of every row, also of those between the last saved point and the stop, with its
 *     reason; undoing the import takes back everything it created;
 *   - a run that was only slow, and goes on after another has taken its import over, writes nothing more;
 *   - an import that stopped three times and is given up lists what it had created;
 *   - what is kept to know all this is gone when the import is over.
 * The row it stops at needs a record this check has locked. Temporary tenant, removed afterwards.
 * Run: tsx scripts/import-resume-smoke.ts
 */
import { spawn } from "node:child_process";
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import * as admins from "../src/lib/server/admin-modules";
import { processImportJob } from "../src/lib/server/crm";
import { buildImportReportCsv } from "../src/lib/server/import-report";
import * as undo from "../src/lib/server/import-undo";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  // The program that is killed: one run of one import.
  const only = process.argv.indexOf("--run");
  if (only > 0) { const job = await processImportJob(process.argv[only + 1]); process.stdout.write(job ? "finished\n" : "stopped\n"); return; }

  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 4 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const tenantId = randomUUID();
  const children: Array<ReturnType<typeof spawn>> = [];
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Import resume check', now())`, [tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { opportunityEnabled: true }]);
    const objects: Record<string, string> = {};
    for (const name of ["lead", "opportunity", "activity"]) {
      objects[name] = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[name], tenantId, name]);
    }
    const roleId = randomUUID(), userId = randomUUID(), typeId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Check admin', $3, now())`, [roleId, tenantId, { recordAccess: "ALL" }]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Check person', 'x', $4, now())`, [userId, tenantId, `resume.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Call', now())`, [typeId, tenantId, objects.activity]);
    const anu: any = { id: userId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
    const as = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId, userId, roleId: null }, run);
    const mba: any = await as(() => admins.createOpportunityTypeConfigForTenant(anu, { name: "MBA", stages: [{ name: "Open", order: 1 }, { name: "Won", order: 2, isClosed: true, isWon: true }] } as any));
    const stageId = (await q(`select id from "StageDefinition" where "opportunityTypeId" = $1 order by "order" limit 1`, [mba.id])).rows[0].id;
    const addLead = async (name: string) => { const id = randomUUID(); await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, "updatedAt") values ($1, $2, $3, $4, $5, now())`, [id, tenantId, objects.lead, name, `${name.toLowerCase()}@smoke.invalid`]); return id; };
    const held = await addLead("Held"), open = await addLead("Open");

    const queue = async (module: string, rows: Array<Record<string, unknown>>, duplicateMode: string) => {
      const id = randomUUID(), fields = [...new Set(rows.flatMap((row) => Object.keys(row)))].map((name) => ({ source: name, target: name }));
      await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, rows, "updatedAt") values ($1, $2, $3, $4, 'fair.csv', $5, 'QUEUED', $6, now())`,
        [id, tenantId, userId, module, { fields, duplicateMode }, JSON.stringify(rows)]);
      return id;
    };
    const start = (jobId: string) => {
      const child = spawn(process.execPath, [...process.execArgv, process.argv[1], "--run", jobId], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
      children.push(child);
      let said = "";
      child.stdout!.on("data", (part) => { said += part; });
      child.stderr!.on("data", (part) => { said += part; });
      return { child, ended: new Promise<string>((resolve) => child.on("close", () => resolve(said))) };
    };
    // Runs `work` while the lead "Held" is locked; `waiting(n)` is over when n others wait for it.
    const whileHeld = async (work: (waiting: (count: number) => Promise<void>) => Promise<void>) => {
      const lock = await owner.connect();
      try {
        await lock.query("begin");
        await lock.query(`select id from "Lead" where id = $1 for update`, [held]);
        const pid = (await lock.query("select pg_backend_pid() as pid")).rows[0].pid;
        const waiters = async () => (await q(`select distinct pid from pg_locks where not granted and $1 = any(pg_blocking_pids(pid))`, [pid])).rows.map((row: any) => row.pid as number);
        await work(async (count) => { for (let tries = 0; (await waiters()).length < count; tries++) { assert.ok(tries < 600, `${count} waiting at the 31st row`); await wait(50); } });
        const left = await waiters();
        await lock.query("rollback");
        // The connections of a program that was killed see it when they are let go: what they were writing is dropped.
        if (left.length) for (let tries = 0; tries < 100 && (await q(`select 1 from pg_stat_activity where pid = any($1::int[]) and state <> 'idle'`, [left])).rows.length; tries++) await wait(20);
      } finally { await lock.query("rollback").catch(() => undefined); lock.release(); }
    };
    const leaseOver = (jobId: string) => q(`update "ImportJob" set "leaseExpiresAt" = now() - interval '1 minute' where id = $1`, [jobId]);
    const killedAtRow31 = async (jobId: string) => {
      await whileHeld(async (waiting) => { const run = start(jobId); await waiting(1); run.child.kill("SIGKILL"); await run.ended; });
      await leaseOver(jobId);
    };
    const jobOf = async (jobId: string) => (await q(`select status, stats, errors, report from "ImportJob" where id = $1`, [jobId])).rows[0];
    const outcomes = (job: any) => buildImportReportCsv(job).trimEnd().split("\r\n").slice(1).map((line) => line.split('","')[1]);
    const entry = (job: any, row: number) => job.report.entries.find((one: any) => one[0] === row);
    const kept = async (jobId: string) => (await q(`select count(*)::int as n from "RequestIdempotencyKey" where "tenantId" = $1 and source = $2`, [tenantId, `import:${jobId}`])).rows[0].n;
    const count = async (table: string, where: string) => (await q(`select count(*)::int as n, count(distinct ${table === "Lead" ? "name" : table === "Opportunity" ? "title" : "notes"})::int as distinct from "${table}" where "tenantId" = $1 and ${where}`, [tenantId])).rows[0];
    const STOPPED = "The record was saved, but its assignment or automations may not have finished.";

    // ---- leads, Update duplicates: half of them without an email or a phone, so nothing in the file can tell them apart
    const leadRows: Array<Record<string, unknown>> = Array.from({ length: 40 }, (_, index) => ({ name: `Lead ${index + 1}`, ...(index % 2 ? { email: `lead${index + 1}@smoke.invalid` } : {}) }));
    leadRows[4] = { name: "Lead 5", doNotSms: "perhaps" };
    leadRows[26] = { name: "Lead 27", doNotSms: "perhaps" };
    leadRows[27] = { name: "Open", email: "open@smoke.invalid", company: "New company" };
    leadRows[30] = { name: "Held", email: "held@smoke.invalid", company: "New company" };
    const expected = leadRows.map((_, index) => ([4, 26].includes(index) ? "Failed" : [27, 30].includes(index) ? "Updated" : "Created"));
    const leads = await queue("LEAD", leadRows, "UPDATE");
    await killedAtRow31(leads);
    equal([(await count("Lead", `name like 'Lead %'`)).n, (await jobOf(leads)).status], [27, "PROCESSING"], "the first run stopped at its 31st row");
    const resumed: any = await processImportJob(leads);
    equal(await count("Lead", `name like 'Lead %'`), { n: 36, distinct: 36 }, "leads: nobody twice");
    equal(resumed.stats, { total: 40, processed: 40, created: 36, updated: 2, skipped: 0, failed: 2 }, "leads: counted once");
    let job = await jobOf(leads);
    equal(outcomes(job), expected, "leads: the report has every row's outcome");
    equal(job.errors.map((error: any) => error.row), [5, 27], "leads: and the failed rows are listed once");
    equal(entry(job, 27)[3].startsWith("Do not SMS: \"perhaps\" is not accepted"), true, "leads: with their reason");
    equal([entry(job, 29)[4], entry(job, 30)[4], entry(job, 32)[4]], [null, [STOPPED], null], "leads: the last row before the stop says that its steps may be unfinished");
    equal(await kept(leads), 0, "leads: nothing is kept after the end");
    equal((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2 and action = 'UPDATE'`, [tenantId, open])).rows[0].n, 1, "leads: an updated lead was updated once");
    equal(((await as(() => undo.planImportUndo(anu, leads))) as any).remove, 36, "leads: undo finds all it created");

    // ---- opportunities, Skip duplicates, with the linked lead's do-not-contact columns
    const deal = (index: number, over: Record<string, unknown> = {}) => ({ title: `Deal ${index + 1}`, leadId: open, opportunityTypeId: mba.id, stageId, ...over });
    const dealRows = Array.from({ length: 40 }, (_, index) => deal(index));
    dealRows[27] = deal(1);
    dealRows[28] = deal(28, { doNotSms: "yes" });
    dealRows[30] = deal(30, { leadId: held });
    const deals = await queue("OPPORTUNITY", dealRows, "SKIP");
    await killedAtRow31(deals);
    const dealStats: any = await processImportJob(deals);
    equal(await count("Opportunity", "true"), { n: 39, distinct: 39 }, "opportunities: none twice");
    equal(dealStats.stats, { total: 40, processed: 40, created: 39, updated: 0, skipped: 1, failed: 0 }, "opportunities: counted once");
    job = await jobOf(deals);
    equal(outcomes(job), dealRows.map((_, index) => (index === 27 ? "Skipped" : "Created")), "opportunities: every row's outcome, not \"Skipped\" for what the first run created");
    equal(entry(job, 29)[4], ["Linked lead's Do not SMS: turned on"], "opportunities: with the notes of the first run");
    equal(((await as(() => undo.planImportUndo(anu, deals))) as any).remove, 39, "opportunities: undo finds all it created");

    // ---- activities
    const calls = Array.from({ length: 40 }, (_, index) => ({ notes: `Call ${index + 1}`, leadId: index === 30 ? held : open, typeId }));
    const activities = await queue("ACTIVITY", calls, "CREATE");
    await killedAtRow31(activities);
    const callStats: any = await processImportJob(activities);
    equal(await count("Activity", `"typeId" = '${typeId}'`), { n: 40, distinct: 40 }, "activities: none twice");
    equal([callStats.stats.created, outcomes(await jobOf(activities)).filter((outcome) => outcome === "Created").length], [40, 40], "activities: counted and reported once");

    // ---- a run that was only slow: another takes its import over, then both are let go at the same row
    const slowRows = Array.from({ length: 40 }, (_, index) => deal(index, { title: `Slow ${index + 1}`, ...(index === 30 ? { leadId: held } : {}) }));
    const slow = await queue("OPPORTUNITY", slowRows, "CREATE");
    const runs: Array<Promise<string>> = [];
    await whileHeld(async (waiting) => {
      runs.push(start(slow).ended);
      await waiting(1);
      await leaseOver(slow);
      runs.push(start(slow).ended);
      await waiting(2);
    });
    const said = await Promise.all(runs);
    equal(said.map((text) => text.trim().split("\n").at(-1)), ["stopped", "finished"], "a slow run stops when another has taken its import over");
    equal(await count("Opportunity", `title like 'Slow %'`), { n: 40, distinct: 40 }, "and the two together create every opportunity once");
    equal(((await jobOf(slow)) as any).stats.created, 40, "and count it once");

    // ---- given up after three runs
    const lost = await queue("LEAD", leadRows.map((row, index) => (index === 30 ? row : { name: `Lost ${index + 1}` })), "UPDATE");
    for (let run = 0; run < 3; run++) await killedAtRow31(lost);
    equal(await count("Lead", `name like 'Lost %'`), { n: 30, distinct: 30 }, "three interrupted runs create the same 30 leads");
    equal(await processImportJob(lost), null, "the fourth run gives up");
    job = await jobOf(lost);
    equal([job.status, job.stats.processed, job.stats.created], ["FAILED", 30, 30], "a given-up import counts what it created");
    equal(outcomes(job), [...Array(30).fill("Created"), ...Array(10).fill("Not processed")], "and lists it");
    equal([((await as(() => undo.planImportUndo(anu, lost))) as any).remove, await kept(lost)], [30, 0], "so that undo takes all of it back");

    console.log(`import-resume-smoke: ${checks} checks passed`);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
