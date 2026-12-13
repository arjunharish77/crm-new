import { queryOne, execute } from "@/lib/db/query";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import { createActivityForTenant, ensureSystemActivityType } from "@/lib/repositories/activities-postgres";
import { createAuditLog } from "@/lib/server/crm";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { isTerminalCallStatus } from "@/lib/telephony-call-status";

type TenantUser = { id: string; tenantId: string | null; isTenantAdmin?: boolean; isPlatformAdmin?: boolean; role?: any };
export type CallLogView = { id: string; status: string; direction: string; fromNumber: string | null; toNumber: string | null; duration: number | null; leadId: string | null; opportunityId: string | null; activityId: string | null; startedAt: string; endedAt: string | null; terminal: boolean };

const COLUMNS = `id::text as id, status, direction, "fromNumber", "toNumber", duration, "leadId"::text as "leadId", "opportunityId"::text as "opportunityId", "activityId"::text as "activityId", "agentId", "callId", "startedAt", "endedAt"`;

function iso(value: unknown): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function view(row: any): CallLogView {
  return {
    id: row.id,
    status: row.status,
    direction: row.direction,
    fromNumber: row.fromNumber ?? null,
    toNumber: row.toNumber ?? null,
    duration: row.duration ?? null,
    leadId: row.leadId ?? null,
    opportunityId: row.opportunityId ?? null,
    activityId: row.activityId ?? null,
    startedAt: iso(row.startedAt) as string,
    endedAt: iso(row.endedAt),
    terminal: isTerminalCallStatus(row.status),
  };
}

async function loadAuthorizedCall(user: TenantUser, callLogId: string) {
  await assertTenantModule(user as any, "TELEPHONY");
  const row = await queryOne<any>(`select ${COLUMNS} from "TelephonyCallLog" where "tenantId" = $1 and id::text = $2 limit 1`, [user.tenantId, callLogId]);
  if (!row) throw new Error("CALL_LOG_NOT_FOUND");
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  let allowed = !!user.isTenantAdmin || !!user.isPlatformAdmin || isTenantAdminPermissions(permissions) || row.agentId === user.id;
  if (!allowed && row.leadId) allowed = !!(await getLeadForTenant(user as any, row.leadId).catch(() => null));
  if (!allowed && row.opportunityId) allowed = !!(await getOpportunityForTenant(user as any, row.opportunityId).catch(() => null));
  if (!allowed) {
    // The incoming-call popup is a notification carrying the call's id.
    allowed = !!(await queryOne(`select 1 as found from "Notification" where "tenantId" = $1 and "userId" = $2 and data->>'callLogId' = $3 limit 1`, [user.tenantId, user.id, callLogId]));
  }
  if (!allowed) throw new Error("FORBIDDEN");
  return row;
}

// One call, for the person who placed or took it, anyone who can open its record, an admin,
// or a user who was shown its incoming-call popup. Never the whole workspace's call list.
export async function getCallLogForUser(user: TenantUser, callLogId: string): Promise<CallLogView> {
  return view(await loadAuthorizedCall(user, callLogId));
}

// Link a call that matched no lead (an unknown caller) to the lead created or chosen for it, and
// log its Call activity on that lead's timeline, as a matched call would have had.
export async function linkCallLogToLead(user: TenantUser, callLogId: string, leadId: string): Promise<CallLogView> {
  const row = await loadAuthorizedCall(user, callLogId);
  const call = view(row);
  if (call.leadId === leadId) return call;
  if (call.leadId) throw new Error("CALL_ALREADY_LINKED");
  const lead = await getLeadForTenant(user as any, leadId);
  if (!lead) throw new Error("LEAD_NOT_FOUND");
  const linkedRows = await execute(`update "TelephonyCallLog" set "leadId" = $1 where id::text = $2 and "tenantId" = $3 and "leadId" is null`, [leadId, callLogId, user.tenantId]);
  if (linkedRows === 0) throw new Error("CALL_ALREADY_LINKED");
  if (!call.activityId && call.terminal) {
    // Same outcome and notes as the activity a matched call gets from the call-event handler.
    const activity = await createActivityForTenant(user as any, {
      typeId: await ensureSystemActivityType(user as any, "CALL"),
      leadId,
      outcome: call.status === "completed" ? "SUCCESS" : call.status,
      notes: [
        call.direction ? `Direction: ${call.direction}` : null,
        row.callId ? `Provider call ID: ${row.callId}` : null,
        call.fromNumber ? `From: ${call.fromNumber}` : null,
        call.toNumber ? `To: ${call.toNumber}` : null,
        row.agentId ? `Agent ID: ${row.agentId}` : null,
        call.startedAt ? `Started: ${call.startedAt}` : null,
        call.endedAt ? `Ended: ${call.endedAt}` : null,
        call.duration ? `Duration: ${call.duration}s` : null,
      ].filter(Boolean).join("\n"),
    }, { system: true });
    await execute(`update "TelephonyCallLog" set "activityId" = $1 where id::text = $2 and "tenantId" = $3 and "activityId" is null`, [activity.id, callLogId, user.tenantId]);
  }
  await createAuditLog(user as any, "UPDATE", "TELEPHONY_CALL_LOG", callLogId, { leadId: null }, { leadId }, null).catch(() => undefined);
  const updated = await queryOne<any>(`select ${COLUMNS} from "TelephonyCallLog" where "tenantId" = $1 and id::text = $2 limit 1`, [user.tenantId, callLogId]);
  return view(updated ?? { ...row, leadId });
}
