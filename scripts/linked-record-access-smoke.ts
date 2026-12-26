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
import { listCallDispositionsForTenant } from "../src/lib/server/dispositions";
import { assertTaskLinksAllowed } from "../src/lib/server/task-links";
import { createTaskForTenant, getTaskForTenant, listTasksForTenant, updateTaskForTenant } from "../src/lib/server/tasks";
import { createActivityForTenant, listActivitiesForTenant } from "../src/lib/repositories/activities-postgres";
import { searchTenantData } from "../src/lib/server/crm";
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
import { getOpportunityForTenant, listOpportunitiesForTenant } from "../src/lib/server/crm";
import { scopeInboundCallerContext } from "../src/lib/server/inbound-caller-context";
import { listPendingApprovalsForManager } from "../src/lib/server/next-best-action";
import { getRecordContactAddresses } from "../src/lib/server/record-contacts";
import { getRecordHistoryForUser } from "../src/lib/server/record-history";
import { getAgentPopupContextForTenant } from "../src/lib/server/telephony-settings";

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
    await rows(`update "Lead" set phone = '+919800011122' where id = $1`, [otherLead]);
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

    const tasksOf = async (user: any) => as(user, () => listTasksForTenant(user, {})) as Promise<any[]>;
    const repTasks = await tasksOf(rep);
    const byId = (list: any[], id: string) => list.find((row) => row.id === id);
    check(!names(repTasks) && byId(repTasks, given.id)?.lead === null && byId(repTasks, given.id)?.leadClosed === true && byId(repTasks, given.id)?.leadId === otherLead, "task list: a lead that isn't theirs is closed, not named");
    check(byId(repTasks, dealTask.id)?.opportunity === null && byId(repTasks, dealTask.id)?.opportunityClosed === true, "and an opportunity");
    check(!names(await as(rep, () => getTaskForTenant(rep, given.id))) && !names(await as(rep, () => updateTaskForTenant(rep, given.id, { priority: "HIGH" }))), "one task, and the answer to a change");
    check(byId(await tasksOf(everyone), given.id)?.lead?.name === "Other Lead", "someone who can open the lead sees its name");
    const closedTasks = await tasksOf(noLeads);
    check(closedTasks.length >= 2 && !names(closedTasks) && byId(closedTasks, given.id)?.leadClosed === true, "a role without leads: no names, the tasks stay");

    const activitiesOf = async (user: any, search?: string) => (await as(user, () => listActivitiesForTenant(user, 50, null, 1, search ? { search } as any : {}))) as any;
    const repActivities = (await activitiesOf(rep)).data;
    check(byId(repActivities, onDeal.id)?.leadClosed === true && byId(repActivities, onDeal.id)?.opportunity?.title === "Rep deal" && !names(repActivities), "activity list: their own opportunity named, the lead behind it not");
    check((await activitiesOf(rep, "Other Lead")).data.length === 0 && (await activitiesOf(everyone, "Other Lead")).data.length === 1, "searching activities by that name finds them only for someone who can open the lead");
    const closedActivities = (await activitiesOf(noLeads)).data;
    check(byId(closedActivities, onDeal.id) && !names(closedActivities) && byId(closedActivities, onDeal.id).opportunityClosed === true, "a role without leads and opportunities: neither is named");
    const linkRefused = async (user: any, link: any, label: string) => {
      await assert.rejects(() => as(user, () => createActivityForTenant(user, { typeId: actType, leadId: null, opportunityId: null, notes: "x", ...link })), /ACTIVITY_RECORD_NOT_ACCESSIBLE/, label);
      checks++;
    };
    await linkRefused(everyone, { leadId: foreignLead }, "an activity on another workspace's lead");
    await linkRefused(noLeads, { leadId: repLead }, "an activity on a lead by a role without leads");
    await linkRefused(rep, { leadId: otherLead }, "an activity on a lead they can't open");

    for (const user of [rep, noLeads]) check(!names(await as(user, () => searchTenantData(user, "Other Lead"))) && !names(await as(user, () => searchTenantData(user, "Chase"))), "search doesn't name it");
    for (const moduleName of ["TASKS", "ACTIVITIES", "OPPORTUNITIES"] as const) {
      const file = await as(rep, () => fetchExportRows(rep, moduleName, {}));
      check(file.length > 0 && !names(file), `${moduleName} file: not named`);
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
    const desk = await as(rep, () => getCallCenterWorkspaceForTenant(rep)) as any;
    check(desk.myMissedCallsToday.length === 1 && desk.myMissedCallsToday[0].leadClosed === true && !/Other Lead/.test(JSON.stringify(desk)), "call centre: their own call, the lead not named");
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

    // Side doors (security review, 27 Dec 2026): the same rule in the places that read a record through another one.
    const dealsOnly = await makeUser("deals-only", { recordAccess: "ALL", modules: { leads: "none", opportunities: "full", activities: "full", tasks: "full" } });
    for (const key of ["TELEPHONY", "AI_COPILOT", "NEXT_BEST_ACTION"]) await rows(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId, key]);

    const dealList = await as(dealsOnly, () => listOpportunitiesForTenant(dealsOnly, 50));
    check(JSON.stringify(dealList).includes("Rep deal") && !/Other Lead|9800011122/.test(JSON.stringify(dealList)), "opportunity list without leads: the opportunity, not whose it is");
    const oneDeal = await as(dealsOnly, () => getOpportunityForTenant(dealsOnly, repDeal));
    check(oneDeal && !/Other Lead|9800011122/.test(JSON.stringify(oneDeal)), "one opportunity without leads");
    check(/Other Lead/.test(JSON.stringify(await as(everyone, () => getOpportunityForTenant(everyone, repDeal)))), "and with leads it is named");
    const contact = await as(dealsOnly, () => getRecordContactAddresses(dealsOnly, "OPPORTUNITY", repDeal)).catch(() => null);
    check(!/9800011122|smoke\.invalid/.test(JSON.stringify(contact)), "no address to write to through an opportunity without leads");

    for (const user of [rep, dealsOnly]) {
      const pack = await as(user, () => buildRecordContextPack(user, "OPPORTUNITY", repDeal));
      check(!/Other Lead|9800011122/.test(JSON.stringify(pack)), "the AI assistant isn't given a closed lead with an opportunity");
    }

    check(!names(await as(dealsOnly, () => getAgentPopupContextForTenant(dealsOnly, { phoneNumber: "+919800011122" } as any))), "incoming call window without leads");
    const popup: any = { phoneNumber: "+919800011122", leadMatches: [{ id: otherLead, name: "Other Lead" }], opportunityMatches: [], partnerMatches: [], recentActivities: [], recentCalls: [] };
    check(!/Other Lead/.test(JSON.stringify(await as(dealsOnly, () => scopeInboundCallerContext(dealsOnly, popup)))), "a caller who can't be opened isn't named");
    check(/Other Lead/.test(JSON.stringify(await as(everyone, () => scopeInboundCallerContext(everyone, popup)))), "and is named for someone who can");

    const outcomeByRep = await makeOutcome(otherLead, rep.id, "asked for fees");
    const ownOutcomes = (await as(rep, () => listCallDispositionsForTenant(rep))) as any[];
    check(byId(ownOutcomes, outcomeByRep)?.notes === "asked for fees" && !names(ownOutcomes), "a call outcome stays with its author, the closed lead not named");

    const numbered = "Call\nFrom: +919800011122\nTo: +911100000000";
    const callActivity = await as(rep, () => createActivityForTenant(rep, { typeId: actType, opportunityId: repDeal, leadId: null, notes: "x" }));
    await rows(`update "Activity" set "leadId" = $2, notes = $3 where id = $1`, [callActivity.id, otherLead, numbered]);
    check(!names((await activitiesOf(rep)).data), "a call's activity: the closed lead's number isn't in the notes");
    const storedNotes = async (id: string) => (await q(`select notes, "leadId" from "Activity" where id = $1`, [id])).rows[0];
    const shownNotes = byId((await activitiesOf(rep)).data, callActivity.id).notes;
    await as(rep, () => updateActivityForTenant(rep, callActivity.id, { notes: shownNotes, leadId: otherLead } as any));
    check(/9800011122/.test((await storedNotes(callActivity.id)).notes) && (await storedNotes(callActivity.id)).leadId === otherLead, "saving it unchanged keeps the number and the link");
    await as(rep, () => updateActivityForTenant(rep, onDeal.id, { notes: "Met twice", leadId: otherLead } as any));
    check((await storedNotes(onDeal.id)).notes === "Met twice", "the author can still change their own notes when the form sends the same link back");
    await assert.rejects(() => as(rep, () => updateActivityForTenant(rep, onDeal.id, { leadId: foreignLead } as any)), /ACTIVITY_RECORD_NOT_ACCESSIBLE/); checks++;

    // The same with no lead on the activity itself, only the opportunity: how a message sent from one is kept.
    const dealOnly = await as(rep, () => createActivityForTenant(rep, { typeId: actType, opportunityId: repDeal, leadId: null, notes: numbered }));
    check(!names(dealOnly) && !names((await activitiesOf(rep)).data), "nor in one linked to the opportunity alone, or in the answer to making it");
    const editedOnce = await as(rep, () => updateActivityForTenant(rep, dealOnly.id, { notes: "Call\nasked for the fee list" } as any));
    check(/9800011122/.test((await storedNotes(dealOnly.id)).notes) && !names(editedOnce), "an edit keeps the number and doesn't answer with it");
    check((editedOnce as any).auditEvents?.length > 0 && /9800011122/.test(JSON.stringify((await activitiesOf(everyone)).data)), "(it is in the saved changes, for those who can open the lead)");
    for (const history of [await as(rep, () => getGovernanceHistoryForTenant(rep, "ACTIVITY", dealOnly.id)), await as(rep, () => getRecordFeedForUser(rep, "OPPORTUNITY", repDeal, { kind: "all" } as any)), await as(rep, () => listAuditLogPage(rep, { entityTypes: ["ACTIVITY"] }))]) check(JSON.stringify(history).includes("fee list") && !names(history), "nor in its saved changes, wherever they are read");
    check(!names(await as(rep, () => fetchExportRows(rep, "ACTIVITIES", {}))) && !names(await as(rep, () => buildRecordContextPack(rep, "OPPORTUNITY", repDeal))), "nor in a file, nor for the AI assistant");
    const found = await as(rep, () => searchTenantData(rep, "asked for the fee"));
    check(found.activities.length === 1 && !names(found), "nor in search");
    for (const term of ["9800011122", "00011122"]) {
      check((await activitiesOf(rep, term)).data.length === 0 && (await as(rep, () => searchTenantData(rep, term))).activities.length === 0, "searching for the number doesn't confirm it");
      const byNumber = [{ conditions: [{ field: "notes", operator: "contains", value: term }] }] as any;
      check(((await as(rep, () => listActivitiesForTenant(rep, 50, byNumber))) as any).data.length === 0 && ((await as(everyone, () => listActivitiesForTenant(everyone, 50, byNumber))) as any).data.length >= 2, "nor does a filter");
    }
    check((await activitiesOf(rep, "asked for the fee")).data.length === 1, "its other words are still found");
    // With notes, numbers or emails hidden as well, the rule isn't needed in the query, and must not break it.
    for (const fieldPermissions of [{ activities: { notes: "hidden" } }, { leads: { phone: "hidden" } }, { leads: { phone: "hidden", email: "hidden", name: "hidden" } }]) {
      const limited = { ...rep, role: { ...rep.role, permissions: { ...rep.role.permissions, fieldPermissions } } } as typeof rep;
      for (const operator of ["contains", "not_contains", "is_not_empty"]) for (const value of ["9800011122", "asked for the fee"]) {
        const list = (await as(limited, () => listActivitiesForTenant(limited, 50, [{ conditions: [{ field: "notes", operator, value }] }] as any))) as any;
        check(!names(list) && (value !== "9800011122" || operator !== "contains" || !list.data.length), `a filter on notes (${operator}) with ${JSON.stringify(fieldPermissions)}`);
      }
      for (const term of ["9800011122", "asked for the fee"]) check(!names((await activitiesOf(limited, term)).data) && !names(await as(limited, () => searchTenantData(limited, term))), "and a search");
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
    for (const user of [rep, dealsOnly]) check(!/Other Lead/.test(JSON.stringify(await as(user, () => getRecordHistoryForUser(user, "TASK", pointing.id, null)))), "a task's history doesn't name a closed lead");
    const ownLog = await as(rep, () => listAuditLogPage(rep, { userId: rep.id } as any));
    check(JSON.stringify(ownLog).includes(given.id) && !names(ownLog), "a person's own activity list doesn't name one either");

    const boss2 = await makeUser("nba-boss", { recordAccess: "ALL", modules: { leads: "none" } });
    await rows(`update "User" set "managerId" = $2 where id = $1`, [other.id, boss2.id]);
    await rows(`insert into "NextBestActionRecommendation" (id, "tenantId", "recordType", "recordId", "ownerId", "actionType", status) values ($1, $2, 'LEAD', $3, $4, 'CREATE_TASK', 'PENDING_APPROVAL')`, [randomUUID(), tenantId, otherLead, other.id]);
    const waitingApproval = await as(boss2, () => listPendingApprovalsForManager(boss2));
    check(waitingApproval.length === 1 && !names(waitingApproval), "a suggested next step waiting for approval doesn't name a closed lead");

    console.log(`linked-record-access-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (const id of [tenantId, otherTenantId]) {
      for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
