/**
 * Local-only real-database check of the correction of past calls' length and ring time
 * (scripts/ops/call-times-correction.ts), run as the owner runs it, with a file on standard input:
 *   - the preview counts and changes nothing;
 *   - --apply changes only the length, the ring time and the note's "Duration:" line, keeps the earlier
 *     figures, and starts nothing (no notification, outbox row or change of status);
 *   - running it again finds nothing to do; --undo puts everything back;
 *   - a call of another workspace, a Plivo call and a manual call with the same ID are never touched;
 *   - the figures show in the workspace's call list and in the call log report.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/call-times-correction-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { ensureSystemActivityType } from "../src/lib/repositories/activities-postgres";
import { listTelephonyCallLogsForFile } from "../src/lib/server/telephony-settings";
import { listCallReportRecords, NO_CALL_FILTERS } from "../src/lib/server/reports/calls";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };

  const [tenantId, otherId] = [randomUUID(), randomUUID()];
  const name = `Call times ${tenantId.slice(0, 8)}`;
  try {
    for (const [id, title] of [[tenantId, name], [otherId, `Other ${otherId.slice(0, 8)}`]]) await q(`insert into "Tenant" (id, name, status, "createdAt", "updatedAt") values ($1, $2, 'ACTIVE', now(), now())`, [id, title]);
    const activityId = randomUUID();
    const callType = await runInWorkspace(tenantId, () => ensureSystemActivityType({ id: randomUUID(), tenantId } as any, "CALL"));
    const leadId = randomUUID();
    const [leadObject, userId, roleId] = [randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{}'::jsonb, now())`, [roleId, tenantId]);
    await q(`insert into "User" (id, "tenantId", name, email, password, "roleId", "updatedAt") values ($1, $2, 'Meera Sample', $3, 'x', $4, now())`, [userId, tenantId, `${userId}@example.com`, roleId]);
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [leadObject, tenantId]);
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "createdAt", "updatedAt") values ($1, $2, $3, 'Asha Sample', 'NEW', now(), now())`, [leadId, tenantId, leadObject]);
    await q(`insert into "Activity" (id, "tenantId", "typeId", "leadId", notes, "createdBy", "objectId", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, (select "objectId" from "ActivityType" where id = $3), now() - interval '3 days', now() - interval '3 days')`,
      [activityId, tenantId, callType, leadId, "Direction: OUTBOUND\nDuration: 50s\nAsked about fees. Duration: 50s of talk", userId]);
    const add = (workspace: string, provider: string, id: string, duration: number | null, extra: { status?: string; activity?: string; metadata?: object } = {}) =>
      q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", "providerCallId", direction, status, duration, "activityId", metadata, "startedAt") values ($1, $2, $3, $4, $5, 'OUTBOUND', $6, $7, $8, $9, now() - interval '3 days')`,
        [randomUUID(), workspace, provider, randomUUID(), id, extra.status ?? "completed", duration, extra.activity ?? null, extra.metadata ?? {}]);
    await add(tenantId, "custom", "MC-1", 50, { activity: activityId, metadata: { agentKey: "201" } });
    await add(tenantId, "custom", "MC-2", 25);
    await add(tenantId, "custom", "MC-3", 25, { status: "no-answer" });
    await add(tenantId, "plivo", "MC-4", 60);
    await add(tenantId, "manual", "MC-5", 60);
    await add(otherId, "custom", "MC-1", 50);
    const state = async (workspace = tenantId) => q(`select "providerCallId" as id, status, duration, "ringSeconds" as ring from "TelephonyCallLog" where "tenantId" = $1 order by 1`, [workspace]);
    const before = await state();
    const csv = "Call ID,Start,Answered,Ring\nMC-1,x,30,20\nMC-2,x,0,25\nMC-3,x,0,25\nMC-4,x,10,5\nMC-5,x,10,5\nMC-8,x,10,5\nMC-9,x,??,5\n";
    const run = (extra: string[], stdin = csv) => {
      const result = spawnSync("node_modules/.bin/tsx", ["scripts/ops/call-times-correction.ts", "--workspace", name, ...extra], { input: stdin, encoding: "utf8", timeout: 60_000, env: process.env });
      return { code: result.status, text: `${result.stdout}${result.stderr}` };
    };
    const columns = ["--call-id", "call id", "--talk", "answered", "--ring", "ring"];

    const preview = run(columns);
    equal(preview.code, 0, `the preview runs: ${preview.text}`);
    for (const line of ["that can be read: 6", "Lines left out: 1", "Not in the CRM: 3 (MC-4, MC-5, MC-8)", "To correct: 3", '"Answered, no talk time": 1', "Nothing was changed"]) check(preview.text.includes(line), `the preview says "${line}": ${preview.text}`);
    equal(await state(), before, "the preview changes nothing");

    const noColumn = run(["--call-id", "missing", "--talk", "answered", "--ring", "ring", "--apply"]);
    check(noColumn.code === 1 && noColumn.text.includes('No column named "missing"'), "a wrong column name stops it");

    const applied = run([...columns, "--apply"]);
    check(applied.code === 0 && applied.text.includes("Done: 3 call(s) corrected."), `it corrects three calls: ${applied.text}`);
    equal(await state(), [
      { id: "MC-1", status: "completed", duration: 30, ring: 20 }, { id: "MC-2", status: "completed", duration: 0, ring: 25 }, { id: "MC-3", status: "no-answer", duration: 0, ring: 25 },
      { id: "MC-4", status: "completed", duration: 60, ring: null }, { id: "MC-5", status: "completed", duration: 60, ring: null },
    ], "only the three calls of the connected phone system changed");
    equal(await state(otherId), [{ id: "MC-1", status: "completed", duration: 50, ring: null }], "the other workspace's call with the same ID didn't");
    const [first] = await q(`select metadata from "TelephonyCallLog" where "tenantId" = $1 and "providerCallId" = 'MC-1'`, [tenantId]);
    check(first.metadata.agentKey === "201" && first.metadata.timesBefore.duration === 50 && first.metadata.timesBefore.ringSeconds === null, "the earlier figures are kept beside the call's own data");
    const [note] = await q(`select notes, "updatedAt" < now() - interval '2 days' as untouched from "Activity" where id = $1`, [activityId]);
    equal(note.notes, "Direction: OUTBOUND\nDuration: 30s\nAsked about fees. Duration: 50s of talk", "only the note's own Duration line follows");
    check(note.untouched, "the activity doesn't count as changed");
    equal((await q(`select count(*)::int as n from "Notification" where "tenantId" = $1`, [tenantId]))[0].n, 0, "nobody is notified");

    const again = run([...columns, "--apply"]);
    check(again.text.includes("Already right: 3") && again.text.includes("Done: 0"), "a second run finds nothing to do");

    const user = { id: userId, tenantId, isTenantAdmin: true, isPlatformAdmin: false, role: { permissions: { all: true } } } as any;
    const list = await runInWorkspace(tenantId, () => listTelephonyCallLogsForFile(user, 100));
    equal(list.filter((row: any) => row.ringSeconds !== null).map((row: any) => row.ringSeconds).sort(), [20, 25, 25], "the call list has the ring time");
    const report = await runInWorkspace(tenantId, () => listCallReportRecords(user, "call_log", NO_CALL_FILTERS, { pageSize: 100 }, new Date()));
    check(report.columns.some((column) => column.key === "ring" && column.label === "Ring time") && report.rows.some((row) => row.cells.ring === 20 && row.cells.seconds === 30), "the call log report has it too");

    const undoPreview = run(["--undo"], "");
    check(undoPreview.text.includes("3 corrected call(s) would get"), `the undo says what it would do: ${undoPreview.text}`);
    check(run(["--undo", "--apply"], "").text.includes("Done: 3 call(s)"), "the undo runs");
    equal(await state(), before, "every call has its earlier figures again");
    check((await q(`select notes from "Activity" where id = $1`, [activityId]))[0].notes.includes("\nDuration: 50s\n"), "and so has the note");
    const plain = await runInWorkspace(tenantId, () => listCallReportRecords(user, "call_log", NO_CALL_FILTERS, { pageSize: 100 }, new Date()));
    check(!plain.columns.some((column) => column.key === "ring"), "without ring times the report has no empty column");
    console.log(`call-times-correction-smoke: ${checks} checks passed`);
  } finally {
    for (const id of [tenantId, otherId]) {
      for (const table of ["TelephonyCallLog", "Activity", "Lead", "ActivityType", "ObjectDefinition", "AuditLog", "User", "Role"]) await q(`delete from "${table}" where "tenantId" = $1`, [id]);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
  }
}

main().then(() => closePool()).then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
