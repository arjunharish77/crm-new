import { query } from "@/lib/db/query";
import { canUseModule } from "@/lib/module-access";
import { getCallLogForUser } from "@/lib/server/call-log-access";
import { listCallRecordingsForTenant } from "@/lib/server/call-recordings";
import { listCallDispositionsForTenant } from "@/lib/server/dispositions";
import type { McpCaller } from "@/lib/server/mcp/access";
import { canOpenRecord, proveRecord, type RecordType } from "@/lib/server/mcp/messages";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { isConnectedCall } from "@/lib/server/reports/calls/definitions";

// Phone calls for AI apps: when, how long, who called and what was logged about it. The recording, its link,
// its transcript and the provider's own data are never read here.

type User = McpCaller["user"];

export type CallOutcome = {
  outcome: string | null; subOutcome: string | null; notes: string | null; nextAction: string | null; callbackAt: Date | null; interestLevel: string | null; reasonLost: string | null; loggedAt: Date;
};
export type Call = {
  id: string; direction: string | null; status: string | null; duration: number | null; ringSeconds: number | null; startedAt: Date | string | null; endedAt: Date | string | null;
  agentId: string | null; agent: string | null; recorded: boolean; outcomes: CallOutcome[];
};

/** Names only: a person without one has none here, never their email address. */
async function namesOf(user: User, ids: Array<string | null>) {
  const rows = await query<{ id: string; name: string | null }>(`select id, nullif(btrim(name), '') as name from "User" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, [...new Set(ids.filter(Boolean))]]);
  return new Map(rows.map((row) => [row.id, row.name?.includes("@") ? null : row.name]));
}

/** What was logged about calls, by call. An outcome is an activity on the timeline, so it follows that module's level and field rules. */
async function outcomesByCall(user: User, filter: { leadId?: string; opportunityId?: string; callLogId?: string }) {
  if (!canUseModule(user as never, "activities", "read") || isFieldHidden(user as never, "activities", "outcome")) return new Map<string, CallOutcome[]>();
  const notesHidden = isFieldHidden(user as never, "activities", "notes");
  const rows = (await listCallDispositionsForTenant(user as never, filter)) as any[];
  const shaped = rows.filter((row) => row.callLogId).map((row) => [String(row.callLogId), {
    outcome: row.parentOutcomeName ?? row.outcomeName ?? null, subOutcome: row.parentOutcomeName ? row.outcomeName : null, notes: notesHidden ? null : row.notes, nextAction: notesHidden ? null : row.nextAction,
    callbackAt: row.callbackAt, interestLevel: row.interestLevel, reasonLost: notesHidden ? null : row.reasonLost, loggedAt: row.createdAt,
  } satisfies CallOutcome] as const);
  const result = new Map<string, CallOutcome[]>();
  for (const [call, outcome] of shaped) result.set(call, [...(result.get(call) ?? []), outcome]);
  return result;
}

/** The latest 100 calls of one record, newest first. */
export async function listRecordCalls(user: User, type: RecordType, recordId: string): Promise<Call[]> {
  // The CRM's own list looks at the record only; the role's level for that kind of record is checked here.
  await proveRecord(user, type, recordId);
  const link = type === "LEAD" ? { leadId: recordId } : { opportunityId: recordId };
  const [rows, outcomes] = await Promise.all([listCallRecordingsForTenant(user as never, link) as Promise<any[]>, outcomesByCall(user, link)]);
  const names = await namesOf(user, rows.map((row) => row.agentId));
  return rows.map((row) => ({
    id: String(row.id), direction: row.direction, status: row.status, duration: row.duration, ringSeconds: row.ringSeconds ?? null, startedAt: row.startedAt, endedAt: row.endedAt,
    agentId: row.agentId, agent: names.get(row.agentId) ?? null, recorded: !!row.hasRecording && !row.isExpired, outcomes: outcomes.get(String(row.id)) ?? [],
  }));
}

/**
 * One call, by the CRM's own rule for opening it, and only when a record it is linked to opens for this
 * person as well. A call that is missing, not theirs, or of a record they can't open reads the same.
 */
export async function readCall(user: User, id: string) {
  const missing = new Error("CALL_NOT_FOUND");
  const call = await getCallLogForUser(user as never, id).catch((error) => {
    throw error instanceof Error && ["FORBIDDEN", "CALL_LOG_NOT_FOUND"].includes(error.message) ? missing : error;
  });
  const [lead, opportunity] = await Promise.all([canOpenRecord(user, "LEAD", call.leadId), canOpenRecord(user, "OPPORTUNITY", call.opportunityId)]);
  if ((call.leadId || call.opportunityId) && !lead && !opportunity) throw missing;
  const [extra] = await query<{ agentId: string | null; recorded: boolean }>(
    `select "agentId", ("recordingUrl" is not null and ("recordingExpiresAt" is null or "recordingExpiresAt" > now())) as recorded from "TelephonyCallLog" where "tenantId" = $1 and id::text = $2`, [user.tenantId, call.id]);
  const agentId = extra?.agentId ?? null;
  const [names, outcomes] = await Promise.all([namesOf(user, [agentId]), outcomesByCall(user, { callLogId: call.id })]);
  return {
    call: { id: call.id, direction: call.direction, status: call.status, duration: call.duration, ringSeconds: call.ringSeconds ?? null, startedAt: call.startedAt, endedAt: call.endedAt, agentId, agent: agentId ? names.get(agentId) ?? null : null, recorded: !!extra?.recorded && isConnectedCall(call), outcomes: outcomes.get(call.id) ?? [] } satisfies Call,
    from: call.fromNumber, to: call.toNumber, leadId: lead ? call.leadId : null, opportunityId: opportunity ? call.opportunityId : null,
  };
}
