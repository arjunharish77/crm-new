import { query, queryOne } from "@/lib/db/query";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { loadAgentLimits } from "@/lib/server/agent-limits";
import { normalizeTeamTelephony, telephonyProviderKind, type TeamTelephony } from "@/lib/telephony-config";

const MAX_RECIPIENTS = 25;
const ACTIVE_USER_SQL = `u.status = 'ACTIVE' and u."deletedAt" is null`;

// Phones are compared by their digits, so +91 98765 43210 and 9876543210 are the same number.
function numberKey(value: unknown) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

const teamAssignmentOn = (config: Record<string, unknown>) => config.enableTeamAssignment === true;

// A team's members: whose primary team it is, plus its Settings > Teams member list (the same
// union the call queues use). Only active users of the workspace.
export async function teamMemberUserIds(tenantId: string, teamId: string): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `select u.id::text as id from "User" u
     where u."tenantId"::text = $1 and ${ACTIVE_USER_SQL}
       and (u."teamId"::text = $2
            or exists (select 1 from "TeamMember" tm where tm."userId" = u.id and tm."tenantId"::text = $1 and tm."teamId"::text = $2))
     order by u."createdAt" asc, u.id asc
     limit ${MAX_RECIPIENTS}`,
    [tenantId, teamId],
  );
  return rows.map((row) => String(row.id));
}

export function teamForInboundNumber(config: Record<string, unknown>, toNumber: string | null): TeamTelephony | null {
  if (!teamAssignmentOn(config) || !toNumber) return null;
  const key = numberKey(toNumber);
  if (!key) return null;
  return normalizeTeamTelephony(config.teamTelephony).find((team) => team.inboundNumber && numberKey(team.inboundNumber) === key) ?? null;
}

// The team whose numbers a user's calls use: their primary team first, then their other teams by
// name; only teams that have a number row. Null while team assignment is off.
export async function teamForUser(tenantId: string, config: Record<string, unknown>, userId: string): Promise<TeamTelephony | null> {
  if (!teamAssignmentOn(config)) return null;
  const rows = normalizeTeamTelephony(config.teamTelephony);
  if (!rows.length) return null;
  const teams = await query<{ teamId: string }>(
    `select "teamId" from (
       select u."teamId"::text as "teamId", 0 as rank, '' as name from "User" u
        where u.id::text = $1 and u."tenantId"::text = $2 and u."teamId" is not null
       union all
       select tm."teamId"::text, 1, coalesce(t.name, '') from "TeamMember" tm
        left join "Team" t on t.id = tm."teamId"
        where tm."userId"::text = $1 and tm."tenantId"::text = $2
     ) teams order by rank asc, name asc`,
    [userId, tenantId],
  );
  for (const team of teams) {
    const row = rows.find((candidate) => candidate.teamId === String(team.teamId));
    if (row) return row;
  }
  return null;
}

// The number a rep's call shows: their team's caller ID, else the workspace's.
export async function callerIdForUser(tenantId: string, config: Record<string, unknown>, userId: string): Promise<string> {
  const team = await teamForUser(tenantId, config, userId);
  return team?.callerId || String(config.outboundCallerId || config.inboundNumber || "");
}

export type PopupRecipients = { userIds: string[]; reason: "agent-mapping" | "team-number" | "lead-owner" | "queue-team" | "admins" };

async function activeTenantUserIds(tenantId: string, ids: string[]): Promise<string[]> {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return [];
  const rows = await query<{ id: string }>(
    `select u.id::text as id from "User" u where u."tenantId"::text = $1 and u.id::text = any($2::text[]) and ${ACTIVE_USER_SQL}`,
    [tenantId, wanted],
  );
  const found = new Set(rows.map((row) => String(row.id)));
  return wanted.filter((id) => found.has(id));
}

async function leadOwnerId(tenantId: string, leadId: string | null): Promise<string | null> {
  if (!leadId) return null;
  const lead = await queryOne<{ ownerId: string | null }>(`select "ownerId" from "Lead" where id::text = $1 and "tenantId"::text = $2 limit 1`, [leadId, tenantId]);
  return lead?.ownerId ? String(lead.ownerId) : null;
}

// Who the inbound-call popup goes to: the first rule that finds anyone. The phone system's own choice
// (a mapped agent) always stands. Where the CRM chooses, people inside their Agent capacity hours and
// limits come first; when nobody is, the same rules run again without them.
export async function resolveInboundPopupRecipients(
  tenantId: string,
  config: Record<string, unknown>,
  call: { agentUserId: string | null; leadId: string | null; toNumber: string | null },
): Promise<PopupRecipients> {
  const mapped = call.agentUserId ? await activeTenantUserIds(tenantId, [call.agentUserId]) : [];
  if (mapped.length) return { userIds: mapped, reason: "agent-mapping" };

  const owner = (await activeTenantUserIds(tenantId, [await leadOwnerId(tenantId, call.leadId)].filter((id): id is string => !!id)))[0] ?? null;
  const team = teamForInboundNumber(config, call.toNumber);
  const teamMembers = team ? await teamMemberUserIds(tenantId, team.teamId) : [];
  const queueTeamId = config.defaultCallQueueTeamId ? String(config.defaultCallQueueTeamId) : "";
  const queueMembers = queueTeamId ? await teamMemberUserIds(tenantId, queueTeamId) : [];

  const limits = await loadAgentLimits(tenantId, [...(owner ? [owner] : []), ...teamMembers, ...queueMembers]);
  const choose = (mayTake: (userId: string) => boolean): PopupRecipients | null => {
    const ownerTakes = owner && mayTake(owner) ? owner : null;
    if (ownerTakes && teamMembers.includes(ownerTakes)) return { userIds: [ownerTakes], reason: "team-number" };
    const onTeam = teamMembers.filter(mayTake);
    if (onTeam.length) return { userIds: onTeam, reason: "team-number" };
    if (ownerTakes) return { userIds: [ownerTakes], reason: "lead-owner" };
    const onQueue = queueMembers.filter(mayTake);
    return onQueue.length ? { userIds: onQueue, reason: "queue-team" } : null;
  };
  const chosen = choose((userId) => !limits.reasonFor(userId)) ?? choose(() => true);
  if (chosen) return chosen;

  const admins = await query<{ id: string }>(
    `select u.id::text as id from "User" u join "Role" r on r.id = u."roleId"
     where u."tenantId"::text = $1 and ${ACTIVE_USER_SQL} and ${TENANT_ADMIN_ROLE_SQL}
     order by u."createdAt" asc limit ${MAX_RECIPIENTS}`,
    [tenantId],
  );
  return { userIds: admins.map((row) => String(row.id)), reason: "admins" };
}

export function providerDisplayName(config: Record<string, unknown>): string {
  if (telephonyProviderKind(config.provider) === "plivo") return "Plivo";
  return String(config.customProviderName || "").trim() || "your phone system";
}

// The external popup address with the call's values filled in (escaped), https only.
export function externalPopupUrl(config: Record<string, unknown>, call: { callLogId: string; fromNumber: string; leadId: string | null }): string | null {
  if (config.useExternalAgentPopupUrl !== true) return null;
  const template = String(config.agentPopupUrl ?? "").trim();
  if (!template) return null;
  const values: Record<string, string> = { phone: call.fromNumber, "call.id": call.callLogId, "lead.id": call.leadId ?? "" };
  const url = template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name: string) => (name in values ? encodeURIComponent(values[name]) : match));
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}
