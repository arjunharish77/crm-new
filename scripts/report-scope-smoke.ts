/**
 * Local-only real-database check for round-2 plan wave 3 (correct numbers):
 *   - reports and widgets count every record, past the old 1,000-lead/opportunity and 500-activity caps;
 *   - they follow record access (own / team / all), and the owner, team and date filters;
 *   - dates are the workspace's calendar days (a lead at 20:00 UTC is the next day in India);
 *   - won deals count by the day they closed (migration 0138's "closedAt" trigger);
 *   - the task SLA report works with teams (its team lookup used to fail: uuid = text);
 *   - workspace-level anomaly series stay with all-access viewers;
 *   - who may open which report, and the numbers' definitions (UI review of 23 Dec 2026, R1-R12, Q1, Q2, Q4);
 *   - a manager sees the people below them, at every level and with a loop of managers;
 *   - every built-in report's SQL runs for an admin, a manager and a counsellor, with and without filters;
 *   - an import whose worker stopped resumes from its saved progress (migration 0139).
 * A temporary tenant, removed afterwards.
 * Run: tsx scripts/report-scope-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import * as reports from "../src/lib/server/inbuilt-reports";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { executeReportQueryForTenant } from "../src/lib/server/reporting-query";
import { canSeeReport } from "../src/lib/report-access";
import { getDashboardWidgetDataForTenant, processImportJob } from "../src/lib/server/crm";
import { NO_REPORT_FILTERS, type ReportFilters } from "../src/lib/server/report-scope";

const {
  getAnomalyDetectionReportForTenant,
  getFunnelByStageReportForTenant,
  getFunnelBySourceCampaignReportForTenant,
  getRepPerformanceReportForTenant,
  getTaskSlaPerformanceReportForTenant,
} = reports;

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

const tenantId = randomUUID();

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const filters = (patch: Partial<ReportFilters>): ReportFilters => ({ ...NO_REPORT_FILTERS, ...patch });
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Report scope smoke', now())`, [tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata" } }]);
    const object = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [id, tenantId, name]);
      return id;
    };
    const [leadObject, opportunityObject, activityObject] = [await object("lead"), await object("opportunity"), await object("activity")];
    const teamId = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Smoke team')`, [teamId, tenantId]);
    const person = async (recordAccess: "OWN" | "TEAM" | "ALL", team: string | null, modules: Record<string, string> = {}, managerId: string | null = null) => {
      const permissions = { recordAccess, modules: { leads: "write", opportunities: "write", reports: "read", ...modules } };
      const roleId = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `Smoke ${recordAccess} ${roleId.slice(0, 4)}`, permissions]);
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "managerId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, $7, now())`,
        [id, tenantId, `scope.${id.slice(0, 8)}@smoke.invalid`, `Smoke ${recordAccess}`, roleId, team, managerId]);
      return { id, tenantId, teamId: team, role: { permissions } } as any;
    };
    const admin = await person("ALL", null, { admin: "full" });
    const leader = await person("ALL", null);
    const manager = await person("TEAM", teamId);
    const repA = await person("OWN", teamId);
    const repB = await person("OWN", null);

    // 1,005 leads: 1,000 of repB's (January), 3 of repA's at 20:00 UTC on 25 Oct (26 Oct in India), 2 of the manager's.
    const addLeads = async (count: number, ownerId: string, createdAt: string, source: string) =>
      q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", source, "createdAt", "updatedAt")
         select gen_random_uuid()::text, $1, $2, 'Smoke lead ' || n, $3, $4, $5::timestamptz, now() from generate_series(1, $6) n`,
        [tenantId, leadObject, ownerId, source, createdAt, count]);
    await addLeads(1000, repB.id, "2026-01-10T06:00:00Z", "Website");
    await addLeads(3, repA.id, "2026-10-25T20:00:00Z", "Referral");
    await addLeads(2, manager.id, "2026-09-01T06:00:00Z", "Event");

    const typeId = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Smoke programme', now())`, [typeId, tenantId, opportunityObject]);
    const stage = async (name: string, order: number, isClosed: boolean, isWon: boolean) => {
      const id = randomUUID();
      await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now())`,
        [id, tenantId, typeId, name, order, isClosed, isWon]);
      return id;
    };
    const [openStage, wonStage] = [await stage("Open", 0, false, false), await stage("Won", 1, true, true)];
    // One opportunity per lead (1,005), created in January, all open.
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "createdAt", "updatedAt")
             select gen_random_uuid()::text, $1, $2, l.id, $3, $4, 'Smoke deal', 100, l."ownerId", '2026-01-10T06:00:00Z', now() from "Lead" l where l."tenantId" = $1`,
      [tenantId, opportunityObject, typeId, openStage]);
    const won = (await q(`select o.id from "Opportunity" o where o."tenantId" = $1 and o."ownerId" = $2 limit 1`, [tenantId, repA.id])).rows[0].id;
    await q(`update "Opportunity" set "stageId" = $2 where id = $1`, [won, wonStage]);
    const closedAt = (await q(`select "closedAt" from "Opportunity" where id = $1`, [won])).rows[0].closedAt;
    check(closedAt && Date.now() - new Date(closedAt).getTime() < 60_000, "moving a deal to a won stage stamps its close time");

    const activityTypeId = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Call', now())`, [activityTypeId, tenantId, activityObject]);
    await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "createdBy", "createdAt", "updatedAt")
             select gen_random_uuid()::text, $1, $2, $3, l.id, l."ownerId", '2026-01-11T06:00:00Z', now()
             from "Lead" l, generate_series(1, 2) n where l."tenantId" = $1 and l."ownerId" = $4 and l.name in ('Smoke lead 1', 'Smoke lead 2')`,
      [tenantId, activityObject, activityTypeId, repB.id]);
    await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "createdBy", "createdAt", "updatedAt")
             select gen_random_uuid()::text, $1, $2, $3, (select id from "Lead" where "tenantId" = $1 and "ownerId" = $4 limit 1), $4, '2026-01-11T06:00:00Z', now()
             from generate_series(1, 501)`, [tenantId, activityObject, activityTypeId, repB.id]);
    const totalActivities = Number((await q(`select count(*) from "Activity" where "tenantId" = $1`, [tenantId])).rows[0].count);

    // --- Past the old caps (1,000 leads/opportunities, 500 activities).
    const sum = (rows: any[], key: string) => rows.reduce((total, row) => total + Number(row[key] ?? 0), 0);
    const repAll = await getRepPerformanceReportForTenant(admin);
    equal([sum(repAll.rows, "leadsOwned"), sum(repAll.rows, "opportunitiesOwned"), sum(repAll.rows, "activitiesCreated")], [1005, 1005, totalActivities], "rep performance counts every lead, opportunity and activity");
    check(totalActivities > 500, "more activities than the old 500 cap");
    const funnel = await getFunnelByStageReportForTenant(admin);
    equal(sum((funnel as any).rows ?? (funnel as any).stages ?? [], "count"), 1005, "funnel by stage counts every opportunity");

    const widget = async (type: string, config: Record<string, unknown>) => {
      const id = randomUUID();
      await q(`insert into "DashboardWidget" (id, "tenantId", "userId", title, type, config, "updatedAt") values ($1, $2, $3, 'Smoke', $4, $5, now())`, [id, tenantId, admin.id, type, config]);
      return id;
    };
    equal(await getDashboardWidgetDataForTenant(admin, await widget("STAT", { module: "LEADS" })), 1005, "a number widget counts every lead");
    equal(await getDashboardWidgetDataForTenant(admin, await widget("BAR", { module: "OPPORTUNITIES" })), [{ group: "Open", value: 1004 }, { group: "Won", value: 1 }], "a bar widget groups every opportunity in stage order");

    // --- Record access: own, team (own + team members), all.
    const leadsOwned = async (user: any, applied = NO_REPORT_FILTERS) => sum((await getRepPerformanceReportForTenant(user, applied)).rows, "leadsOwned");
    equal(await leadsOwned(repA), 3, "an own-records rep counts only their own leads");
    equal(await leadsOwned(repB), 1000, "another own-records rep counts their own 1,000");
    equal(await leadsOwned(manager), 5, "a team manager counts their own and their team's leads");

    // --- Filters: owner, team, dates (workspace time zone).
    equal(await leadsOwned(admin, filters({ ownerIds: [repA.id] })), 3, "the owner filter narrows to that person's leads");
    equal(await leadsOwned(admin, filters({ teamId })), 5, "the team filter narrows to the team's leads");
    equal(await leadsOwned(repA, filters({ ownerIds: [repB.id] })), 0, "an owner filter can't widen a rep's access");
    const sourceLeads = async (from: string, to: string) => (await getFunnelBySourceCampaignReportForTenant(admin, filters({ from, to }))).totals.leads;
    equal(await sourceLeads("2026-10-26", "2026-10-26"), 3, "a lead at 20:00 UTC on 25 Oct counts on 26 Oct in the workspace's time zone");
    equal(await sourceLeads("2026-10-25", "2026-10-25"), 0, "and not on 25 Oct");
    equal(await sourceLeads("2026-01-01", "2026-12-31"), 1005, "a year's range includes every lead");

    // --- Won deals count by the day they closed.
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    const funnelOn = async (from: string, to: string) => (await getFunnelByStageReportForTenant(admin, filters({ from, to })) as any);
    const stageCount = (report: any, name: string) => sum((report.rows ?? report.stages ?? []).filter((row: any) => (row.stage ?? row.stageName) === name), "count");
    equal(stageCount(await funnelOn(today, today), "Won"), 1, "the won deal counts on the day it closed");
    equal(stageCount(await funnelOn("2026-01-10", "2026-01-10"), "Won"), 0, "not on the day it was created");
    equal(stageCount(await funnelOn("2026-01-10", "2026-01-10"), "Open"), 1004, "open deals count by the day they were created");

    // --- Task SLA works with teams and follows record access.
    for (const [ownerId, count] of [[repA.id, 2], [repB.id, 3]] as const) {
      await q(`insert into "Task" (id, "tenantId", title, "ownerId", status, priority, "updatedAt") select gen_random_uuid()::text, $1, 'Smoke task', $2, 'OPEN', 'MEDIUM', now() from generate_series(1, $3)`, [tenantId, ownerId, count]);
    }
    equal((await getTaskSlaPerformanceReportForTenant(admin)).totals.totalTasks, 5, "the task SLA report runs (team lookup fixed) and counts every task");
    equal((await getTaskSlaPerformanceReportForTenant(repA)).totals.totalTasks, 2, "and a rep sees only their own tasks");

    // --- Workspace-level anomaly series stay with all-access viewers.
    const domains = async (user: any) => (await getAnomalyDetectionReportForTenant(user)).domains.map((domain) => domain.domain);
    check((await domains(admin)).includes("PAYOUT_AMOUNT"), "an admin sees the payout series");
    check(!(await domains(leader)).includes("PAYOUT_AMOUNT"), "a role that sees all records but not Payouts doesn't");
    check(!(await domains(manager)).includes("PAYOUT_AMOUNT") && (await domains(manager)).includes("LEAD_VOLUME"), "a manager sees their record series, not payouts");
    await assert.rejects(domains(repA), /REPORT_ACCESS_DENIED/, "a counsellor can't open it"); checks++;

    // --- The numbers' definitions, on one busy day (10 Nov 2026) of a person in India, team hours 09:00-18:00.
    const hoursTeam = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name, "workingHours", timezone) values ($1, $2, 'Hours team', $3, 'Asia/Kolkata')`, [hoursTeam, tenantId, { days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" }]);
    const repC = await person("OWN", hoursTeam);
    const newLead = async (ownerId: string, createdAt: string, name = "Definition lead") => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", source, "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, 'Walk-in', $6, now())`, [id, tenantId, leadObject, name, ownerId, createdAt]);
      return id;
    };
    const type = async (name: string, systemKey: string | null) => {
      const id = randomUUID();
      await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "systemKey", "updatedAt") values ($1, $2, $3, $4, $5, now())`, [id, tenantId, activityObject, name, systemKey]);
      return id;
    };
    const [dispositionType, emailType] = [await type("Call Disposition", "CALL_DISPOSITION"), await type("Email", "EMAIL")];
    const act = async (typeId: string, leadId: string, createdAt: string, source: string) => {
      const id = randomUUID();
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "createdBy", "createdAt", "updatedAt", "createdSource") values ($1, $2, $3, $4, $5, $6, $7, now(), $8)`,
        [id, tenantId, activityObject, typeId, leadId, repC.id, createdAt, { kind: source }]);
      return id;
    };
    const callLog = async (leadId: string, direction: string, startedAt: string, agentId: string | null, metadata: object = {}, activityId: string | null = null) =>
      q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, duration, "agentId", "leadId", "activityId", metadata, "startedAt") values (gen_random_uuid(), $1, 'smoke', $2, $3, 'no-answer', 0, $4, $5, $6, $7, $8)`,
        [tenantId, randomUUID(), direction, agentId, leadId, activityId, metadata, startedAt]);
    // Friday 6 Nov 17:00 in India. An automatic email, a bot call and an incoming call come first; the
    // person's unanswered call on Monday 10:00 is the response: 1 h on Friday + 1 h on Monday.
    const answered = await newLead(repC.id, "2026-11-06T11:30:00Z");
    await act(emailType, answered, "2026-11-06T11:31:00Z", "AUTOMATION");
    await callLog(answered, "OUTBOUND", "2026-11-06T11:32:00Z", null, { voiceBotCallId: randomUUID() });
    await callLog(answered, "INBOUND", "2026-11-06T11:33:00Z", repC.id);
    const callActivity = await act(activityTypeId, answered, "2026-11-09T04:30:00Z", "USER");
    await callLog(answered, "OUTBOUND", "2026-11-09T04:30:00Z", repC.id, {}, callActivity);
    await act(dispositionType, answered, "2026-11-09T04:35:00Z", "USER");
    await q(`insert into "CallDisposition" (id, "tenantId", "leadId", "createdBy", "createdAt") values ($1, $2, $3, $4, '2026-11-09T04:35:00Z')`, [randomUUID(), tenantId, answered, repC.id]);
    const november = filters({ from: "2026-11-01", to: "2026-11-30" });
    const mine = (await getRepPerformanceReportForTenant(repC, november)).rows[0];
    equal([mine.callsCreated, mine.dispositions, mine.activitiesCreated], [2, 1, 3], "R1: the call log's calls (one made, one received) and the one disposition, never added together; the bot's call isn't theirs");
    const sla = await reports.getSlaResponseBreachReportForTenant(repC, 24, november);
    equal([sla.rows[0].respondedLeads, sla.rows[0].avgFirstResponseMinutes, sla.firstResponse.basis], [1, 120, "WORKING_HOURS"], "R9: the person's call is the first response, in the team's working hours");

    // Two November leads; one has three won deals, closed in November. A January lead's deal closes too.
    await newLead(repC.id, "2026-11-12T06:00:00Z");
    const oldLead = await newLead(repC.id, "2026-01-12T06:00:00Z");
    const newDeal = async (leadId: string, stageId: string, createdAt: string, amount: number, closed: string | null) => {
      const id = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'Definition deal', $7, $8, $9, now())`,
        [id, tenantId, opportunityObject, leadId, typeId, stageId, amount, repC.id, createdAt]);
      if (closed) await q(`update "Opportunity" set "closedAt" = $2 where id = $1`, [id, closed]);
      return id;
    };
    for (let n = 0; n < 3; n++) await newDeal(answered, wonStage, "2026-11-10T06:00:00Z", 100, "2026-11-20T06:00:00Z");
    await newDeal(oldLead, wonStage, "2026-01-13T06:00:00Z", 1000, "2026-11-20T06:00:00Z");
    await newDeal(oldLead, openStage, "2026-11-10T06:00:00Z", 70, null);
    const deals = (await getRepPerformanceReportForTenant(repC, november)).rows[0];
    equal([deals.leadsOwned, deals.convertedLeads, deals.conversionRate], [2, 1, 0.5], "R3: three won deals of one lead are one converted lead of two");
    equal([deals.wonOpportunities, deals.wonValue], [4, 1300], "R2: a win counts when it closed, also for an old lead");
    const walkIn = (await reports.getLeadSourceRoiReportForTenant(admin, november)).rows.find((row) => row.source === "Walk-in")!;
    equal([walkIn.wonOpportunities, walkIn.wonValue, walkIn.pipelineValue], [4, 1300, 70], "R5: Lead Source agrees, with only the open deal in the pipeline");

    // R4: a deal that went Open -> Won reached both stages.
    await q(`insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById") values ($1, $2, $3, $4, $5, $6)`, [randomUUID(), tenantId, won, openStage, wonStage, repA.id]);
    const stages = await getFunnelByStageReportForTenant(repA);
    equal(stages.rows.map((row) => [row.stage, row.count, row.reached]), [["Open", 2, 3], ["Won", 1, 1]], "R4: reached counts come from the stage history");

    // --- Cases: owner, queue members, people who can open the lead, admins (Q1).
    const [caseType, caseStatus, casePriority, queueId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "CaseType" (id, "tenantId", name) values ($1, $2, 'Fees question')`, [caseType, tenantId]);
    await q(`insert into "CaseStatus" (id, "tenantId", name, category) values ($1, $2, 'New', 'OPEN')`, [caseStatus, tenantId]);
    await q(`insert into "CasePriority" (id, "tenantId", name) values ($1, $2, 'Urgent')`, [casePriority, tenantId]);
    await q(`insert into "CaseQueue" (id, "tenantId", name) values ($1, $2, 'Smoke desk')`, [queueId, tenantId]);
    await q(`insert into "CaseQueueMembership" (id, "tenantId", "queueId", "userId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, queueId, repB.id]);
    const addCase = async (n: number, patch: { ownerId?: string; queueId?: string; relatedLeadId?: string }) =>
      q(`insert into "Case" (id, "tenantId", "caseNumber", subject, "typeId", "statusId", "priorityId", "queueId", "ownerId", "relatedLeadId") values ($1, $2, $3, 'Smoke case', $4, $5, $6, $7, $8, $9)`,
        [randomUUID(), tenantId, n, caseType, caseStatus, casePriority, patch.queueId ?? null, patch.ownerId ?? null, patch.relatedLeadId ?? null]);
    await addCase(1, { ownerId: repC.id });
    await addCase(2, { queueId });
    await addCase(3, { relatedLeadId: answered });
    await addCase(4, {});
    const caseCount = async (user: any) => (await reports.getCaseAnalyticsReportForTenant(user)).totals.totalCases;
    equal([await caseCount(repC), await caseCount(repB), await caseCount(admin)], [2, 1, 4], "Q1: a case counts for its owner, its queue and those who can open its lead; an admin sees all");
    check(JSON.stringify(await reports.getCaseAnalyticsReportForTenant(admin)).includes("Fees question"), "cases carry their type's name");

    // --- The reporting line: top <- middle <- bottom, and bottom manages top (a loop).
    const top = await person("OWN", null);
    const middle = await person("OWN", null, {}, top.id);
    const bottom = await person("OWN", null, {}, middle.id);
    const outsider = await person("OWN", null);
    for (const one of [top, middle, bottom, outsider]) {
      const leadId = await newLead(one.id, "2026-10-05T06:00:00Z", "Line lead");
      await callLog(leadId, "OUTBOUND", "2026-10-06T06:00:00Z", one.id);
      await q(`insert into "AssignmentLog" (id, "tenantId", "entityType", "entityId", "assignedToId", "assignedAt") values ($1, $2, 'LEAD', $3, $4, '2026-10-05T06:00:00Z')`, [randomUUID(), tenantId, leadId, one.id]);
    }
    const seenBy = async (id: string) => {
      const user: any = await getCurrentUserById(id); // as a request and a scheduled report load them
      const custom = await executeReportQueryForTenant(user, { root: "lead", fields: [{ object: "lead", field: "name" }] } as any);
      return [
        user.hasReports,
        (await getRepPerformanceReportForTenant(user)).rows.map((row) => row.repId).sort(),
        (await reports.getTelephonyCallPerformanceReportForTenant(user)).totals.totalCalls,
        custom.rows.length,
        canSeeReport(user, "distribution_fairness") ? sum((await reports.getDistributionFairnessReportForTenant(user)).rows, "totalAssigned") : null,
      ];
    };
    equal(await seenBy(top.id), [true, [bottom.id, middle.id, top.id].sort(), 3, 3, 3], "a manager sees two levels below them");
    equal(await seenBy(outsider.id), [false, [outsider.id], 1, 1, null], "someone with nobody below them sees their own");
    equal(await seenBy(bottom.id), [false, [bottom.id], 1, 1, null], "someone at the bottom sees nobody above them");
    await q(`update "User" set "managerId" = $2 where id = $1`, [top.id, bottom.id]);
    equal(await seenBy(bottom.id), [true, [bottom.id, middle.id, top.id].sort(), 3, 3, 3], "a loop of managers ends, and counts everyone once");

    // --- Every report's SQL, for each kind of viewer, without and with every filter.
    const all = filters({ from: "2026-01-01", to: "2026-12-31", ownerIds: [repC.id], teamId: hoursTeam });
    const every: Array<[string, (user: any, applied: ReportFilters) => Promise<unknown>]> = [
      ["funnel_conversion_by_stage", (user, f) => getFunnelByStageReportForTenant(user, f, typeId)],
      ["funnel_by_source_campaign", (user, f) => getFunnelBySourceCampaignReportForTenant(user, f)],
      ["funnel_explorer", (user, f) => reports.getFunnelExplorerForTenant(user, "SOURCE", f)],
      ["segment_comparison", (user, f) => reports.getSegmentComparisonReportForTenant(user, { level: "LEAD", dimension: "SOURCE", value: "Walk-in" }, { level: "OPPORTUNITY", dimension: "STAGE", value: "Won" }, f)],
      ["anomaly_detection", (user, f) => getAnomalyDetectionReportForTenant(user, f)],
      ["forecast", (user, f) => reports.getForecastReportForTenant(user, f)],
      ["executive_scorecard", (user, f) => reports.getExecutiveScorecardReportForTenant(user, f)],
      ["period_comparison", (user, f) => reports.getPeriodComparisonReportForTenant(user, "THIS_MONTH_VS_LAST", f)],
      ["rep_performance", (user, f) => getRepPerformanceReportForTenant(user, f)],
      ["sla_response_breaches", (user, f) => reports.getSlaResponseBreachReportForTenant(user, 24, f)],
      ["task_sla_performance", (user, f) => getTaskSlaPerformanceReportForTenant(user, f)],
      ["automation_performance", (user, f) => reports.getAutomationPerformanceReportForTenant(user, f)],
      ["split_test_performance", (user, f) => reports.getSplitTestPerformanceReportForTenant(user, f)],
      ["form_drop_off", (user, f) => reports.getFormDropOffReportForTenant(user, f)],
      ["lead_source_roi", (user, f) => reports.getLeadSourceRoiReportForTenant(user, f)],
      ["reassignment_impact", (user, f) => reports.getReassignmentImpactReportForTenant(user, 24, f)],
      ["distribution_fairness", (user, f) => reports.getDistributionFairnessReportForTenant(user, f)],
      ["activity_call_volume_trends", (user, f) => reports.getActivityCallVolumeTrendReportForTenant(user, "week", f.from, f.to, f)],
      ["commission_payout_summary", (user, f) => reports.getCommissionPayoutSummaryReportForTenant(user, f)],
      ...reports.availableCohortDimensions().map((dimension): [string, (user: any, f: ReportFilters) => Promise<unknown>] => ["cohort_funnel_progression", (user, f) => reports.getCohortReportForTenant(user, "month", dimension, f)]),
      ["data_quality", (user, f) => reports.getDataQualityReportForTenant(user, undefined, f)],
      ["next_best_action_performance", (user, f) => reports.getNextBestActionPerformanceReportForTenant(user, f)],
      ["journey_performance", (user, f) => reports.getJourneyPerformanceReportForTenant(user, f)],
      ["marketing_attribution_summary", (user, f) => reports.getMarketingAttributionSummaryReportForTenant(user, "LINEAR", undefined, f)],
      ["attribution_explorer", (user, f) => reports.getAttributionExplorerReportForTenant(user, "LINEAR", undefined, f)],
      ["sender_reputation", (user, f) => reports.getSenderReputationReportForTenant(user, 30, f)],
      ["campaign_roi", (user, f) => reports.getCampaignRoiReportForTenant(user, f)],
      ["telephony_call_performance", (user, f) => reports.getTelephonyCallPerformanceReportForTenant(user, f)],
      ["case_analytics", (user, f) => reports.getCaseAnalyticsReportForTenant(user, f)],
    ];
    const problems: string[] = [];
    for (const [key, run] of every) for (const [who, user] of Object.entries({ admin, leader, manager, repC })) for (const applied of [NO_REPORT_FILTERS, all]) {
      const outcome = await run(user, applied).then((report: any) => (report.period ? "ok" : "no period"), (error) => String(error?.message ?? error));
      if (outcome !== (canSeeReport(user, key) ? "ok" : "REPORT_ACCESS_DENIED")) problems.push(`${key} for ${who}${applied === all ? " with filters" : ""}: ${outcome}`);
      checks++;
    }
    equal([...new Set(problems)], [], "every report runs for those who may open it and is refused to the others");

    // --- An import whose worker stopped resumes from its saved progress.
    const jobId = randomUUID();
    await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, rows, progress, attempts, "leaseExpiresAt", "updatedAt")
             values ($1, $2, $3, 'LEAD', 'smoke', $4, 'PROCESSING', $5, $6, 1, now() - interval '1 minute', now())`,
      [jobId, tenantId, admin.id, { fields: [{ source: "name", target: "name" }, { source: "email", target: "email" }], duplicateMode: "CREATE" },
        JSON.stringify([{ name: "Imported one", email: "one@smoke.invalid" }, { name: "Imported two", email: "two@smoke.invalid" }]),
        { next: 1, created: 1, updated: 0, skipped: 0, errors: [] }]);
    const finished: any = await processImportJob(jobId);
    equal([finished?.status, finished?.stats?.created, finished?.stats?.total], ["COMPLETED", 2, 2], "a stale import is taken over and finishes with the saved count plus the rest");
    equal(Number((await q(`select count(*) from "Lead" where "tenantId" = $1 and name like 'Imported %'`, [tenantId])).rows[0].count), 1, "only the rows after the saved progress were imported again");
    const live = randomUUID();
    await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, rows, attempts, "leaseExpiresAt", "updatedAt")
             values ($1, $2, $3, 'LEAD', 'smoke', '{}', 'PROCESSING', '[]', 1, now() + interval '4 minutes', now())`, [live, tenantId, admin.id]);
    equal(await processImportJob(live), null, "an import another run still holds is left alone");

    console.log(`report-scope-smoke: ${checks} checks passed`);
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
