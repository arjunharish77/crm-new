/**
 * Local-only real-database check (26 Dec 2026, owner decision P2 of the MCP design): what a person may
 * see also decides what they may link to and read through a link.
 *   - call outcomes: only the person's own, their reports', and those on records they can open;
 *   - tasks: a lead, opportunity, activity, parent task, owner or queue they can't use is refused, and an
 *     unchanged link they already had is not;
 *   - lists, search, files, calls and reports: a linked record they can't open is not named (27 Dec 2026).
 * Two temporary tenants, removed afterwards. Run: tsx scripts/linked-record-access-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { listCallDispositionsForTenant, logCallDispositionForTenant } from "../src/lib/server/dispositions";
import { executeReportQueryForTenant } from "../src/lib/server/reporting-query";
import { assertTaskLinksAllowed } from "../src/lib/server/task-links";
import { createTaskForTenant, getTaskForTenant, listTasksForTenant, updateTaskForTenant } from "../src/lib/server/tasks";
import { createActivityForTenant, listActivitiesForTenant } from "../src/lib/repositories/activities-postgres";
import { buildClickToCallPayloadForTenant, searchTenantData } from "../src/lib/server/crm";
import { getCallLogForUser } from "../src/lib/server/call-log-access";
import { fetchExportRows } from "../src/lib/server/exports";
import { getCallRecordingForTenant, listCallRecordingsForTenant } from "../src/lib/server/call-recordings";
import { getCallCenterWorkspaceForTenant } from "../src/lib/server/call-center";
import { claimQueuedCall, listQueuedCallsForTeam, releaseQueuedCall } from "../src/lib/server/call-queues";
import { listCallReportRecords } from "../src/lib/server/reports/calls";
import { NO_CALL_FILTERS } from "../src/lib/server/reports/calls/query";
import { assertCaseLinksVisible } from "../src/lib/repositories/cases-postgres";
import { getGovernanceHistoryForTenant } from "../src/lib/server/crm";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { isActivityVisibleForTenant, updateActivityForTenant } from "../src/lib/repositories/activities-postgres";
import { buildRecordContextPack } from "../src/lib/server/ai-assistant";
import { listAuditLogPage } from "../src/lib/server/audit-log-list";
import { getOpportunityForTenant, listLeadsForTenant, listOpportunitiesForTenant, listOpportunitiesForTenantByType } from "../src/lib/server/crm";
import { scopeInboundCallerContext } from "../src/lib/server/inbound-caller-context";
import { listPendingApprovalsForManager } from "../src/lib/server/next-best-action";
import { getRecordContactAddresses } from "../src/lib/server/record-contacts";
import { getRecordHistoryForUser } from "../src/lib/server/record-history";
import { getAgentPopupContextForTenant } from "../src/lib/server/telephony-settings";
import { createApplication, getApplication, listApplications } from "../src/lib/repositories/applications-postgres";
import { getMoreReportForTenant } from "../src/lib/server/reports/more";
import { fetchTableExport } from "../src/lib/server/table-exports";
import { withTemporaryTenantRole } from "./lib/temporary-tenant-role";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refused = async (run: () => Promise<unknown>, label: string) => {
    await assert.rejects(run, (error: any) => String(error?.message).startsWith("TASK_LINK_NOT_ALLOWED:"), label);
    checks++;
  };
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  try {
    const objects: Record<string, string> = { [tenantId]: randomUUID(), [otherTenantId]: randomUUID() };
    for (const id of [tenantId, otherTenantId]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Linked record smoke', now())`, [id]);
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objects[id], id]);
    }
    const team = randomUUID();
    const foreignTeam = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'A'), ($3, $4, 'B')`, [team, tenantId, foreignTeam, otherTenantId]);
    const makeUser = async (label: string, permissions: Record<string, unknown>, tenant = tenantId, managerId: string | null = null) => {
      const id = randomUUID();
      const roleId = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Smoke ${label} ${roleId.slice(0, 6)}`, JSON.stringify(permissions)]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "managerId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, now())`,
        [id, tenant, `linked.${label}.${id.slice(0, 6)}@smoke.invalid`, `Smoke ${label}`, roleId, managerId]);
      return { id, tenantId: tenant, teamId: null, role: { permissions } } as any;
    };
    const manager = await makeUser("manager", { recordAccess: "OWN" });
    const rep = await makeUser("rep", { recordAccess: "OWN" }, tenantId, manager.id);
    const other = await makeUser("other", { recordAccess: "OWN" });
    const everyone = await makeUser("everyone", { recordAccess: "ALL" });
    const noLeads = await makeUser("no-leads", { recordAccess: "ALL", modules: { leads: "none", opportunities: "none" } });
    const foreign = await makeUser("foreign", { recordAccess: "ALL" }, otherTenantId);

    const makeLead = async (tenant: string, ownerId: string, name: string) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, "ownerId", status, "updatedAt") values ($1, $2, $6, $3, $4, $5, 'NEW', now())`, [id, tenant, name, `${id.slice(0, 8)}@smoke.invalid`, ownerId, objects[tenant]]);
      return id;
    };
    const repLead = await makeLead(tenantId, rep.id, "Rep Lead");
    const otherLead = await makeLead(tenantId, other.id, "Other Lead");
    const foreignLead = await makeLead(otherTenantId, foreign.id, "Foreign Lead");

    // Call outcomes.
    const group = randomUUID();
    const outcome = randomUUID();
    await q(`insert into "DispositionGroup" (id, "tenantId", name) values ($1, $2, 'Smoke')`, [group, tenantId]);
    await q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", name, category) values ($1, $2, $3, 'Interested', 'POSITIVE')`, [outcome, tenantId, group])
      .catch(() => q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", name) values ($1, $2, $3, 'Interested')`, [outcome, tenantId, group]));
    const makeOutcome = async (leadId: string | null, createdBy: string, notes: string) => {
      const id = randomUUID();
      await q(`insert into "CallDisposition" (id, "tenantId", "leadId", "dispositionOutcomeId", notes, "createdBy") values ($1, $2, $3, $4, $5, $6)`, [id, tenantId, leadId, outcome, notes, createdBy]);
      return id;
    };
    const onRep = await makeOutcome(repLead, rep.id, "rep note");
    const onOther = await makeOutcome(otherLead, other.id, "private note");
    const unlinked = await makeOutcome(null, other.id, "no lead");
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, run);
    const ids = async (user: any, filter = {}) => new Set((await as(user, () => listCallDispositionsForTenant(user, filter))).map((row: any) => row.id));
    const same = (set: Set<string>, expected: string[]) => set.size === expected.length && expected.every((id) => set.has(id));
    check(same(await ids(rep), [onRep]), "own access: only outcomes on their own records");
    check(same(await ids(rep, { leadId: otherLead }), []), "asking for a lead they can't open gives nothing");
    check(same(await ids(other), [onOther, unlinked]), "the author keeps their own, also without a lead");
    check(same(await ids(manager), [onRep]), "a manager sees their report's");
    check(same(await ids(everyone), [onRep, onOther, unlinked]), "all access: every outcome of the workspace");
    check(same(await ids(noLeads), []), "a role without leads and opportunities sees none");
    check(same(await ids(foreign), []), "another workspace sees none");

    // Tasks.
    const links = (user: any, input: any, existing?: any) => as(user, () => assertTaskLinksAllowed(user, input, existing));
    await links(rep, { leadId: repLead, ownerId: rep.id }); checks++;
    await refused(() => links(rep, { leadId: otherLead }), "a lead they can't open");
    await refused(() => links(everyone, { leadId: foreignLead }), "a lead of another workspace, even with all access");
    await refused(() => links(noLeads, { leadId: repLead }), "a lead when the role has no leads");
    await refused(() => links(rep, { opportunityId: randomUUID() }), "an opportunity that doesn't exist");
    await refused(() => links(rep, { activityId: randomUUID() }), "an activity that doesn't exist");
    await refused(() => links(everyone, { ownerId: foreign.id }), "an owner from another workspace");
    await refused(() => links(everyone, { escalateToUserId: foreign.id }), "escalation to another workspace");
    await refused(() => links(everyone, { queueId: foreignTeam }), "a queue of another workspace");
    await links(everyone, { queueId: team, ownerId: rep.id, leadId: otherLead }); checks++;
    const parent = await as(other, () => createTaskForTenant(other, { title: "Parent" }));
    await refused(() => links(rep, { parentTaskId: parent.id }), "a parent task they can't open");
    const given = await as(everyone, () => createTaskForTenant(everyone, { title: "Call them", ownerId: rep.id, leadId: otherLead }));
    const mine = await as(rep, () => getTaskForTenant(rep, given.id));
    check(mine && mine.leadId === otherLead, "a task given to someone stays readable with its link");
    await links(rep, { leadId: otherLead, title: "Same link" }, mine); checks++;
    await refused(() => links(rep, { leadId: foreignLead }, mine), "changing that link to one they can't open");
    await links(rep, { leadId: null }, mine); checks++;

    // Lists, search, files, calls and reports (27 Dec 2026): work given on a record that isn't theirs stays
    // theirs, and the record is not named; nor is any lead to a role without the Leads module.
    const rows = async (sql: string, args: unknown[]) => void (await q(sql, args));
    const [deals, acts, dealType, stage, actType] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await rows(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $3, 'opportunity', 'Opportunity', now()), ($2, $3, 'activity', 'Activity', now())`, [deals, acts, tenantId]);
    await rows(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [dealType, tenantId, deals]);
    await rows(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now())`, [stage, tenantId, dealType]);
    await rows(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Meeting', now())`, [actType, tenantId, acts]);
    await rows(`update "Lead" set phone = '+919800011122', company = 'Secret Company', source = 'Secret Source' where id = $1`, [otherLead]);
    const makeDeal = async (ownerId: string, leadId: string, title: string) => {
      const id = randomUUID();
      await rows(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now())`, [id, tenantId, deals, leadId, dealType, stage, title, ownerId]);
      return id;
    };
    const repDeal = await makeDeal(rep.id, otherLead, "Rep deal");
    const otherDeal = await makeDeal(other.id, otherLead, "Secret deal");
    const dealTask = await as(everyone, () => createTaskForTenant(everyone, { title: "Chase the deal", ownerId: rep.id, opportunityId: otherDeal }));
    const onDeal = await as(rep, () => createActivityForTenant(rep, { typeId: actType, opportunityId: repDeal, leadId: null, notes: "Met about fees" }));
    await rows(`update "Activity" set "leadId" = $2 where id = $1`, [onDeal.id, otherLead]);
    const secret = /Other Lead|Secret deal|9800011122/;
    const names = (value: unknown) => secret.test(JSON.stringify(value));
    // An opportunity has the student's name, phone and email as its own fields (owner decisions, 27 Dec 2026):
    // whoever can open it may have them, and still not the lead's page or its other fields.
    const told = (value: unknown) => new RegExp(`Secret (deal|Company|Source)|/leads/${otherLead}`).test(JSON.stringify(value));
    const knows = (value: unknown) => /Other Lead/.test(JSON.stringify(value));
    const numbered = (value: unknown) => /9800011122/.test(JSON.stringify(value));
    const farLead = await makeLead(tenantId, other.id, "Far Lead");
    await rows(`update "Lead" set phone = '+919800022233' where id = $1`, [farLead]);
    const far = (value: unknown) => /Far Lead|9800022233/.test(JSON.stringify(value));

    const tasksOf = async (user: any) => as(user, () => listTasksForTenant(user, {})) as Promise<any[]>;
    const repTasks = await tasksOf(rep);
    const byId = (list: any[], id: string) => list.find((row) => row.id === id);
    const farTask = await as(everyone, () => createTaskForTenant(everyone, { title: "Call the other one", ownerId: rep.id, leadId: farLead }));
    const farRow = byId(await tasksOf(rep), farTask.id);
    check(farRow?.leadClosed === true && !farRow.leadName && !far(farRow), "task list: a lead they have no opportunity of is closed, not named");
    check(!told(repTasks) && byId(repTasks, given.id)?.leadName === "Other Lead" && byId(repTasks, given.id)?.lead === null && byId(repTasks, given.id)?.leadClosed === true && byId(repTasks, given.id)?.leadId === otherLead, "one they have an opportunity of is named, and stays closed");
    check(byId(repTasks, dealTask.id)?.opportunity === null && byId(repTasks, dealTask.id)?.opportunityClosed === true, "and an opportunity");
    check(!told(await as(rep, () => getTaskForTenant(rep, given.id))) && !told(await as(rep, () => updateTaskForTenant(rep, given.id, { priority: "HIGH" }))) && !far(await as(rep, () => getTaskForTenant(rep, farTask.id))), "one task, and the answer to a change");
    check(byId(await tasksOf(everyone), given.id)?.lead?.name === "Other Lead", "someone who can open the lead sees its name");
    const closedTasks = await tasksOf(noLeads);
    check(closedTasks.length >= 2 && !names(closedTasks) && byId(closedTasks, given.id)?.leadClosed === true, "a role without leads: no names, the tasks stay");

    const activitiesOf = async (user: any, search?: string) => (await as(user, () => listActivitiesForTenant(user, 50, null, 1, search ? { search } as any : {}))) as any;
    const repActivities = (await activitiesOf(rep)).data;
    check(byId(repActivities, onDeal.id)?.leadClosed === true && byId(repActivities, onDeal.id)?.opportunity?.title === "Rep deal" && byId(repActivities, onDeal.id)?.leadName === "Other Lead" && !told(repActivities), "activity list: their own opportunity and its student named, the lead closed");
    for (const user of [rep, everyone]) check((await activitiesOf(user, "Other Lead")).data.length === 1, "searching activities by that name finds them");
    const closedActivities = (await activitiesOf(noLeads)).data;
    check(byId(closedActivities, onDeal.id) && !names(closedActivities) && byId(closedActivities, onDeal.id).opportunityClosed === true, "a role without leads and opportunities: neither is named");
    const linkRefused = async (user: any, link: any, label: string) => {
      await assert.rejects(() => as(user, () => createActivityForTenant(user, { typeId: actType, leadId: null, opportunityId: null, notes: "x", ...link })), /ACTIVITY_RECORD_NOT_ACCESSIBLE/, label);
      checks++;
    };
    await linkRefused(everyone, { leadId: foreignLead }, "an activity on another workspace's lead");
    await linkRefused(noLeads, { leadId: repLead }, "an activity on a lead by a role without leads");
    await linkRefused(rep, { leadId: otherLead }, "an activity on a lead they can't open");

    check(!names(await as(noLeads, () => searchTenantData(noLeads, "Other Lead"))) && !names(await as(noLeads, () => searchTenantData(noLeads, "Chase"))), "search doesn't name it without leads and opportunities");
    const repSearch = await as(rep, () => searchTenantData(rep, "Other Lead"));
    check(repSearch.leads.length === 0 && repSearch.opportunities.length === 1 && repSearch.opportunities[0].leadName === "Other Lead" && !told(repSearch), "search finds their opportunity by its student's name, not the lead");
    for (const term of ["Secret Company", "Far Lead"]) check(!(await as(rep, () => searchTenantData(rep, term))).opportunities.length, `nor by ${term}`);
    for (const moduleName of ["TASKS", "ACTIVITIES", "OPPORTUNITIES"] as const) {
      const file = await as(rep, () => fetchExportRows(rep, moduleName, {}));
      check(file.length > 0 && !told(file) && !far(file) && knows(file) && numbered(file) === (moduleName === "OPPORTUNITIES"), `${moduleName} file: the student of their opportunity named; an opportunity has its phone`);
      check(names(await as(everyone, () => fetchExportRows(everyone, moduleName, {}))), `${moduleName} file: named for someone who can open it`);
    }
    for (const moduleName of ["TASKS", "ACTIVITIES"] as const) check(!names(await as(noLeads, () => fetchExportRows(noLeads, moduleName, {}))), `${moduleName} file without leads`);

    // Calls: rep's own call on that lead, waiting in a queue rep is not part of.
    const callId = randomUUID();
    await rows(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, duration, "agentId", "leadId", "fromNumber", "toNumber", "recordingUrl", transcript, "queueId", "queueType", "queuedAt", "startedAt") values ($1, $2, 'plivo', $3, 'OUTBOUND', 'no-answer', 0, $4, $5, '+911140000000', '+919800011122', 'https://recordings.invalid/a.mp3', 'He said his secret word', $6, 'MISSED_CALLBACK', now(), now())`, [callId, tenantId, `smoke-${callId}`, rep.id, otherLead, team]);
    const recordings = (await as(other, () => listCallRecordingsForTenant(other, { leadId: otherLead }))) as any[];
    check(recordings.length === 1 && recordings[0].hasTranscript === true && !/secret word|recordings\.invalid/.test(JSON.stringify(recordings)), "recordings: whether there is a transcript, never its text or the link");
    for (const user of [rep, noLeads]) {
      await assert.rejects(() => as(user, () => listCallRecordingsForTenant(user, { leadId: otherLead })), /LEAD_NOT_FOUND/); checks++;
    }
    await assert.rejects(() => as(noLeads, () => getCallRecordingForTenant(noLeads, callId, "PLAY")), /FORBIDDEN/); checks++;
    // Nobody answered this call: the dialler's recording of the ringing isn't offered or opened.
    check(recordings[0].hasRecording === false, "recordings: an unanswered call has none to open");
    await assert.rejects(() => as(other, () => getCallRecordingForTenant(other, callId, "PLAY")), /RECORDING_NOT_AVAILABLE/); checks++;
    await rows(`update "TelephonyCallLog" set status = 'completed', duration = 42 where id = $1`, [callId]);
    const answered = await as(other, () => listCallRecordingsForTenant(other, { leadId: otherLead })) as any[];
    const opened = await as(other, () => getCallRecordingForTenant(other, callId, "PLAY"));
    check(answered[0].hasRecording === true && opened.recordingUrl === `/api/telephony/call-recordings/${callId}/media?action=PLAY`, "recordings: an answered call opens at the CRM's own address, never the dialler's");
    await rows(`update "TelephonyCallLog" set status = 'no-answer', duration = 0 where id = $1`, [callId]);
    const desk = await as(rep, () => getCallCenterWorkspaceForTenant(rep)) as any;
    check(desk.myMissedCallsToday.length === 1 && desk.myMissedCallsToday[0].leadClosed === true && desk.myMissedCallsToday[0].leadName === "Other Lead" && !told(desk), "call centre: their own call, named by their opportunity of that lead");
    const closedDesk = await as(noLeads, () => getCallCenterWorkspaceForTenant(noLeads)) as any;
    check(closedDesk.myOpenLeads.length === 0 && closedDesk.myOpenOpportunities.length === 0, "call centre without leads: no open leads or opportunities");
    const boss = { ...noLeads, hasReports: true };
    const waiting = await as(boss, () => listQueuedCallsForTeam(boss, team)) as any[];
    check(waiting.length === 1 && waiting[0].leadClosed === true && !/Other Lead|secret word/.test(JSON.stringify(waiting)), "a call queue: the lead not named");
    const claimed = await as(boss, () => claimQueuedCall(boss, callId));
    const released = await as(boss, () => releaseQueuedCall(boss, callId));
    check([claimed, released].every((row) => Object.keys(row).sort().join() === "claimedAt,claimedBy,id"), "taking a call answers with the claim, not the call");

    // Reports.
    const callLog = (user: any) => as(user, () => listCallReportRecords(user, "call_log", NO_CALL_FILTERS)) as Promise<any>;
    const allCalls = await callLog({ ...everyone, hasReports: true });
    check(/Other Lead/.test(JSON.stringify(allCalls)) && /9800011122/.test(JSON.stringify(allCalls)), "call log: named for someone who can open the lead");
    const closedCalls = await callLog(boss);
    check(closedCalls.rows.length === 1 && !names(closedCalls), "call log without leads: the call, not whose it was");

    const dealReader = { ...(await makeUser("deal-reader", { recordAccess: "ALL", modules: { leads: "none", opportunities: "full" } })), hasReports: true };
    const dealCalls = await callLog(dealReader);
    check(dealCalls.rows.length === 1 && numbered(dealCalls) && knows(dealCalls) && !told(dealCalls), "call log with opportunities only: the name and number of a lead with an opportunity of theirs, without a link");

    // Side doors (security review, 27 Dec 2026): the same rule in the places that read a record through another one.
    const dealsOnly = await makeUser("deals-only", { recordAccess: "ALL", modules: { leads: "none", opportunities: "full", activities: "full", tasks: "full" } });
    for (const key of ["TELEPHONY", "AI_COPILOT", "NEXT_BEST_ACTION"]) await rows(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId, key]);

    const dealList = await as(dealsOnly, () => listOpportunitiesForTenant(dealsOnly, 50));
    check(JSON.stringify(dealList).includes("Rep deal") && (dealList as any).data.every((row: any) => row.lead === null && row.leadName === "Other Lead") && !/Secret (Company|Source)/.test(JSON.stringify(dealList)) && numbered(dealList), "opportunity list without leads: the opportunity with its student's name and phone, and nothing else of the lead");
    for (const term of ["9800011122", "Other Lead"]) check(((await as(dealsOnly, () => listOpportunitiesForTenantByType(dealsOnly, 50, null, null, 1, { search: term }))) as any).data.length === 2, `searching opportunities for ${term} without leads`);
    check(((await as(dealsOnly, () => listOpportunitiesForTenantByType(dealsOnly, 50, null, null, 1, { search: "Secret Company" }))) as any).data.length === 0, "nor does a search confirm the lead's company");
    const byLeadName = (user: any, value: string) => as(user, () => listOpportunitiesForTenantByType(user, 50, null, [{ conditions: [{ field: "leadName", operator: "contains", value }] }] as any, 1)) as Promise<any>;
    check((await byLeadName(dealsOnly, "other lead")).data.length === 2 && (await byLeadName(dealsOnly, "Far")).data.length === 0, "and a filter on the lead's name");
    const oneDeal = await as(dealsOnly, () => getOpportunityForTenant(dealsOnly, repDeal));
    check(oneDeal && (oneDeal as any).leadName === "Other Lead" && oneDeal.lead === null && !told(oneDeal) && /9800011122/.test((oneDeal as any).phone) && /@smoke\.invalid$/.test((oneDeal as any).email), "one opportunity without leads: its own name, phone and email");
    const noName = { ...dealsOnly, role: { ...dealsOnly.role, permissions: { ...dealsOnly.role.permissions, fieldPermissions: { leads: { name: "hidden" } } } } };
    const namelessDeal = await as(noName, () => getOpportunityForTenant(noName, repDeal)) as any;
    check(namelessDeal.leadName === null && namelessDeal.leadNameHidden === true && !knows(namelessDeal), "the name stays hidden where the permission template hides it");
    for (const value of [await tasksOf(noName), await activitiesOf(noName), await as(noName, () => fetchExportRows(noName, "OPPORTUNITIES", {})), await as(noName, () => searchTenantData(noName, "Rep deal")), await as(noName, () => getRecordFeedForUser(noName, "OPPORTUNITY", repDeal, { kind: "all" } as any)), await as(noName, () => buildRecordContextPack(noName, "OPPORTUNITY", repDeal))]) check(!knows(value), "in every list, file, timeline and for the AI assistant");
    check((await activitiesOf(noName, "Other Lead")).data.length === 0 && ((await as(noName, () => listOpportunitiesForTenantByType(noName, 50, null, null, 1, { search: "Other Lead" }))) as any).data.length === 0 && !(await byLeadName(noName, "Other Lead").catch(() => null))?.data?.length, "and no search or filter confirms it");
    const noPhone = { ...dealsOnly, role: { ...dealsOnly.role, permissions: { ...dealsOnly.role.permissions, fieldPermissions: { leads: { phone: "hidden", email: "hidden" } } } } };
    const hiddenDeal = await as(noPhone, () => getOpportunityForTenant(noPhone, repDeal)) as any;
    check(hiddenDeal.phone === null && hiddenDeal.email === null && hiddenDeal.phoneHidden === true && hiddenDeal.emailHidden === true && !/9800011122|smoke\.invalid/.test(JSON.stringify(hiddenDeal)), "both stay hidden where the permission template hides them");
    check(!/9800011122|smoke\.invalid/.test(JSON.stringify(await as(noPhone, () => fetchExportRows(noPhone, "OPPORTUNITIES", {})))), "also in a file");
    check(((await as(noPhone, () => listOpportunitiesForTenantByType(noPhone, 50, null, null, 1, { search: "9800011122" }))) as any).data.length === 0, "and a search doesn't confirm them");
    check(/Other Lead/.test(JSON.stringify(await as(everyone, () => getOpportunityForTenant(everyone, repDeal)))), "and with leads it is named");
    const contact = await as(dealsOnly, () => getRecordContactAddresses(dealsOnly, "OPPORTUNITY", repDeal)).catch(() => null);
    check((contact as any)?.emails.length === 1 && /9800011122/.test((contact as any).phones[0]), "an opportunity can be written to without leads");
    check(await as(noPhone, () => getRecordContactAddresses(noPhone, "OPPORTUNITY", repDeal)).then((found) => !found.emails.length && !found.phones.length), "not at an address that is hidden from them");
    check(await as(noLeads, () => getRecordContactAddresses(noLeads, "OPPORTUNITY", repDeal)).catch((error) => error.message) === "RECORD_NOT_FOUND", "nor without opportunities");

    const direct = await as(dealsOnly, () => getRecordContactAddresses(dealsOnly, "LEAD", otherLead)).catch((error) => error.message);
    check(direct === "RECORD_NOT_FOUND", `nor with the lead's own id: ${JSON.stringify(direct)}`);

    // Calling from such an opportunity (27 Dec 2026): the server dials its number.
    check(oneDeal?.closedLead?.canBeCalled === true, "the opportunity says that its lead can be called");
    for (const user of [rep, dealsOnly]) {
      const placed = await as(user, () => buildClickToCallPayloadForTenant(user, { opportunityId: repDeal, execute: true })) as any;
      check(placed.callLogId && !/Secret (Company|Source)/.test(JSON.stringify(placed)), `called through the opportunity, the lead's other fields aren't told: ${JSON.stringify(placed)}`);
      const logged = (await q(`select "leadId"::text as "leadId", "opportunityId"::text as "opportunityId", "toNumber" from "TelephonyCallLog" where id = $1`, [placed.callLogId])).rows[0];
      check(logged.leadId === otherLead && logged.opportunityId === repDeal && /9800011122/.test(logged.toNumber), "logged on the lead and the opportunity, with the number that was dialled");
      const log = await as(user, () => getCallLogForUser(user, placed.callLogId)) as any;
      check(log.id === placed.callLogId && !log.numbersHidden && !told(log) && numbered(log), "the call itself has the number");
      await q(`update "TelephonyCallLog" set status = 'no-answer' where id = $1`, [placed.callLogId]);
      const link = (value: unknown) => JSON.stringify(value).includes(`/leads/${otherLead}`) || /Secret (Company|Source)/.test(JSON.stringify(value));
      check(!link(await as(user, () => getCallCenterWorkspaceForTenant(user))), "the call centre gives nothing more");
      const timeline = await as(user, () => getRecordFeedForUser(user, "OPPORTUNITY", repDeal, { kind: "all" } as any));
      check(!link(timeline), "nor does the opportunity's timeline: the lead's name without a link");
      check(JSON.stringify(timeline).includes('"label":"Lead: Other Lead","href":null'), "which names the student");
      const calledActivity = (await q(`select id from "Activity" where "leadId" = $1 and "createdBy" = $2 and notes like '%Provider call ID%' order by "createdAt" desc limit 1`, [otherLead, user.id])).rows[0].id as string;
      check(!link((await activitiesOf(user)).data) && !link(await as(user, () => getGovernanceHistoryForTenant(user, "ACTIVITY", calledActivity))), "nor in the call's activity or its saved changes");
      const again = await as(user, () => buildClickToCallPayloadForTenant(user, { callLogId: placed.callLogId, execute: false }));
      check(!link(again), "nor when it is called again from the call");
      await q(`delete from "TelephonyCallLog" where id = $1`, [placed.callLogId]);
    }
    await assert.rejects(() => as(noLeads, () => buildClickToCallPayloadForTenant(noLeads, { opportunityId: repDeal, execute: false })), /CALL_RECORD_DENIED/); checks++;

    // Calling a lead by its id (27 Dec 2026): only one they can open, or one of a running campaign they take calls for.
    const byLead = (user: any, input: Record<string, unknown> = {}) => as(user, () => buildClickToCallPayloadForTenant(user, { leadId: otherLead, execute: false, ...input }));
    const callRefused = async (user: any, input: Record<string, unknown>, label: string) => { await assert.rejects(() => byLead(user, input), /CALL_RECORD_DENIED/, label); checks++; };
    check((await byLead(everyone)).payload.phoneNumber === "+919800011122", "a lead they can open is called");
    for (const user of [rep, dealsOnly, noLeads]) {
      await callRefused(user, {}, "a lead they can't open isn't called by its id");
      await callRefused(user, { phoneNumber: "9000000001" }, "nor is a typed number logged on it");
    }
    check(!/Secret (Company|Source)/.test(JSON.stringify(await byLead(dealsOnly, { opportunityId: repDeal }))), "with the opportunity they can open it is called");
    await callRefused(dealsOnly, { leadId: repLead, opportunityId: repDeal }, "but not another lead named beside it");
    // An application, a task or an activity names its opportunity too, which may be closed to them: the lead is still called.
    const beside = await as(rep, () => buildClickToCallPayloadForTenant(rep, { leadId: repLead, opportunityId: otherDeal, phoneNumber: "9000000001", execute: false })) as any;
    check(beside.payload.leadId === repLead && !beside.payload.opportunityId && !names(beside), "their own lead is called when only the opportunity beside it is closed, and that opportunity is left out");
    await callRefused(rep, { leadId: undefined, opportunityId: otherDeal }, "an opportunity they can't open isn't called by itself");

    // The outcome of a call they were allowed to make can be saved (27 Dec 2026), and nothing about the closed lead is told.
    const logOutcome = (user: any, input: Record<string, unknown>) => as(user, () => logCallDispositionForTenant(user, { dispositionOutcomeId: outcome, ...input } as any)) as Promise<any>;
    const savedOn = async (id: string) => (await q(`select d."leadId", d."opportunityId", a."leadId" as "activityLead" from "CallDisposition" d left join "Activity" a on a.id = d."dispositionActivityId" where d.id = $1`, [id])).rows[0];
    const saved: string[] = [];
    const accepted = async (user: any, input: Record<string, unknown>, expected: Record<string, unknown>, label: string) => {
      const row = await logOutcome(user, input);
      saved.push(row.id);
      check(!told(row), `${label}: the answer tells nothing of the lead`);
      assert.deepEqual(await savedOn(row.id), expected, label); checks++;
    };
    await accepted(rep, { opportunityId: repDeal, leadId: otherLead }, { leadId: otherLead, opportunityId: repDeal, activityLead: otherLead }, "an outcome from their own opportunity on a colleague's lead");
    await accepted(rep, { callLogId: callId }, { leadId: otherLead, opportunityId: null, activityLead: otherLead }, "an outcome of their own call on that lead");
    await assert.rejects(() => logOutcome(rep, { leadId: otherLead }), /LEAD_NOT_FOUND/, "not on a lead by its id alone"); checks++;
    await assert.rejects(() => logOutcome(rep, { opportunityId: otherDeal }), /OPPORTUNITY_NOT_FOUND/, "nor on an opportunity"); checks++;
    await assert.rejects(() => logOutcome(rep, { opportunityId: repDeal, leadId: foreignLead }), /LEAD_NOT_FOUND/, "nor on another lead beside their opportunity"); checks++;

    // A report built from calls: an opportunity's own number is shown, without the lead's name.
    await rows(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'ADVANCED_REPORTING', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId]).catch(() => undefined);
    const dealCall = randomUUID();
    await rows(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, "agentId", "leadId", "opportunityId", "fromNumber", "toNumber", "startedAt") values ($1, $2, 'plivo', $3, 'OUTBOUND', 'completed', $4, $5, $6, '+911140000000', '+919800011122', now())`, [dealCall, tenantId, `smoke-${dealCall}`, rep.id, otherLead, repDeal]);
    const callsReport = (user: any, filters: any[] = []) => as(user, () => executeReportQueryForTenant(user, { root: "opportunity", fields: [{ object: "opportunity", field: "title" }, { object: "telephonyCall", field: "status" }, { object: "telephonyCall", field: "toNumber" }], filters } as any));
    const openReport = await callsReport(everyone);
    check(/9800011122/.test(JSON.stringify(openReport.rows)), "report on calls: the number for someone who can open the lead");
    const closedReport = await callsReport(rep);
    check(/Rep deal/.test(JSON.stringify(closedReport.rows)) && /completed/.test(JSON.stringify(closedReport.rows)) && numbered(closedReport.rows) && !told(closedReport.rows), "and for someone who can open the opportunity");
    const guess = [{ object: "telephonyCall", field: "toNumber", operator: "contains", value: "9800011122" }];
    check((await callsReport(rep, guess)).rows.length > 0 && (await callsReport(everyone, guess)).rows.length > 0, "and a filter on it finds the call");
    // A call kept with their opportunity but made to another lead, one they can't open: its number is neither shown nor confirmed by a filter.
    await rows(`update "TelephonyCallLog" set "leadId" = $2, "toNumber" = '+919800022233' where id = $1`, [dealCall, farLead]);
    const farGuess = [{ object: "telephonyCall", field: "toNumber", operator: "contains", value: "9800022233" }];
    check(far((await callsReport(everyone)).rows) && (await callsReport(rep)).rows.length > 0 && !far((await callsReport(rep)).rows), "report on calls: not the number of a lead they can't open");
    check((await callsReport(rep, farGuess)).rows.length === 0 && (await callsReport(everyone, farGuess)).rows.length > 0, "nor does a filter on the number confirm it");
    await q(`delete from "TelephonyCallLog" where id = $1`, [dealCall]);
    check((await byLead(rep, { callLogId: callId, phoneNumber: "9000000001" })).payload.leadId === otherLead, "calling back their own call on that lead");
    const [campaign, campaignTeam] = [randomUUID(), randomUUID()];
    await rows(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Callers')`, [campaignTeam, tenantId]);
    await rows(`insert into "CallCampaign" (id, "tenantId", name, module, "audienceType", "assignedTeamId", status) values ($1, $2, 'Smoke', 'LEAD', 'MANUAL', $3, 'ACTIVE')`, [campaign, tenantId, campaignTeam]);
    await rows(`insert into "CallCampaignMember" (id, "tenantId", "campaignId", "leadId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, campaign, otherLead]);
    await callRefused(rep, {}, "a campaign of a team they aren't in");
    await rows(`update "CallCampaign" set "assignedTeamId" = null where id = $1`, [campaign]);
    for (const user of [rep, noLeads]) {
      const placed = await byLead(user);
      check(placed.payload.leadId === otherLead && !names(placed), "a lead of a campaign they take calls for is called, its number not told by the campaign");
    }
    const memberId = (await q(`select id from "CallCampaignMember" where "campaignId" = $1`, [campaign])).rows[0].id as string;
    await rows(`update "CallCampaignMember" set "assignedTo" = $2 where id = $1`, [memberId, rep.id]);
    await accepted(rep, { campaignMemberId: memberId }, { leadId: otherLead, opportunityId: null, activityLead: otherLead }, "the outcome of a campaign call to a lead they can't open");
    await assert.rejects(() => logOutcome(rep, { campaignMemberId: memberId, leadId: repLead }), /CALL_CAMPAIGN_MEMBER_OTHER_RECORD/, "but not on another record"); checks++;
    // Not part of the checks after this.
    await q(`delete from "Activity" where id in (select "dispositionActivityId" from "CallDisposition" where id = any($1::text[]))`, [saved]);
    await q(`delete from "CallDisposition" where id = any($1::text[])`, [saved]);
    await callRefused(rep, { leadId: repDeal }, "only its own members");
    await rows(`update "CallCampaign" set status = 'PAUSED' where id = $1`, [campaign]);
    await callRefused(rep, {}, "not while the campaign is paused");
    await rows(`delete from "CallCampaign" where id = $1`, [campaign]);
    await q(`update "Lead" set "doNotCall" = true where id = $1`, [otherLead]);
    check((await as(dealsOnly, () => buildClickToCallPayloadForTenant(dealsOnly, { opportunityId: repDeal, execute: false })) as any).blockReason === "DO_NOT_CALL", "the lead's Do not Call counts");
    await q(`update "Lead" set "doNotCall" = false where id = $1`, [otherLead]);

    for (const user of [rep, dealsOnly]) {
      const pack = await as(user, () => buildRecordContextPack(user, "OPPORTUNITY", repDeal));
      check(!/Secret (Company|Source)/.test(JSON.stringify(pack)) && knows(pack) && numbered(pack), "the AI assistant isn't given a closed lead with an opportunity, only the opportunity's own fields");
    }

    const ringing = await as(dealsOnly, () => getAgentPopupContextForTenant(dealsOnly, { phoneNumber: "+919800011122" } as any));
    check(!/Secret (Company|Source)/.test(JSON.stringify(ringing)), "incoming call window without leads");
    const popup: any = { phoneNumber: "+919800011122", leadMatches: [{ id: otherLead, name: "Other Lead" }], opportunityMatches: [], partnerMatches: [], recentActivities: [], recentCalls: [] };
    check(!/Other Lead/.test(JSON.stringify(await as(dealsOnly, () => scopeInboundCallerContext(dealsOnly, popup)))), "a caller who can't be opened isn't named");
    const withDeal = await as(rep, () => scopeInboundCallerContext(rep, { ...popup, opportunityMatches: [{ id: repDeal, title: "Rep deal", leadId: otherLead }, { id: otherDeal, title: "Secret deal", leadId: otherLead }] }));
    check(withDeal.leadMatches.length === 0 && withDeal.opportunityMatches.length === 1 && (withDeal.opportunityMatches[0] as any).leadName === "Other Lead" && !told(withDeal), "one with an opportunity of theirs is named with it");
    check(/Other Lead/.test(JSON.stringify(await as(everyone, () => scopeInboundCallerContext(everyone, popup)))), "and is named for someone who can");

    const outcomeByRep = await makeOutcome(otherLead, rep.id, "asked for fees");
    const ownOutcomes = (await as(rep, () => listCallDispositionsForTenant(rep))) as any[];
    check(byId(ownOutcomes, outcomeByRep)?.notes === "asked for fees" && byId(ownOutcomes, outcomeByRep)?.leadName === "Other Lead" && !told(ownOutcomes), "a call outcome stays with its author, named by their opportunity of that lead");
    const farOutcome = await makeOutcome(farLead, rep.id, "asked too");
    check(!far(await as(rep, () => listCallDispositionsForTenant(rep))), "one on a lead they have no opportunity of isn't named");
    await q(`delete from "CallDisposition" where id = $1`, [farOutcome]);

    // The number of another closed lead, one without an opportunity of theirs, stays out of everything.
    const callNotes = "Call\nFrom: +919800022233\nTo: +911100000000";
    const callActivity = await as(rep, () => createActivityForTenant(rep, { typeId: actType, opportunityId: repDeal, leadId: null, notes: "x" }));
    await rows(`update "Activity" set "leadId" = $2, notes = $3 where id = $1`, [callActivity.id, farLead, callNotes]);
    check(!far((await activitiesOf(rep)).data), "a call's activity: the closed lead's number isn't in the notes");
    const storedNotes = async (id: string) => (await q(`select notes, "leadId" from "Activity" where id = $1`, [id])).rows[0];
    const shownNotes = byId((await activitiesOf(rep)).data, callActivity.id).notes;
    await as(rep, () => updateActivityForTenant(rep, callActivity.id, { notes: shownNotes, leadId: farLead } as any));
    check(/9800022233/.test((await storedNotes(callActivity.id)).notes) && (await storedNotes(callActivity.id)).leadId === farLead, "saving it unchanged keeps the number and the link");
    await as(rep, () => updateActivityForTenant(rep, onDeal.id, { notes: "Met twice", leadId: otherLead } as any));
    check((await storedNotes(onDeal.id)).notes === "Met twice", "the author can still change their own notes when the form sends the same link back");
    await assert.rejects(() => as(rep, () => updateActivityForTenant(rep, onDeal.id, { leadId: foreignLead } as any)), /ACTIVITY_RECORD_NOT_ACCESSIBLE/); checks++;

    // One linked to an opportunity of theirs shows the number: it is the opportunity's own.
    const dealOnly = await as(rep, () => createActivityForTenant(rep, { typeId: actType, opportunityId: repDeal, leadId: null, notes: callNotes.replace("9800022233", "9800011122") }));
    check(numbered(dealOnly) && !told(dealOnly) && (await activitiesOf(rep, "9800011122")).data.some((row: any) => row.id === dealOnly.id), "the number of their own opportunity is shown and found");
    await as(rep, () => updateActivityForTenant(rep, dealOnly.id, { notes: "Met on campus" } as any));

    const editedOnce = await as(rep, () => updateActivityForTenant(rep, callActivity.id, { notes: "Call\nasked for the fee list" } as any));
    check(/9800022233/.test((await storedNotes(callActivity.id)).notes) && !far(editedOnce), "an edit keeps the number and doesn't answer with it");
    check((editedOnce as any).auditEvents?.length > 0 && /9800022233/.test(JSON.stringify((await activitiesOf(everyone)).data)), "(it is in the saved changes, for those who can open the lead)");
    for (const history of [await as(rep, () => getGovernanceHistoryForTenant(rep, "ACTIVITY", callActivity.id)), await as(rep, () => getRecordFeedForUser(rep, "OPPORTUNITY", repDeal, { kind: "all" } as any)), await as(rep, () => listAuditLogPage(rep, { entityTypes: ["ACTIVITY"] }))]) check(JSON.stringify(history).includes("fee list") && !far(history) && !told(history), "nor in its saved changes, wherever they are read");
    check(!far(await as(rep, () => fetchExportRows(rep, "ACTIVITIES", {}))) && !far(await as(rep, () => buildRecordContextPack(rep, "OPPORTUNITY", repDeal))), "nor in a file, nor for the AI assistant");
    const found = await as(rep, () => searchTenantData(rep, "asked for the fee"));
    check(found.activities.length === 1 && !far(found), "nor in search");
    for (const term of ["9800022233", "00022233"]) {
      check((await activitiesOf(rep, term)).data.length === 0 && (await as(rep, () => searchTenantData(rep, term))).activities.length === 0, "searching for the number doesn't confirm it");
      const byNumber = [{ conditions: [{ field: "notes", operator: "contains", value: term }] }] as any;
      check(((await as(rep, () => listActivitiesForTenant(rep, 50, byNumber))) as any).data.length === 0 && ((await as(everyone, () => listActivitiesForTenant(everyone, 50, byNumber))) as any).data.length >= 1, "nor does a filter");
    }
    check((await activitiesOf(rep, "asked for the fee")).data.length === 1, "its other words are still found");
    // With notes, numbers or emails hidden as well, the rule isn't needed in the query, and must not break it.
    for (const fieldPermissions of [{ activities: { notes: "hidden" } }, { leads: { phone: "hidden" } }, { leads: { phone: "hidden", email: "hidden", name: "hidden" } }]) {
      const limited = { ...rep, role: { ...rep.role, permissions: { ...rep.role.permissions, fieldPermissions } } } as typeof rep;
      for (const operator of ["contains", "not_contains", "is_not_empty"]) for (const value of ["9800022233", "asked for the fee"]) {
        const list = (await as(limited, () => listActivitiesForTenant(limited, 50, [{ conditions: [{ field: "notes", operator, value }] }] as any))) as any;
        check(!far(list) && !told(list) && !(knows(list) && (fieldPermissions as any).leads?.name) && (value !== "9800022233" || operator !== "contains" || !list.data.length), `a filter on notes (${operator}) with ${JSON.stringify(fieldPermissions)}`);
      }
      for (const term of ["9800022233", "asked for the fee"]) check(!far((await activitiesOf(limited, term)).data) && !far(await as(limited, () => searchTenantData(limited, term))), "and a search");
    }
    await makeDeal(rep.id, repLead, "Own deal");
    await rows(`update "Lead" set phone = '+919700011133' where id = $1`, [repLead]);
    await as(rep, () => createActivityForTenant(rep, { typeId: actType, leadId: repLead, opportunityId: null, notes: "Call\nTo: +919700011133" }));
    check(/9700011133/.test(JSON.stringify((await activitiesOf(rep, "9700011133")).data)), "the number of their own lead is shown and found");
    for (const [user, link] of [[noLeads, { relatedLeadId: otherLead }], [rep, { relatedLeadId: otherLead }], [noLeads, { relatedOpportunityId: repDeal }]] as const) { await assert.rejects(() => as(user, () => assertCaseLinksVisible(user, link)), /CASE_LINK_NOT_ACCESSIBLE/, "a case can't be opened on a closed record"); checks++; }

    const closedNote = await as(other, () => createActivityForTenant(other, { typeId: actType, leadId: otherLead, opportunityId: null, notes: "private to the owner" }));
    const pointing = await as(rep, () => createTaskForTenant(rep, { title: "Look at this", ownerId: rep.id }));
    await rows(`update "Task" set "activityId" = $2 where id = $1`, [pointing.id, closedNote.id]);
    check(!(await as(rep, () => isActivityVisibleForTenant(rep, closedNote.id))) && !/private to the owner/.test(JSON.stringify(await as(rep, () => getTaskForTenant(rep, pointing.id)))), "a task doesn't show the notes of an activity that is closed to its owner");

    await as(everyone, () => updateTaskForTenant(everyone, pointing.id, { leadId: otherLead }));
    await as(rep, () => updateTaskForTenant(rep, given.id, { status: "COMPLETED" }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    for (const user of [rep, dealsOnly]) check(!told(await as(user, () => getRecordHistoryForUser(user, "TASK", pointing.id, null))), "a task's history doesn't link a closed lead");
    await as(everyone, () => updateTaskForTenant(everyone, pointing.id, { leadId: farLead }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    for (const user of [rep, dealsOnly]) check(!far(await as(user, () => getRecordHistoryForUser(user, "TASK", pointing.id, null))), "nor name one they have no opportunity of");
    const ownLog = await as(rep, () => listAuditLogPage(rep, { userId: rep.id } as any));
    check(JSON.stringify(ownLog).includes(given.id) && !told(ownLog) && !far(ownLog), "a person's own activity list doesn't name one either");

    const boss2 = await makeUser("nba-boss", { recordAccess: "ALL", modules: { leads: "none" } });
    await rows(`update "User" set "managerId" = $2 where id = $1`, [other.id, boss2.id]);
    await rows(`insert into "NextBestActionRecommendation" (id, "tenantId", "recordType", "recordId", "ownerId", "actionType", status) values ($1, $2, 'LEAD', $3, $4, 'CREATE_TASK', 'PENDING_APPROVAL')`, [randomUUID(), tenantId, otherLead, other.id]);
    const waitingApproval = await as(boss2, () => listPendingApprovalsForManager(boss2));
    check(waitingApproval.length === 1 && !names(waitingApproval), "a suggested next step waiting for approval doesn't name a closed lead");

    // Applications: one that is theirs, on a lead and an opportunity that aren't.
    await rows(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'PRODUCT_CATALOG', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId]);
    await rows(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, '{"advancedReporting": true}') on conflict ("tenantId") do update set "featureFlags" = excluded."featureFlags"`, [randomUUID(), tenantId]);
    const [catalog, university, program, firstStage] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await rows(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Catalog')`, [catalog, tenantId]);
    await rows(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, 'North')`, [university, tenantId, catalog]);
    await rows(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $2, $3, 'MBA')`, [program, tenantId, university]);
    await rows(`insert into "ApplicationStage" (id, "tenantId", "programId", name) values ($1, $2, $3, 'New')`, [firstStage, tenantId, program]);
    const apply = async (number: string, leadId: string, opportunityId: string | null, ownerId: string) => {
      const id = randomUUID();
      await rows(`insert into "Application" (id, "tenantId", "applicationNumber", "programId", "stageId", "leadId", "opportunityId", "ownerId") values ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, tenantId, number, program, firstStage, leadId, opportunityId, ownerId]);
      return id;
    };
    const closedApplication = await apply("APP-CLOSED", otherLead, otherDeal, rep.id);
    const ownApplication = await apply("APP-OWN", repLead, null, rep.id);
    // And one on a lead they have no opportunity of at all.
    const farApplication = await apply("APP-FAR", farLead, null, rep.id);
    const admissions = (user: any) => ({ ...user, role: { permissions: { ...user.role.permissions, modules: { ...user.role.permissions.modules, applications: { read: true, create: true } } } } });
    const applicationsOf = async (user: any, search = "") => (await as(user, () => listApplications(admissions(user), search, 1))) as any;
    const inFile = async (user: any, search = "") => (await as(user, () => fetchTableExport(admissions(user), { table: "APPLICATIONS", params: { search } }, "Asia/Kolkata"))).rows as any[];
    const inReport = async (user: any) => (await as(user, () => getMoreReportForTenant(admissions(user), "admissions_funnel"))).waiting as any[];
    const repApplications = (await applicationsOf(rep)).data;
    const closedRow = byId(repApplications, closedApplication);
    check(byId(repApplications, farApplication).applicantName === null && !far(repApplications), "applications list: the applicant of a closed lead isn't named");
    check(repApplications.length === 3 && !told(repApplications) && closedRow.applicantName === "Other Lead" && closedRow.leadClosed === true && closedRow.opportunityTitle === null && closedRow.opportunityClosed === true, "named where they have an opportunity of that lead, the lead and the other opportunity closed");
    check(byId(repApplications, ownApplication).applicantName === "Rep Lead" && !byId(repApplications, ownApplication).leadClosed, "an applicant they can open is named");
    const oneApplication = await as(rep, () => getApplication(admissions(rep), closedApplication)) as any;
    check(oneApplication.applicationNumber === "APP-CLOSED" && oneApplication.leadClosed === true && !told(oneApplication) && !far(await as(rep, () => getApplication(admissions(rep), farApplication))), "one application");
    check((await applicationsOf(rep, "Far Lead")).total === 0 && (await applicationsOf(rep, "Other Lead")).total === 1 && (await applicationsOf(rep, "Rep Lead")).total === 1 && (await applicationsOf(rep, "APP-CLOSED")).total === 1 && (await applicationsOf(everyone, "Other Lead")).total === 1, "the search finds an applicant only for someone who may have the name");
    const file = await inFile(rep);
    check(file.length === 3 && !told(file) && !far(file) && (await inFile(rep, "Far Lead")).length === 0 && far(await inFile(everyone)), "the applications file");
    const funnel = await inReport(rep);
    check(funnel.length === 3 && !told(funnel) && funnel.find((row) => row.number === "APP-FAR").applicant === "A lead you can't open" && funnel.find((row) => row.number === "APP-CLOSED").applicant === "Other Lead" && funnel.find((row) => row.number === "APP-OWN").applicant === "Rep Lead" && names(await inReport(everyone)), "the admissions report's longest waits");
    const seenApplications = (await applicationsOf(everyone)).data;
    check(byId(seenApplications, closedApplication).applicantName === "Other Lead" && byId(seenApplications, closedApplication).opportunityTitle === "Secret deal", "both are named for someone who can open them");
    const withoutLeads = (await applicationsOf(noLeads)).data;
    check(withoutLeads.length === 3 && withoutLeads.every((row: any) => row.leadClosed && !row.applicantName), "a role without leads: the applications, nobody named");
    const nameless = admissions({ ...rep, role: { permissions: { ...rep.role.permissions, fieldPermissions: { leads: { name: "hidden" } } } } });
    const created = await as(rep, () => createApplication(nameless, { leadId: repLead, programId: program, stageId: firstStage, requestKey: randomUUID() }));
    check(created.record.applicationNumber && !/Rep Lead/.test(JSON.stringify(created)), "the answer to a new application follows a hidden name");

    // Somebody whose name is empty reads "No name", never their email address (27 Dec 2026).
    await rows(`update "User" set name = ' ' where id = $1`, [other.id]);
    const ownedBy = async (list: () => Promise<any>) => { const found = await as(everyone, list); return ((found.data ?? found) as any[]).filter((row) => row.ownerId === other.id); };
    for (const owned of [await ownedBy(() => listOpportunitiesForTenant(everyone, 50)), await ownedBy(() => listLeadsForTenant(everyone, 1, 50))]) {
      check(owned.length > 0 && owned.every((row) => row.ownerName === "No name") && !JSON.stringify(owned).includes(`linked.other.`), "an owner without a name");
    }

    console.log(`linked-record-access-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (const id of [tenantId, otherTenantId]) {
      for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
  }
}

withTemporaryTenantRole(main)
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
