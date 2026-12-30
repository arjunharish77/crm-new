/**
 * Local-only real-database check of every inbuilt report in the library (backlog #293). It walks the
 * catalog, so a report added later is checked too, and reads each one the way its file does
 * (report-export.ts), which is the same loader and the same tables as the screen:
 *   - in a workspace with no records, with records, for a range with none, and for one owner;
 *   - for an admin, a manager and a counsellor: opened or refused as report-access.ts says;
 *   - somebody for whom the Owner field is hidden can't narrow a report by the owner of its records;
 *   - no value is NaN, Infinity, undefined or an unprinted object, and an empty range counts nothing.
 * The call reports have their own check (call-reports-smoke.ts). A temporary tenant, removed afterwards.
 * Run: tsx scripts/inbuilt-reports-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { isCallReportKey } from "../src/lib/call-report-keys";
import { canOpenInbuiltReport, INBUILT_REPORT_OPTIONS } from "../src/lib/report-catalog";
import { REPORT_FILTER_SUPPORT } from "../src/lib/report-filter-support";
import { isExportableReport, reportExportSheets, type ReportSheet } from "../src/lib/server/report-export";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

const ZONE = "Asia/Kolkata";
const tenantId = randomUUID();
const KEYS = INBUILT_REPORT_OPTIONS.map((option) => option.value).filter((key) => !isCallReportKey(key));
// Has a second rule of its own: the voice bot module needs its own access.
const OWN_RULE = new Set(["voice_bot_performance"]);
// Reports that must show something once the workspace has the records below.
const WITH_DATA = ["funnel_conversion_by_stage", "funnel_conversion_by_source_campaign", "funnel_explorer", "cohort_funnel_progression", "period_comparison", "rep_performance", "sla_response_breaches",
  "task_sla_performance", "activity_call_volume_trends", "telephony_call_performance", "case_analytics", "lead_source_roi", "executive_scorecard", "data_quality"];

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const problems: string[] = [];
  const expect = (ok: unknown, problem: string) => { checks++; if (!ok) problems.push(problem); };

  const day = (daysAgo: number) => new Intl.DateTimeFormat("en-CA", { timeZone: ZONE }).format(new Date(Date.now() - daysAgo * 86_400_000));
  const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000 - 3_600_000).toISOString();

  // The report's tables as a file has them, or the reason it was refused or failed.
  const read = async (user: any, key: string, chosen: Record<string, string>, label: string): Promise<ReportSheet[] | string> => {
    try {
      const { title, sheets } = await reportExportSheets(user, key, chosen, ZONE, "data");
      expect(title && title !== "Report", `${key} ${label}: no name`);
      const printed = await reportExportSheets(user, key, chosen, ZONE, "words");
      for (const sheet of [...sheets, ...printed.sheets]) for (const row of sheet.rows) for (const [column, value] of Object.entries(row)) {
        const bad = typeof value === "number" ? !Number.isFinite(value) : value === undefined || /\bNaN\b|Infinity|\bundefined\b|\[object /.test(String(value));
        if (bad || !column.trim()) problems.push(`${key} ${label}: ${sheet.title} / ${column} = ${String(value)}`);
      }
      checks++;
      return sheets;
    } catch (error: any) {
      return error?.name === "AccessDeniedError" || /ACCESS_DENIED|FORBIDDEN/.test(String(error?.message ?? "")) || error?.code === "REPORT_ACCESS_DENIED" ? "refused" : `failed: ${error?.message ?? error}`;
    }
  };

  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Inbuilt reports smoke', now())`, [tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: ZONE } }]);
    // WhatsApp is off until a Super Admin switches it on; its reports (W17) are walked like the others, so it is on here.
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_WHATSAPP', 'ENABLED')`, [randomUUID(), tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'INTERNAL_TICKETS', 'ENABLED')`, [randomUUID(), tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'PORTALS', 'ENABLED')`, [randomUUID(), tenantId]);
    const teamId = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Smoke team')`, [teamId, tenantId]);
    const person = async (name: string, recordAccess: "OWN" | "TEAM" | "ALL", modules: Record<string, string> = {}, more: object = {}) => {
      const [roleId, id] = [randomUUID(), randomUUID()];
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `Smoke ${name}`, { recordAccess, modules: { leads: "write", opportunities: "write", reports: "read", ...modules }, ...more }]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, now())`, [id, tenantId, `reports.${id.slice(0, 8)}@smoke.invalid`, name, roleId, teamId]);
      const user = await getCurrentUserById(id); // as a request loads them
      assert.ok(user, `${name} loads`);
      return user as any;
    };
    const admin = await person("Smoke admin", "ALL", { admin: "full" });
    const manager = await person("Smoke manager", "TEAM");
    const counsellor = await person("Smoke counsellor", "OWN");

    for (const key of KEYS) expect(isExportableReport(key), `${key}: in the library but has no loader for files, schedules and this check`);
    const known = KEYS.filter(isExportableReport);

    // --- A new workspace: nothing to report on, and nothing fails.
    for (const key of known) {
      const result = await read(admin, key, {}, "in an empty workspace");
      expect(Array.isArray(result), `${key} in an empty workspace: ${result}`);
    }

    // --- Records from the last 30 days, all the counsellor's.
    const object = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [id, tenantId, name]);
      return id;
    };
    const [leadObject, opportunityObject, activityObject] = [await object("lead"), await object("opportunity"), await object("activity")];
    const [typeId, openStage, wonStage, callType] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Smoke programme', now())`, [typeId, tenantId, opportunityObject]);
    for (const [id, name, order, closed] of [[openStage, "Open", 0, false], [wonStage, "Won", 1, true]] as const) {
      await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, $4, $5, $6, $6, now())`, [id, tenantId, typeId, name, order, closed]);
    }
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Meeting', now())`, [callType, tenantId, activityObject]);
    const [caseType, caseStatus, casePriority] = [randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "CaseType" (id, "tenantId", name) values ($1, $2, 'Fees question')`, [caseType, tenantId]);
    await q(`insert into "CaseStatus" (id, "tenantId", name, category) values ($1, $2, 'New', 'OPEN')`, [caseStatus, tenantId]);
    await q(`insert into "CasePriority" (id, "tenantId", name) values ($1, $2, 'Urgent')`, [casePriority, tenantId]);
    for (let n = 1; n <= 12; n++) {
      const [leadId, dealId, created] = [randomUUID(), randomUUID(), at(n)];
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", source, "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $7)`, [leadId, tenantId, leadObject, `Smoke lead ${n}`, counsellor.id, n % 2 ? "Website" : null, created]);
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'Smoke deal', $7, $8, $9, now())`,
        [dealId, tenantId, opportunityObject, leadId, typeId, openStage, n % 3 ? 100 : null, counsellor.id, created]);
      if (n % 4 === 0) {
        await q(`update "Opportunity" set "stageId" = $2 where id = $1`, [dealId, wonStage]);
        await q(`insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById") values ($1, $2, $3, $4, $5, $6)`, [randomUUID(), tenantId, dealId, openStage, wonStage, counsellor.id]);
      }
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "createdBy", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now())`, [randomUUID(), tenantId, activityObject, callType, leadId, counsellor.id, created]);
      await q(`insert into "AssignmentLog" (id, "tenantId", "entityType", "entityId", "assignedToId", "assignedAt") values ($1, $2, 'LEAD', $3, $4, $5)`, [randomUUID(), tenantId, leadId, counsellor.id, created]);
      await q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, duration, "agentId", "leadId", "startedAt") values (gen_random_uuid(), $1, 'smoke', $2, 'OUTBOUND', $3, $4, $5, $6, $7)`,
        [tenantId, randomUUID(), n % 2 ? "completed" : "no-answer", n % 2 ? 90 : 0, counsellor.id, leadId, created]);
      await q(`insert into "Task" (id, "tenantId", title, "ownerId", status, priority, "createdAt", "updatedAt") values ($1, $2, 'Smoke task', $3, 'OPEN', 'MEDIUM', $4, now())`, [randomUUID(), tenantId, counsellor.id, created]);
      if (n <= 3) await q(`insert into "Case" (id, "tenantId", "caseNumber", subject, "typeId", "statusId", "priorityId", "ownerId", "relatedLeadId", "createdAt") values ($1, $2, $3, 'Smoke case', $4, $5, $6, $7, $8, $9)`,
        [randomUUID(), tenantId, n, caseType, caseStatus, casePriority, counsellor.id, leadId, created]);
    }

    const recent = { from: day(30), to: day(0) };
    const nothing = { from: "2001-01-01", to: "2001-01-31" };
    // "Open now" and the like are today's figures, whatever the dates.
    const total = (sheets: ReportSheet[]) => sheets.flatMap((sheet) => sheet.rows).flatMap((row) => Object.entries(row)).reduce<number>((sum, [column, value]) => sum + (typeof value === "number" && !/\bnow\b/i.test(column) ? Math.abs(value) : 0), 0);
    const counted: string[] = [];
    for (const key of known) {
      const withData = await read(admin, key, recent, "for the last 30 days");
      expect(Array.isArray(withData), `${key} for the last 30 days: ${withData}`);
      if (WITH_DATA.includes(key)) expect(Array.isArray(withData) && withData.some((sheet) => sheet.rows.length) && total(withData) > 0, `${key}: shows nothing although there are records`);

      const empty = await read(admin, key, nothing, "for a range with no records");
      expect(Array.isArray(empty), `${key} for a range with no records: ${empty}`);
      if (REPORT_FILTER_SUPPORT[key]?.dates && Array.isArray(empty) && total(empty) !== 0) counted.push(`${key}: ${JSON.stringify(empty).slice(0, 300)}`);

      for (const [label, chosen] of [["for the counsellor's records", { ...recent, owner: counsellor.id }], ["for the team", { ...recent, team: teamId }]] as const) {
        const narrowed = await read(admin, key, chosen, label);
        expect(Array.isArray(narrowed), `${key} ${label}: ${narrowed}`);
      }
      for (const [who, user] of [["a manager", manager], ["a counsellor", counsellor]] as const) {
        const result = await read(user, key, recent, `for ${who}`);
        const allowed = canOpenInbuiltReport(user, key);
        if (OWN_RULE.has(key)) expect(Array.isArray(result) || result === "refused", `${key} for ${who}: ${result}`);
        else expect(allowed ? Array.isArray(result) : result === "refused", `${key} for ${who}: ${Array.isArray(result) ? "opened" : result}, should be ${allowed ? "opened" : "refused"}`);
      }
    }
    // --- Owner hidden: picking a person or a team changes nothing. Every record is the counsellor's, so for the
    // admin the reports of leads and opportunities do change when the manager is picked.
    const ownerHidden = await person("Smoke owner hidden", "ALL", { admin: "none" }, { fieldPermissions: { leads: { ownerId: "hidden" }, opportunities: { ownerId: "hidden" } } });
    const elsewhere = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Smoke empty team')`, [elsewhere, tenantId]);
    const byRecordOwner = ["funnel_conversion_by_stage", "funnel_conversion_by_source_campaign", "funnel_explorer", "cohort_funnel_progression", "rep_performance", "sla_response_breaches", "lead_source_roi", "executive_scorecard", "data_quality"];
    for (const key of [...byRecordOwner, "period_comparison", "reassignment_impact", "distribution_fairness", "next_best_action_performance", "anomaly_detection", "forecast"]) {
      const all = JSON.stringify(await read(ownerHidden, key, recent, "with the owner hidden"));
      for (const chosen of [{ owner: manager.id }, { team: elsewhere }] as Array<Record<string, string>>) {
        expect(all.startsWith("[") && JSON.stringify(await read(ownerHidden, key, { ...recent, ...chosen }, "with the owner hidden")) === all, `${key}: ${Object.keys(chosen)} narrows it for somebody who can't see the owner`);
        if (byRecordOwner.includes(key)) expect(JSON.stringify(await read(admin, key, { ...recent, ...chosen }, "narrowed")) !== JSON.stringify(await read(admin, key, recent, "not narrowed")), `${key}: ${Object.keys(chosen)} no longer narrows it for an admin`);
      }
    }
    // What isn't about a record's owner is still narrowed: tasks, calls.
    for (const key of ["task_sla_performance", "telephony_call_performance"]) expect(JSON.stringify(await read(ownerHidden, key, { ...recent, owner: manager.id }, "own work")) !== JSON.stringify(await read(ownerHidden, key, recent, "own work")), `${key}: the person filter no longer works`);
    expect(!counted.length, `these count something in a range with no records:\n  ${counted.join("\n  ")}`);

    assert.deepEqual([...new Set(problems)], [], "every inbuilt report works");
    console.log(`inbuilt-reports-smoke: ${known.length} reports, ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

// With the tenant context a request has, so it also runs with ENFORCE_TENANT_RLS=true.
runWithTenantContext({ tenantId, userId: null, roleId: null }, main)
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
