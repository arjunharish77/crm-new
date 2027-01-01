import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { getTenantTodayRange } from "@/lib/server/date-format";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { query } from "@/lib/db/query";
import { canUseModule } from "@/lib/module-access";
import { listCallDispositionsForTenant } from "@/lib/server/dispositions";
import { listAgentAvailabilityForTenant } from "@/lib/server/agent-availability";
import { getCallQueueHealthForTenant } from "@/lib/server/call-queues";
import { waitingNow } from "@/lib/server/first-call/list";
import { closeDialledNumbers, closeLinkedColumns, contactLeadIds } from "@/lib/server/open-links";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { hidePhoneColumnsFor } from "@/lib/server/field-permissions";
import { hideContactsInText, maskLinkedColumns, maskLinkedLead, maskLinkedOpportunity } from "@/lib/server/record-privacy";
import { liveLead } from "@/lib/server/live-lead";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  role?: { permissions?: any } | string | null;
};

function hasCallCenterSupervisorAccess(user: TenantUser) {
  const rolePermissions = typeof user.role === "object" && user.role ? (user.role as any).permissions : null;
  return Boolean(user.isTenantAdmin || user.isPlatformAdmin || isTenantAdminPermissions(rolePermissions));
}

async function listCalls(tenantId: string, agentId: string | null, kind: "LIVE" | "MISSED_TODAY", limit: number) {
  // "Missed today" from the workspace's midnight, not the server's.
  const startOfToday = new Date((await getTenantTodayRange(tenantId)).start);
  const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000);

  const conditions = [`tcl."tenantId" = $1`];
  const values: unknown[] = [tenantId];
  if (kind === "LIVE") {
    // "Live" = not yet in any of TERMINAL_STATUSES from telephony-webhook.ts (duplicated
    // literal list rather than imported, matching this session's established precedent for
    // small self-contained constants), bounded to the last 4 hours so a call that never got a
    // terminal webhook event (a crashed/orphaned row) doesn't show as "live" forever.
    conditions.push(`tcl.status not in ('completed', 'missed', 'no-answer', 'failed', 'busy', 'voicemail')`);
    conditions.push(`tcl."startedAt" >= $${values.length + 1}`);
    values.push(fourHoursAgo.toISOString());
  } else {
    conditions.push(`tcl.status in ('missed', 'no-answer')`);
    conditions.push(`tcl."startedAt" >= $${values.length + 1}`);
    values.push(startOfToday.toISOString());
  }
  if (agentId) {
    conditions.push(`tcl."agentId" = $${values.length + 1}`);
    values.push(agentId);
  }
  values.push(limit);

  // Telephony references are UUIDs; core Lead/Opportunity ids are text. Cast the
  // reference rather than the indexed core id, which also supports non-UUID core ids.
  return query<any>(
    `select tcl.id, tcl.direction, tcl.status, tcl."fromNumber", tcl."toNumber", tcl."agentId", tcl."leadId", tcl."opportunityId",
            tcl."startedAt", l.name as "leadName", o.title as "opportunityTitle", o."opportunityTypeId"
     from "TelephonyCallLog" tcl
     left join "Lead" l on l.id = tcl."leadId"::text
     left join "Opportunity" o on o.id = tcl."opportunityId"::text
     where ${conditions.join(" and ")}
     order by tcl."startedAt" desc
     limit $${values.length}`,
    values,
  );
}

async function listCallbacksDue(tenantId: string, createdBy: string | null, limit: number) {
  const windowEnd = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const conditions = [`cd."tenantId" = $1`, `cd."callbackAt" is not null`, `cd."callbackAt" <= $2`, `(t.id is null or t.status != 'COMPLETED')`];
  const values: unknown[] = [tenantId, windowEnd.toISOString()];
  if (createdBy) {
    conditions.push(`cd."createdBy" = $${values.length + 1}`);
    values.push(createdBy);
  }
  values.push(limit);

  return query<any>(
    `select cd.id, cd."callbackAt", cd."nextAction", cd."leadId", cd."opportunityId", cd."createdBy", cd."taskId",
            l.name as "leadName", l.phone as "leadPhone", o.title as "opportunityTitle", o."opportunityTypeId"
     from "CallDisposition" cd
     left join "Task" t on t.id = cd."taskId"
     left join "Lead" l on l.id = cd."leadId"
     left join "Opportunity" o on o.id = cd."opportunityId"
     where ${conditions.join(" and ")}
     order by cd."callbackAt" asc
     limit $${values.length}`,
    values,
  );
}

async function listMyOpenLeads(tenantId: string, ownerId: string, limit: number) {
  return query<any>(
    `select id, name, phone, status, "updatedAt"
     from "Lead"
     where "tenantId" = $1 and "ownerId" = $2 and ${liveLead()}
       -- Open-category statuses only (tenant-configurable, UI/UX plan decision 6).
       and crm_lead_status_category("tenantId", status) = 'OPEN'
     order by "updatedAt" desc
     limit $3`,
    [tenantId, ownerId, limit],
  );
}

async function listMyOpenOpportunities(tenantId: string, ownerId: string, limit: number) {
  return query<any>(
    `select op.id, op.title, op.amount, op."updatedAt", sd.name as "stageName", op."opportunityTypeId"
     from "Opportunity" op
     left join "StageDefinition" sd on sd.id = op."stageId"
     where op."tenantId" = $1 and op."ownerId" = $2 and op."deletedAt" is null
       and coalesce(sd."isClosed", false) = false
     order by op."updatedAt" desc
     limit $3`,
    [tenantId, ownerId, limit],
  );
}

// Single aggregating read for the call center workspace page. "My" sections are scoped to the
// calling agent for every user; a supervisor (tenant/platform admin or an admin role,
// the same admin gate every other admin-config feature this session uses) additionally gets a
// "team" section -- tenant-wide live/missed calls, the existing agent availability roster, and
// tenant-wide recent dispositions and queue health.
export async function getCallCenterWorkspaceForTenant(user: TenantUser) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const isSupervisor = hasCallCenterSupervisorAccess(user);

  const [myLiveCalls, myMissedCallsToday, myCallbacksDue, myOpenLeads, myOpenOpportunities, myRecentDispositions] = await Promise.all([
    listCalls(tenantId, user.id, "LIVE", 20),
    listCalls(tenantId, user.id, "MISSED_TODAY", 20),
    listCallbacksDue(tenantId, user.id, 20),
    canUseModule(user as any, "leads", "read") ? listMyOpenLeads(tenantId, user.id, 5) : [],
    canUseModule(user as any, "opportunities", "read") ? listMyOpenOpportunities(tenantId, user.id, 5) : [],
    listCallDispositionsForTenant(user, { createdBy: user.id }),
  ]);

  // These lists are read straight from the tables: phone numbers are left out here for a user who
  // may not see them (hidden phone numbers); call-backs then go by record or call id.
  // Names and titles follow the same field rules (23 Dec 2026).
  // A record this person can't open isn't named (27 Dec 2026).
  // The number to call back is also the opportunity's own, for someone who can open that.
  const open = async <T extends Record<string, any>>(rows: T[]) => {
    const [closed, contacts] = await Promise.all([closeLinkedColumns(user as any, rows, { lead: ["leadName"], opportunity: ["opportunityTitle"] }), contactLeadIds(user as any, rows.map((row) => row.leadId))]);
    return closeDialledNumbers(user as any, closed.map((row) => ("leadPhone" in row && row.leadId && !contacts.has(String(row.leadId)) ? { ...row, leadPhone: null } : row)));
  };
  const names = <T extends Record<string, any>>(rows: T[]) => maskLinkedColumns(user as any, rows, { lead: { leadName: "name" }, opportunity: { opportunityTitle: "title" }, opportunityType: "opportunityTypeId" });
  const calls = <T extends Record<string, any>>(rows: T[]) => names(hidePhoneColumnsFor(user as any, rows));
  const callbacks = <T extends Record<string, any>>(rows: T[]) => names(hidePhoneColumnsFor(user as any, rows, ["leadPhone"])).map((row) => ({ ...row, nextAction: hideContactsInText(user as any, row.nextAction) }));

  let team = null;
  if (isSupervisor) {
    const [liveCalls, missedCallsToday, callbacksDue, agentAvailability, recentDispositions, queueHealth] = await Promise.all([
      listCalls(tenantId, null, "LIVE", 50),
      listCalls(tenantId, null, "MISSED_TODAY", 50),
      listCallbacksDue(tenantId, null, 50),
      listAgentAvailabilityForTenant(user),
      listCallDispositionsForTenant(user, {}),
      getCallQueueHealthForTenant(user),
    ]);
    team = { liveCalls: calls(await open(liveCalls)), missedCallsToday: calls(await open(missedCallsToday)), callbacksDue: callbacks(await open(callbacksDue)), agentAvailability, recentDispositions: recentDispositions.slice(0, 20), queueHealth };
  }

  return {
    isSupervisor,
    newLeadsWaiting: await waitingNow(user as never).catch(() => 0),
    myLiveCalls: calls(await open(myLiveCalls)),
    myMissedCallsToday: calls(await open(myMissedCallsToday)),
    myCallbacksDue: callbacks(await open(myCallbacksDue)),
    myOpenLeads: hidePhoneColumnsFor(user as any, myOpenLeads, ["phone"]).map((lead) => maskLinkedLead(user as any, lead)),
    myOpenOpportunities: myOpenOpportunities.map((opportunity) => maskLinkedOpportunity(user as any, opportunity)),
    myRecentDispositions: myRecentDispositions.slice(0, 20),
    team,
  };
}
