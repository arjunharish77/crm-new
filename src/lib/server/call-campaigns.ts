import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { randomUUID } from "crypto";
import { query, queryOne, execute, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { createAuditLog } from "@/lib/server/crm";
import { assertAudienceOpen } from "@/lib/server/campaign-audience-access";
import { forEachJourneyAudienceBatch } from "@/lib/server/marketing-journeys";
import { canOpenLinked } from "@/lib/server/open-links";
import { getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import { checkTelephonyComplianceForCall } from "@/lib/server/telephony-webhook";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { reportsTo } from "@/lib/server/reporting-line";
import { teamIdsOfUser } from "@/lib/server/team-lists";
import { CALL_SQL } from "@/lib/server/reports/calls/definitions";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  role?: { permissions?: any } | string | null;
};

const CAMPAIGN_COLUMNS = `id, name, description, module, "audienceType", "audienceConfig", "callScriptId", "dispositionGroupId", "assignedTeamId", "retryPolicy", "callbackPolicy", status, "dialledBy", "voiceBotId", "createdBy", "createdAt", "updatedAt"`;

export const CAMPAIGN_DIALLING_MESSAGES: Record<string, string> = {
  CAMPAIGN_DIALLER_LOCKED: "Pause the campaign to change who dials it.",
  CAMPAIGN_VOICE_BOT_OFF: "Voice bots aren't switched on for this workspace.",
  CAMPAIGN_BOT_REQUIRED: "Choose the voice bot that dials this campaign.",
  CAMPAIGN_BOT_NOT_LIVE: "The chosen voice bot isn't live. Make it live first, then start the campaign.",
  CAMPAIGN_DIALLED_BY_BOT: "A voice bot dials this campaign, so there are no calls to take here.",
  CAMPAIGN_AUDIENCE_REQUIRED: "Choose the list or saved view this campaign calls.",
  CAMPAIGN_AUDIENCE_EMPTY: "The new audience has nobody in it, so nothing was changed. Choose another audience, or pause the campaign to stop its calls.",
  CAMPAIGN_MODULE_LOCKED: "This campaign already has people in it, so its module can't be changed. Add a new campaign for the other module.",
};

// Who dials a campaign (voice bot plan wave F): people pull calls from the Call center, or a
// voice bot calls the members itself (voice-bot-calls.ts feeds them to its queue).
async function resolveDialling(tenantId: string, input: Record<string, unknown>, existing: { dialledBy: string; voiceBotId: string | null; status: string } | null, nextStatus: string) {
  const dialledBy = "dialledBy" in input ? (input.dialledBy === "BOT" ? "BOT" : "PEOPLE") : existing?.dialledBy ?? "PEOPLE";
  const voiceBotId = dialledBy === "BOT" ? String(("voiceBotId" in input ? input.voiceBotId : existing?.voiceBotId) ?? "") || null : null;
  if (existing && existing.status === "ACTIVE" && (dialledBy !== existing.dialledBy || voiceBotId !== (existing.voiceBotId ?? null))) throw new Error("CAMPAIGN_DIALLER_LOCKED");
  if (dialledBy === "BOT") {
    const { isModuleEnabledForTenant } = await import("@/lib/server/module-entitlements");
    if (!(await isModuleEnabledForTenant(tenantId, "VOICE_BOT"))) throw new Error("CAMPAIGN_VOICE_BOT_OFF");
    if (!voiceBotId) throw new Error("CAMPAIGN_BOT_REQUIRED");
    const bot = await queryOne<{ status: string }>(`select status from "VoiceBot" where "tenantId" = $1 and id = $2 and "archivedAt" is null`, [tenantId, voiceBotId]);
    if (!bot) throw new Error("CAMPAIGN_BOT_REQUIRED");
    if (nextStatus === "ACTIVE" && bot.status !== "LIVE") throw new Error("CAMPAIGN_BOT_NOT_LIVE");
  }
  return { dialledBy, voiceBotId };
}

// A bot-dialled campaign paused, completed or deleted: its calls still waiting are withdrawn and
// those members go back to pending, so resuming carries on where it stopped.
async function withdrawBotCampaignCalls(tenantId: string, campaignId: string) {
  const { executeAsSystem } = await import("@/lib/db/query");
  await executeAsSystem(
    `with withdrawn as (
       update "VoiceBotCall" c set status = 'CANCELLED', "blockedReason" = 'CAMPAIGN_STOPPED', "updatedAt" = now()
       from "CallCampaignMember" m
       where m."tenantId" = $1 and m."campaignId" = $2 and c."campaignMemberId" = m.id and c.status = 'QUEUED'
       returning m.id
     )
     update "CallCampaignMember" set status = 'PENDING', "updatedAt" = now() where id in (select id from withdrawn)`,
    [tenantId, campaignId],
  );
}

function hasCallCampaignAdminAccess(user: TenantUser) {
  const rolePermissions = typeof user.role === "object" && user.role ? (user.role as any).permissions : null;
  return Boolean(user.isTenantAdmin || user.isPlatformAdmin || isTenantAdminPermissions(rolePermissions));
}

async function getTeamForTenant(tenantId: string, teamId: string) {
  return queryOne<{ id: string; name: string; leadId: string | null }>(
    'select id, name, "leadId" from "Team" where "tenantId"::text = $1 and id::text = $2',
    [tenantId, teamId],
  );
}

// Same recordAccess-based supervisor check call-queues.ts uses -- there's no separate
// "telephony campaigns" permission module, so this reuses the existing recordAccess levels
// rather than inventing a new permission axis.
function isQueueSupervisor(user: TenantUser, team: { leadId?: string | null } | null) {
  const permissions = typeof user.role === "object" && user.role ? (user.role as any).permissions : null;
  if (permissions?.recordAccess === "ALL" || permissions?.recordAccess === "TEAM") return true;
  return !!team?.leadId && team.leadId === user.id;
}

async function isTeamMember(user: TenantUser, tenantId: string, teamId: string) {
  return (await teamIdsOfUser(tenantId, user.id)).has(String(teamId));
}

export async function listCallCampaignsForTenant(user: TenantUser) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const [campaigns, memberCounts] = await Promise.all([
    query<any>(`select ${CAMPAIGN_COLUMNS} from "CallCampaign" where "tenantId" = $1 order by "createdAt" desc`, [tenantId]),
    query<{ campaignId: string; status: string; count: number }>(
      `select "campaignId", status, count(*)::int as count from "CallCampaignMember" where "tenantId" = $1 group by "campaignId", status`,
      [tenantId],
    ),
  ]);
  const countsByCampaign = new Map<string, Record<string, number>>();
  for (const row of memberCounts) {
    const bucket = countsByCampaign.get(row.campaignId) ?? {};
    bucket[row.status] = row.count;
    countsByCampaign.set(row.campaignId, bucket);
  }
  return campaigns.map((campaign) => ({ ...campaign, memberCounts: countsByCampaign.get(campaign.id) ?? {} }));
}

// "My campaigns" on the Call center page (UI/UX plan §5.14): active campaigns this person can
// take calls from -- the same rule getNextCampaignCallForAgent enforces (no assigned team, or a
// member or supervisor of it) -- with how many calls are due now.
export async function listMyCallCampaigns(user: TenantUser) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const campaigns = await query<any>(
    `select c.id, c.name, c.description, c.module, c."assignedTeamId", t.name as "assignedTeamName", t."leadId" as "teamLeadId",
            (select count(*)::int from "CallCampaignMember" m
              where m."tenantId" = c."tenantId" and m."campaignId" = c.id
                and (m.status = 'PENDING' or (m.status = 'QUEUED' and m."nextEligibleAt" <= now()))) as "dueNow"
     from "CallCampaign" c
     left join "Team" t on t."tenantId"::text = c."tenantId" and t.id::text = c."assignedTeamId"::text
     where c."tenantId" = $1 and c.status = 'ACTIVE' and c."dialledBy" = 'PEOPLE'
     order by c.name`,
    [tenantId],
  );
  const ownTeams = await teamIdsOfUser(tenantId, user.id);
  return campaigns
    .filter((campaign) =>
      !campaign.assignedTeamId ||
      isQueueSupervisor(user, { leadId: campaign.teamLeadId }) ||
      ownTeams.has(String(campaign.assignedTeamId)))
    .map(({ teamLeadId: _teamLeadId, ...campaign }) => campaign);
}

export async function getCallCampaignForTenant(user: TenantUser, id: string) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const campaign = await queryOne<any>(`select ${CAMPAIGN_COLUMNS} from "CallCampaign" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  if (!campaign) throw new Error("CALL_CAMPAIGN_NOT_FOUND");
  return campaign;
}

export async function createCallCampaignForTenant(user: TenantUser, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  if (!hasCallCampaignAdminAccess(user)) throw new Error("FORBIDDEN");
  const name = String(input.name ?? "").trim();
  if (!name) throw new Error("NAME_REQUIRED");
  const campaignModule = input.module === "OPPORTUNITY" ? "OPPORTUNITY" : "LEAD";
  const audienceType = ["MANUAL", "LEAD_LIST", "SAVED_VIEW"].includes(String(input.audienceType)) ? String(input.audienceType) : "MANUAL";
  await assertAudienceOpen({ ...user, tenantId }, { ...((input.audienceConfig as Record<string, unknown> | null) ?? {}), type: audienceType });
  const dialling = await resolveDialling(tenantId, input, null, "DRAFT");
  const now = new Date().toISOString();
  const row = await queryOne<any>(
    `insert into "CallCampaign"
      (id, "tenantId", name, description, module, "audienceType", "audienceConfig", "callScriptId", "dispositionGroupId", "assignedTeamId", "retryPolicy", "callbackPolicy", status, "createdBy", "createdAt", "updatedAt", "dialledBy", "voiceBotId")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'DRAFT', $13, $14, $14, $15, $16)
     returning ${CAMPAIGN_COLUMNS}`,
    [
      randomUUID(),
      tenantId,
      name,
      input.description ? String(input.description) : null,
      campaignModule,
      audienceType,
      input.audienceConfig ?? {},
      input.callScriptId || null,
      input.dispositionGroupId || null,
      input.assignedTeamId || null,
      input.retryPolicy ?? { maxAttempts: 3, retryDelayMinutes: 60 },
      input.callbackPolicy ?? { pauseUntilCallback: true },
      user.id,
      now,
      dialling.dialledBy,
      dialling.voiceBotId,
    ],
  );
  await createAuditLog(user, "CREATE", "CALL_CAMPAIGN", row!.id, null, row, null).catch(() => undefined);
  return row;
}

type CampaignAudience = { module: "LEAD" | "OPPORTUNITY"; audienceType: "MANUAL" | "LEAD_LIST" | "SAVED_VIEW"; audienceConfig: Record<string, any> };

// Two audiences are the same when they choose the same people the same way.
function audienceKey(audience: CampaignAudience) {
  const config = audience.audienceConfig ?? {};
  const chosen = audience.audienceType === "LEAD_LIST" ? String(config.leadListId ?? "")
    : audience.audienceType === "SAVED_VIEW" ? String(config.savedViewId ?? "")
      : [...new Set((Array.isArray(config.recordIds) ? config.recordIds : []).map(String))].sort().join(",");
  return `${audience.module}|${audience.audienceType}|${chosen}`;
}

// The audience this update changes to and everyone in it, or null when it stays as it was. Read before
// anything is written, so an audience that can't be read, or has nobody in it, changes nothing.
async function changedAudience(user: TenantUser, tenantId: string, existing: CampaignAudience & { id: string }, input: Record<string, unknown>) {
  if (!("module" in input) && !("audienceType" in input) && !("audienceConfig" in input)) return null;
  const next: CampaignAudience = {
    module: input.module === "OPPORTUNITY" || input.module === "LEAD" ? input.module : existing.module,
    audienceType: ["MANUAL", "LEAD_LIST", "SAVED_VIEW"].includes(String(input.audienceType)) ? (input.audienceType as CampaignAudience["audienceType"]) : existing.audienceType,
    audienceConfig: input.audienceConfig && typeof input.audienceConfig === "object" ? (input.audienceConfig as Record<string, any>) : existing.audienceConfig ?? {},
  };
  if (audienceKey(next) === audienceKey(existing)) return null;
  if ((next.audienceType === "LEAD_LIST" && !next.audienceConfig.leadListId) || (next.audienceType === "SAVED_VIEW" && !next.audienceConfig.savedViewId)) throw new Error("CAMPAIGN_AUDIENCE_REQUIRED");
  await assertAudienceOpen({ ...user, tenantId }, { ...next.audienceConfig, type: next.audienceType });

  const members = await queryOne<{ people: number }>(`select count(*)::int as people from "CallCampaignMember" where "tenantId" = $1 and "campaignId" = $2`, [tenantId, existing.id]);
  const hasPeople = Number(members?.people ?? 0) > 0;
  if (hasPeople && next.module !== existing.module) throw new Error("CAMPAIGN_MODULE_LOCKED");
  const recordIds: string[] = [];
  await forEachJourneyAudienceBatch(user, next.module, next.audienceType, next.audienceConfig, async (ids) => { recordIds.push(...ids); });
  if (hasPeople && !recordIds.length) throw new Error("CAMPAIGN_AUDIENCE_EMPTY");
  return { ...next, recordIds };
}

const memberColumn = (campaignModule: string) => (campaignModule === "OPPORTUNITY" ? '"opportunityId"' : '"leadId"');

// Records already in the campaign are skipped (the unique index on campaign and record), and so is an
// id that isn't a live record of this workspace.
async function addMembers(tenantId: string, campaignId: string, campaignModule: string, recordIds: string[], client?: Queryable) {
  return execute(
    `insert into "CallCampaignMember" (id, "tenantId", "campaignId", ${memberColumn(campaignModule)}, status, "createdAt", "updatedAt")
     select gen_random_uuid()::text, $1, $2, r.id, 'PENDING', $4, $4
     from ${campaignModule === "OPPORTUNITY" ? '"Opportunity"' : '"Lead"'} r
     where r."tenantId" = $1 and r.id = any($3::text[]) and r."deletedAt" is null
     on conflict do nothing`,
    [tenantId, campaignId, recordIds, new Date().toISOString()],
    client,
  );
}

// The campaign's people follow its new audience (owner decision, 27 Dec 2026). Someone already called,
// or taken by an agent, stays with their result; someone nobody has called yet (PENDING, or waiting in a
// voice bot's queue) leaves when they aren't in the new audience; new people join.
async function moveMembersToAudience(tenantId: string, campaignId: string, audience: CampaignAudience & { recordIds: string[] }, client: Queryable) {
  const notInAudience = `not exists (select 1 from unnest($3::text[]) as a(id) where a.id = m.${memberColumn(audience.module)})`;
  const values = [tenantId, campaignId, audience.recordIds];
  await execute(
    `with withdrawn as (
       update "VoiceBotCall" c set status = 'CANCELLED', "blockedReason" = 'CAMPAIGN_STOPPED', "updatedAt" = now()
       from "CallCampaignMember" m
       where m."tenantId" = $1 and m."campaignId" = $2 and c."tenantId" = $1 and c."campaignMemberId" = m.id and c.status = 'QUEUED' and ${notInAudience}
       returning m.id
     )
     update "CallCampaignMember" set status = 'PENDING', "updatedAt" = now() where "tenantId" = $1 and id in (select id from withdrawn)`,
    values,
    client,
  );
  const left = await execute(`delete from "CallCampaignMember" m where m."tenantId" = $1 and m."campaignId" = $2 and m.status = 'PENDING' and ${notInAudience}`, values, client);
  return { joined: await addMembers(tenantId, campaignId, audience.module, audience.recordIds, client), left };
}

// The view may also be the campaign author's own: a colleague can start the campaign or add its people.
const assertAudienceStillOpen = (user: TenantUser, tenantId: string, campaign: CampaignAudience & { createdBy?: string | null }) =>
  assertAudienceOpen({ ...user, tenantId }, { ...(campaign.audienceConfig ?? {}), type: campaign.audienceType }, [campaign.createdBy]);

export async function updateCallCampaignForTenant(user: TenantUser, id: string, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  if (!hasCallCampaignAdminAccess(user)) throw new Error("FORBIDDEN");
  const existing = await queryOne<any>(`select ${CAMPAIGN_COLUMNS} from "CallCampaign" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  if (!existing) throw new Error("CALL_CAMPAIGN_NOT_FOUND");

  if ("status" in input && !["DRAFT", "ACTIVE", "PAUSED", "COMPLETED"].includes(String(input.status))) {
    throw new Error("INVALID_STATUS");
  }
  const nextStatus = "status" in input ? String(input.status) : existing.status;
  const dialling = await resolveDialling(tenantId, input, existing, nextStatus);
  const audience = await changedAudience(user, tenantId, existing, input);
  // Starting it. A paused campaign only carries on with the people it already has.
  if (!audience && existing.status === "DRAFT" && nextStatus === "ACTIVE") await assertAudienceStillOpen(user, tenantId, existing);

  const now = new Date().toISOString();
  const save = (client?: Queryable) => queryOne<any>(
    `update "CallCampaign"
     set name = $1, description = $2, "callScriptId" = $3, "dispositionGroupId" = $4, "assignedTeamId" = $5,
         "retryPolicy" = $6, "callbackPolicy" = $7, status = $8, "updatedAt" = $9, "dialledBy" = $12, "voiceBotId" = $13,
         module = $14, "audienceType" = $15, "audienceConfig" = $16
     where "tenantId" = $10 and id = $11
     returning ${CAMPAIGN_COLUMNS}`,
    [
      "name" in input ? String(input.name ?? "").trim() || existing.name : existing.name,
      "description" in input ? input.description || null : existing.description,
      "callScriptId" in input ? input.callScriptId || null : existing.callScriptId,
      "dispositionGroupId" in input ? input.dispositionGroupId || null : existing.dispositionGroupId,
      "assignedTeamId" in input ? input.assignedTeamId || null : existing.assignedTeamId,
      "retryPolicy" in input ? input.retryPolicy : existing.retryPolicy,
      "callbackPolicy" in input ? input.callbackPolicy : existing.callbackPolicy,
      "status" in input ? input.status : existing.status,
      now,
      tenantId,
      id,
      dialling.dialledBy,
      dialling.voiceBotId,
      (audience ?? existing).module,
      (audience ?? existing).audienceType,
      (audience ?? existing).audienceConfig ?? {},
    ],
    client,
  );
  const row = audience
    ? await withTransaction({ id: user.id, tenantId }, async (tx) => {
        const saved = await save(tx);
        return { ...saved, audienceChange: await moveMembersToAudience(tenantId, id, audience, tx) };
      })
    : await save();
  if (existing.dialledBy === "BOT" && existing.status === "ACTIVE" && nextStatus !== "ACTIVE") await withdrawBotCampaignCalls(tenantId, id);
  await createAuditLog(user, "UPDATE", "CALL_CAMPAIGN", id, existing, row, null).catch(() => undefined);
  return row;
}

export async function deleteCallCampaignForTenant(user: TenantUser, id: string) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  if (!hasCallCampaignAdminAccess(user)) throw new Error("FORBIDDEN");
  await withdrawBotCampaignCalls(tenantId, id);
  await execute(`delete from "CallCampaign" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  await createAuditLog(user, "DELETE", "CALL_CAMPAIGN", id, null, null, null).catch(() => undefined);
}

// Adds the campaign's configured audience (the journeys' MANUAL/LEAD_LIST/SAVED_VIEW resolution,
// all of it, a batch at a time; §8 #24: it took the first 500/1,000/5,000) as CallCampaignMember
// rows, skipping any already-a-member (the partial unique indexes on (campaignId, leadId)/
// (campaignId, opportunityId) make this an idempotent "top up the audience" operation, safe to
// call again after a SAVED_VIEW's live filter picks up new matches).
export async function addAudienceToCallCampaign(user: TenantUser, campaignId: string) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  if (!hasCallCampaignAdminAccess(user)) throw new Error("FORBIDDEN");
  const campaign = await queryOne<any>(`select ${CAMPAIGN_COLUMNS} from "CallCampaign" where "tenantId" = $1 and id = $2`, [tenantId, campaignId]);
  if (!campaign) throw new Error("CALL_CAMPAIGN_NOT_FOUND");
  await assertAudienceStillOpen(user, tenantId, campaign);

  let requested = 0;
  let added = 0;
  await forEachJourneyAudienceBatch(user, campaign.module, campaign.audienceType, campaign.audienceConfig ?? {}, async (recordIds) => {
    requested += recordIds.length;
    added += await addMembers(tenantId, campaignId, campaign.module, recordIds);
  });
  return { requested, added };
}

export async function getCallCampaignProgressForTenant(user: TenantUser, campaignId: string) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const rows = await query<{ status: string; count: number }>(
    `select status, count(*)::int as count from "CallCampaignMember" where "tenantId" = $1 and "campaignId" = $2 group by status`,
    [tenantId, campaignId],
  );
  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const row of rows) {
    byStatus[row.status] = row.count;
    total += row.count;
  }
  return { total, byStatus, completed: byStatus.COMPLETED ?? 0, exhausted: byStatus.EXHAUSTED ?? 0, doNotCall: byStatus.DO_NOT_CALL ?? 0 };
}

// Outcome analytics: joins each campaign member's linked Lead/Opportunity to its most recent
// CallDisposition logged since the campaign started, giving a real disposition breakdown --
// not just the member-status counts getCallCampaignProgressForTenant already reports.
export async function getCallCampaignAnalyticsForTenant(user: TenantUser, campaignId: string) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const campaign = await queryOne<any>(`select "createdAt", module from "CallCampaign" where "tenantId" = $1 and id = $2`, [tenantId, campaignId]);
  if (!campaign) throw new Error("CALL_CAMPAIGN_NOT_FOUND");

  const progress = await getCallCampaignProgressForTenant(user, campaignId);
  const attemptStats = await queryOne<{ avgAttempts: string; totalAttempts: string }>(
    `select coalesce(avg(attempts), 0) as "avgAttempts", coalesce(sum(attempts), 0) as "totalAttempts"
     from "CallCampaignMember" where "tenantId" = $1 and "campaignId" = $2`,
    [tenantId, campaignId],
  );

  // Reached: someone answered (owner decision, 27 Dec 2026). By the calls themselves, not the outcome an
  // agent saved: "No answer" is an outcome too. A person's call counts as connected by the same rule as
  // every call report; a voice bot's when its conversation took place (a machine answering doesn't).
  const reached = Number((await queryOne<{ reached: number }>(
    `select count(*)::int as reached from "CallCampaignMember" m
     where m."tenantId" = $1 and m."campaignId" = $2 and m.attempts > 0
       and (exists (select 1 from "TelephonyCallLog" c
                    where c."tenantId" = m."tenantId" and c.${memberColumn(campaign.module)}::text = m.${memberColumn(campaign.module)} and c."startedAt" >= m."createdAt"
                      and not ${CALL_SQL.incoming} and ${CALL_SQL.person} and ${CALL_SQL.connected})
         or exists (select 1 from "VoiceBotCall" f join "VoiceBotCall" b on b."tenantId" = f."tenantId" and coalesce(b."firstAttemptId", b.id) = f.id
                    where f."tenantId" = m."tenantId" and f."campaignMemberId" = m.id and b.status = 'COMPLETED'))`,
    [tenantId, campaignId],
  ))?.reached ?? 0);

  const dispositionBreakdown = await query<{ outcomeName: string; count: number }>(
    `select coalesce(o.name, 'Unknown') as "outcomeName", count(*)::int as count
     from "CallCampaignMember" m
     join "CallDisposition" cd on (cd."leadId" = m."leadId" and m."leadId" is not null)
                                or (cd."opportunityId" = m."opportunityId" and m."opportunityId" is not null)
     left join "DispositionOutcome" o on o.id = cd."dispositionOutcomeId"
     where m."tenantId" = $1 and m."campaignId" = $2 and cd."createdAt" >= $3
     group by o.name
     order by count desc`,
    [tenantId, campaignId, campaign.createdAt],
  );

  return {
    ...progress,
    reached,
    contactRate: progress.total > 0 ? Math.round((reached / progress.total) * 10000) / 100 : 0,
    avgAttempts: Math.round(Number(attemptStats?.avgAttempts ?? 0) * 100) / 100,
    dispositionBreakdown,
  };
}

// Pull model, same as call-queues.ts's claim pattern but with FOR UPDATE SKIP LOCKED for
// genuine multi-agent-safe concurrency (call-queues' simpler "claimedBy is null" WHERE guard
// was sufficient for that lower-contention case; a campaign being worked by several agents at
// once is a real concurrent-access scenario this pattern is built for). Skips over any
// candidate blocked by the same DND/consent/quiet-hours compliance check click-to-call already
// enforces (checkTelephonyComplianceForCall), marking it DO_NOT_CALL rather than serving a
// blocked number to an agent.
export async function getNextCampaignCallForAgent(user: TenantUser, campaignId: string) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const campaign = await queryOne<any>(`select ${CAMPAIGN_COLUMNS} from "CallCampaign" where "tenantId" = $1 and id = $2`, [tenantId, campaignId]);
  if (!campaign) throw new Error("CALL_CAMPAIGN_NOT_FOUND");
  if (campaign.status !== "ACTIVE") throw new Error("CAMPAIGN_NOT_ACTIVE");
  if (campaign.dialledBy === "BOT") throw new Error("CAMPAIGN_DIALLED_BY_BOT");

  if (!(await mayTakeCampaignCalls(user, tenantId, campaign.assignedTeamId ?? null))) throw new Error("FORBIDDEN");

  const maxAttempts = Number(campaign.retryPolicy?.maxAttempts ?? 3);
  const retryDelayMinutes = Number(campaign.retryPolicy?.retryDelayMinutes ?? 60);

  for (let attempt = 0; attempt < 5; attempt++) {
    const claimed = await queryOne<any>(
      `with candidate as (
         select id, status as "prevStatus", "assignedTo" as "prevAssignedTo", "lastAttemptAt" as "prevLastAttemptAt", "nextEligibleAt" as "prevNextEligibleAt"
         from "CallCampaignMember"
         where "tenantId" = $1 and "campaignId" = $2
           and (status = 'PENDING' or (status = 'QUEUED' and "nextEligibleAt" <= $3))
         order by attempts asc, "createdAt" asc
         limit 1
         for update skip locked
       )
       update "CallCampaignMember" m
       set status = 'QUEUED', attempts = m.attempts + 1, "assignedTo" = $4, "lastAttemptAt" = $3,
           "nextEligibleAt" = $3::timestamptz + ($5 || ' minutes')::interval, "updatedAt" = $3
       from candidate c
       where m.id = c.id
       returning m.*, c."prevStatus", c."prevAssignedTo", c."prevLastAttemptAt", c."prevNextEligibleAt"`,
      [tenantId, campaignId, new Date().toISOString(), user.id, retryDelayMinutes],
    );
    if (!claimed) return null;

    if (claimed.attempts > maxAttempts) {
      await execute(`update "CallCampaignMember" set status = 'EXHAUSTED', "updatedAt" = $1 where id = $2`, [new Date().toISOString(), claimed.id]);
      continue;
    }

    // A role without the module gets the member, not the record (27 Dec 2026).
    const mayOpen = await canOpenLinked(user as any, claimed.leadId ? "LEAD" : "OPPORTUNITY", claimed.leadId ?? claimed.opportunityId);
    const record = !mayOpen ? null : claimed.leadId ? await getLeadForTenant(user, claimed.leadId) : await getOpportunityForTenant(user, claimed.opportunityId);
    const phone = record?.phone;
    if (phone) {
      const compliance = await checkTelephonyComplianceForCall(tenantId, phone, {
        entityType: claimed.leadId ? "LEAD" : "OPPORTUNITY",
        entityId: claimed.leadId ?? claimed.opportunityId,
      });
      if (!compliance.allowed && compliance.reason === "QUIET_HOURS") {
        // Not the member's fault and not permanent: undo the claim and report nothing to call now.
        await execute(
          `update "CallCampaignMember"
           set status = $1, attempts = attempts - 1, "assignedTo" = $2, "lastAttemptAt" = $3, "nextEligibleAt" = $4, "updatedAt" = $5
           where id = $6`,
          [claimed.prevStatus ?? "PENDING", claimed.prevAssignedTo ?? null, claimed.prevLastAttemptAt ?? null, claimed.prevNextEligibleAt ?? null, new Date().toISOString(), claimed.id],
        );
        return null;
      }
      if (!compliance.allowed) {
        await execute(`update "CallCampaignMember" set status = 'DO_NOT_CALL', "updatedAt" = $1 where id = $2`, [new Date().toISOString(), claimed.id]);
        continue;
      }
    }

    return { member: claimed, record };
  }
  return null;
}

// Who may log the outcome of a campaign member (owner decision 8, 25 Dec 2026). Before, the request was
// checked only by workspace, so anyone with Telephony could close a member that was with someone else.
//   - a workspace admin: always;
//   - the agent the member is assigned to (the person who took the call with "Get next call");
//   - that agent's managers: anyone above them in the reporting line, as record access defines it
//     (reportsTo: not a partner login, not an installed app);
//   - a member nobody has taken yet: whoever may take calls from the campaign, the rule
//     getNextCampaignCallForAgent applies (no team on the campaign: anyone with Telephony, as before).
export function campaignMemberOutcomeAllowed(facts: { isAdmin: boolean; assignedTo: string | null; userId: string; managesAssignee: boolean; mayTakeCampaignCalls: boolean }): boolean {
  if (facts.isAdmin) return true;
  if (!facts.assignedTo) return facts.mayTakeCampaignCalls;
  return facts.assignedTo === facts.userId || facts.managesAssignee;
}

export const CAMPAIGN_MEMBER_MESSAGES: Record<string, string> = {
  CALL_CAMPAIGN_MEMBER_NOT_FOUND: "This campaign call wasn't found.",
  CALL_CAMPAIGN_MEMBER_FORBIDDEN: "This campaign call is with someone else, so you can't log its outcome. Only they, their manager or an admin can.",
  CALL_CAMPAIGN_MEMBER_OTHER_RECORD: "This campaign call is for a different lead or opportunity, so its outcome can't be saved here.",
};

export async function mayTakeCampaignCalls(user: TenantUser, tenantId: string, assignedTeamId: string | null) {
  if (!assignedTeamId) return true;
  const team = await getTeamForTenant(tenantId, assignedTeamId);
  return isQueueSupervisor(user, team) || (await isTeamMember(user, tenantId, assignedTeamId));
}

/** Throws CALL_CAMPAIGN_MEMBER_NOT_FOUND (also for another workspace's member) or CALL_CAMPAIGN_MEMBER_FORBIDDEN. */
export async function assertCanLogCampaignMemberOutcome(user: TenantUser, memberId: string) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const member = await queryOne<{ id: string; campaignId: string; assignedTo: string | null; assignedTeamId: string | null; leadId: string | null; opportunityId: string | null }>(
    `select m.id, m."campaignId", m."assignedTo", c."assignedTeamId", m."leadId", m."opportunityId"
     from "CallCampaignMember" m join "CallCampaign" c on c."tenantId" = m."tenantId" and c.id = m."campaignId"
     where m."tenantId" = $1 and m.id = $2`,
    [tenantId, String(memberId)],
  );
  if (!member) throw new Error("CALL_CAMPAIGN_MEMBER_NOT_FOUND");
  const isAdmin = hasCallCampaignAdminAccess(user);
  const assignedTo = member.assignedTo ? String(member.assignedTo) : null;
  const mine = assignedTo === user.id;
  const allowed = campaignMemberOutcomeAllowed({
    isAdmin,
    assignedTo,
    userId: user.id,
    managesAssignee: !isAdmin && !!assignedTo && !mine ? await reportsTo(user, assignedTo) : false,
    mayTakeCampaignCalls: !isAdmin && !assignedTo ? await mayTakeCampaignCalls(user, tenantId, member.assignedTeamId) : false,
  });
  if (!allowed) throw new Error("CALL_CAMPAIGN_MEMBER_FORBIDDEN");
  return member;
}

export async function recordCallCampaignAttemptOutcome(
  user: TenantUser,
  memberId: string,
  outcome: { callbackAt?: string | null; disposed: boolean },
) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  // Checked here as well as before the outcome is saved (dispositions.ts), so no caller can skip it.
  await assertCanLogCampaignMemberOutcome(user, memberId);
  const now = new Date().toISOString();
  const status = outcome.callbackAt ? "CALLBACK_SCHEDULED" : "COMPLETED";
  await execute(
    `update "CallCampaignMember" set status = $1, "nextEligibleAt" = $2, "updatedAt" = $3 where "tenantId" = $4 and id = $5`,
    [status, outcome.callbackAt ?? null, now, tenantId, memberId],
  );
}
