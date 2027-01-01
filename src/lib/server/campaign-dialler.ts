import { randomUUID } from "crypto";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import type { DiallerMode, PhoneSystem, RunAnswer, RunCall, RunMember, RunRequest, Skipped } from "@/lib/campaign-dialler";
import { writeAuditRow } from "@/lib/server/audit-write";
import { CAMPAIGN_DIALLING_MESSAGES, getCallCampaignForTenant, mayTakeCampaignCalls } from "@/lib/server/call-campaigns";
import { campaignMemberRecord, claimCampaignCall, markCampaignMember, releaseCampaignClaim, type CampaignClaim } from "@/lib/server/campaign-claims";
import type { TenantUser } from "@/lib/server/crm";
import { ASKED_SQL, ON_CALL_SQL } from "@/lib/server/first-call/people";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { checkTelephonyComplianceForCall } from "@/lib/server/telephony-webhook";
import { telephonyProviderKind } from "@/lib/telephony-config";
import { UserError } from "@/lib/user-error";

// The server's side of a run through a call campaign (docs/crm/FIRST_CONTACT_PLAN.md, decision 6). The page asks for one
// step at a time; every step looks again whether this agent may be given a call now, and the call goes through the same
// door as click-to-call. One run per agent: it is one row, and whoever starts in another window ends the run before it.

/** One row per agent among the request keys: "requestHash" is the run, empty when it has ended. */
const SOURCE = "campaign-dialler";
const STARTING_MS = 60_000;
/** A call whose outcome is missing is asked for again this long after its run ended. */
const OWED_MS = 12 * 3_600_000;

type Last = { claim: CampaignClaim; at: string; called: boolean; byHand: boolean; callLogId: string | null };
type RunRow = { run: string; campaignId: string; state: { starting?: string | null; last?: Last | null } };
type Campaign = { id: string; status: string; dialledBy: string; dialler: DiallerMode; assignedTeamId: string | null; retryPolicy: { maxAttempts?: number; retryDelayMinutes?: number } | null };
type Agent = { user: TenantUser; tenantId: string };

const ENDED = {
  PAUSED: "This campaign is paused, so the calls have stopped.", COMPLETED: "This campaign is finished, so the calls have stopped.", DRAFT: "This campaign hasn't been started yet.",
  GONE: "This campaign isn't there any more.", MANUAL: "This campaign's calls no longer start by themselves. Take them with Get next call.",
  ELSEWHERE: "You started calling in another window, so the calls stopped here.", NOBODY: "Nobody else is due for a call right now. People who weren't reached come back after the retry time.",
};
const WAIT = {
  OFFLINE: "You aren't Online, so no call starts. Set your calls status to Online at the top of the page.", ON_CALL: "You're on another call. The next one waits until it has ended.",
  ASKED: "You're being asked to make a first call. Answer that first.", BUSY: "A call is just being started for you.",
};
const NOT_CALLED: Record<string, string> = {
  SUPPRESSED: "The number is on the do-not-call list.", OPTED_OUT: "They don't want to be called.", DO_NOT_CALL: "The lead is marked Do not call.",
  PHONE_NUMBER_REQUIRED: "There is no phone number.", PLIVO_PHONE_INVALID: "The number can't be called.",
};
const QUIET = "Calls aren't allowed at this hour, so the calls have stopped. Start again when they are.";
const NO_AGENT_PHONE = "You have no phone number for calls yet. Ask an admin to add it.";
const NOT_STARTED = "The phone system didn't start the call.";
const PHONE_OFF = "The phone system is switched off, so nobody can be called. Ask an admin to switch it on.";

export async function phoneSystem(tenantId: string): Promise<PhoneSystem> {
  const row = await queryOne<{ provider: string | null; url: string | null; isActive: boolean }>(
    `select config->>'provider' as provider, config->>'clickToCallUrl' as url, "isActive" from "IntegrationSetting" where type = 'TELEPHONY' and "tenantId" = $1 limit 1`, [tenantId]);
  const kind = telephonyProviderKind(row?.provider);
  return !kind || (kind === "custom" && !row?.url?.trim()) ? "NONE" : row!.isActive ? "DIALS" : "OFF";
}

export async function phoneSystemForUser(user: TenantUser): Promise<PhoneSystem> {
  await assertTenantModule(user, "TELEPHONY");
  return phoneSystem(requireTenantId(user));
}

const readRun = async ({ user, tenantId }: Agent, tx: Queryable) =>
  queryOne<RunRow>(`select "requestHash" as run, "entityId" as "campaignId", "responseSnapshot" as state from "RequestIdempotencyKey" where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3 for update`, [tenantId, SOURCE, user.id], tx);
/** Kept even when the run has ended meanwhile: the call was made, and its outcome is still to come. */
const keep = ({ user, tenantId }: Agent, change: RunRow["state"], tx?: Queryable) =>
  execute(`update "RequestIdempotencyKey" set "responseSnapshot" = "responseSnapshot" || $4::jsonb where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3`, [tenantId, SOURCE, user.id, JSON.stringify(change)], tx);

type MemberRow = RunMember & { status: string; assignedTo: string | null };
/** The person of the run's last call, as long as nobody else has taken them and nothing was saved. */
async function stillTheirs({ user, tenantId }: Agent, last: Last, tx: Queryable): Promise<MemberRow | null> {
  const member = await queryOne<MemberRow>(`select id, "leadId", "opportunityId", attempts, status, "assignedTo" from "CallCampaignMember" where "tenantId" = $1 and id = $2`, [tenantId, last.claim.id], tx);
  return member && member.status === "QUEUED" && member.assignedTo === user.id && member.attempts === last.claim.attempts ? member : null;
}

type LogRow = { status: string; provider: string; over: boolean };
const callLog = (tenantId: string, id: string | null, tx?: Queryable) =>
  id ? queryOne<LogRow>(`select status, provider, not ("endedAt" is null and status in ('dialing', 'ringing', 'answered') and "startedAt" > now() - interval '30 minutes') as over from "TelephonyCallLog" where "tenantId" = $1 and id::text = $2`, [tenantId, id], tx) : null;

/** Why this agent can't be given a call right now, or null. */
async function inTheWay({ user, tenantId }: Agent, tx: Queryable): Promise<"OFFLINE" | "ON_CALL" | "ASKED" | null> {
  const row = await queryOne<{ status: string | null; onCall: boolean; asked: boolean }>(
    `select a.status, ${ON_CALL_SQL} as "onCall", ${ASKED_SQL} as asked from "User" u left join "AgentAvailability" a on a."tenantId" = u."tenantId" and a."userId" = u.id where u."tenantId" = $1 and u.id = $2`,
    [tenantId, user.id, ""], tx);
  return row?.status !== "ONLINE" ? "OFFLINE" : row.onCall ? "ON_CALL" : row.asked ? "ASKED" : null;
}

const plain = ({ id, leadId, opportunityId, attempts }: RunMember): RunMember => ({ id, leadId, opportunityId, attempts });
const hasOutcomes = async (tenantId: string) =>
  !!(await queryOne(`select 1 as found from "DispositionOutcome" o join "DispositionGroup" g on g."tenantId" = o."tenantId" and g.id = o."groupId" and g."isActive" where o."tenantId" = $1 and o."isActive" and o."parentOutcomeId" is null limit 1`, [tenantId]));

async function calling({ user, tenantId }: Agent, member: RunMember, last: Pick<Last, "callLogId" | "byHand">, record?: unknown): Promise<RunAnswer> {
  const [log, outcomes, known] = await Promise.all([callLog(tenantId, last.callLogId), hasOutcomes(tenantId), record === undefined ? campaignMemberRecord(user, member) : record]);
  const call: RunCall = { callLogId: last.callLogId, byHand: last.byHand, canSayOver: !!log && log.provider !== "plivo", outcomes };
  return { is: "CALLING", person: { member: plain(member), record: known }, call };
}

type Dialled = { is: "STARTED" | "BY_HAND"; callLogId: string | null } | { is: "NOT_THEM"; reason: string | null; words: string } | { is: "NOT_NOW"; words: string } | { is: "FAILED"; words: string };

/** One call through the door of click-to-call: do-not-call, quiet hours, access and hidden numbers are its business. Never throws. */
async function dial({ user, tenantId }: Agent, member: RunMember): Promise<Dialled> {
  try {
    const { buildClickToCallPayloadForTenant } = await import("@/lib/server/telephony-click-to-call");
    const result = await buildClickToCallPayloadForTenant(user, member.leadId ? { leadId: member.leadId } : { opportunityId: member.opportunityId });
    const callLogId = result.callLogId ? String(result.callLogId) : null;
    if (result.blocked) {
      const reason = String(result.blockReason);
      return reason === "QUIET_HOURS" ? { is: "NOT_NOW", words: QUIET } : reason === "TELEPHONY_NOT_ACTIVE" ? { is: "NOT_NOW", words: PHONE_OFF } : { is: "NOT_THEM", reason, words: NOT_CALLED[reason] ?? "They can't be called." };
    }
    if (!result.executed) return { is: "BY_HAND", callLogId };
    if (result.success) return { is: "STARTED", callLogId };
    const problem = String((result.providerResponse as { error?: unknown } | null)?.error ?? "");
    if (problem === "PLIVO_AGENT_NUMBER_MISSING") return { is: "NOT_NOW", words: NO_AGENT_PHONE };
    if (problem === "PLIVO_PHONE_INVALID") return { is: "NOT_THEM", reason: null, words: NOT_CALLED[problem] };
    logEvent("warn", "campaign_call_not_started", { tenantId, memberId: member.id, provider: result.provider, problem: problem.slice(0, 120) || "REFUSED" });
    return { is: "FAILED", words: NOT_STARTED };
  } catch (error) {
    if (error instanceof AccessDeniedError) return { is: "NOT_THEM", reason: null, words: "You can't call them." };
    // Called from the lead's page, say: like the others who can't be called now, they come back after the retry time.
    if (error instanceof UserError && error.code === "CALL_JUST_PLACED") return { is: "NOT_THEM", reason: null, words: "You called this number a moment ago." };
    if (error instanceof Error && error.message === "PHONE_NUMBER_REQUIRED") return { is: "NOT_THEM", reason: null, words: NOT_CALLED.PHONE_NUMBER_REQUIRED };
    logEvent("error", "campaign_call_failed", { tenantId, memberId: member.id, error: errorDetail(error) });
    return { is: "FAILED", words: NOT_STARTED };
  }
}

const claimOf = (member: CampaignClaim): CampaignClaim => ({ id: member.id, attempts: member.attempts, prevStatus: member.prevStatus, prevAssignedTo: member.prevAssignedTo, prevLastAttemptAt: member.prevLastAttemptAt, prevNextEligibleAt: member.prevNextEligibleAt });
const named = (record: { name?: string | null; leadName?: string | null; title?: string | null } | null) => record?.name || record?.leadName || record?.title || null;
const lastOf = (member: CampaignClaim, change: Partial<Last> = {}): Last => ({ claim: claimOf(member), at: new Date().toISOString(), called: false, byHand: false, callLogId: null, ...change });

/** The next person who can be called; in AUTO they are called at once. */
async function nextOne(agent: Agent, campaign: Campaign, mode: "AUTO" | "PREVIEW"): Promise<RunAnswer> {
  const { user, tenantId } = agent, skipped: Skipped[] = [];
  for (let turn = 0; turn < 5; turn++) {
    const claimed = await claimCampaignCall(user, tenantId, campaign);
    skipped.push(...claimed.blocked.map(({ name, reason }) => ({ name, words: NOT_CALLED[reason] ?? "They can't be called." })));
    if (!claimed.next) return claimed.why === "MORE" ? { is: "SKIPPED", skipped } : { is: "END", words: claimed.why === "QUIET_HOURS" ? QUIET : ENDED.NOBODY, skipped };
    const { member, record } = claimed.next, open = lastOf(member);
    if (mode === "PREVIEW") {
      await keep(agent, { last: open });
      return { is: "OPEN", person: { member: plain(member), record }, skipped };
    }
    const dialled = await dial(agent, member);
    if (dialled.is === "NOT_THEM") {
      // Everybody else who can't be called comes back after the retry time, as after "Skip to next".
      if (dialled.reason) await markCampaignMember(tenantId, member.id, "DO_NOT_CALL");
      skipped.push({ name: named(record), words: dialled.words });
      continue;
    }
    if (dialled.is === "NOT_NOW") { await releaseCampaignClaim(tenantId, member); return { is: "END", words: dialled.words, skipped }; }
    if (dialled.is === "FAILED") { await keep(agent, { last: null }); return { is: "FAILED", words: dialled.words, skipped }; }
    const last = lastOf(member, { called: true, byHand: dialled.is === "BY_HAND", callLogId: dialled.callLogId });
    await keep(agent, { last });
    return { ...(await calling(agent, member, last, record)), skipped };
  }
  return { is: "SKIPPED", skipped };
}

/** The agent pressed Call for the person whose details are open. */
async function callOpen(agent: Agent, last: Last, member: RunMember, phone: PhoneSystem): Promise<RunAnswer> {
  const { user, tenantId } = agent, record = await campaignMemberRecord(user, member);
  const number = record?.phone || record?.lead?.phone || null;
  // Switched off: click-to-call would refuse before it asks whether they may be called.
  const dialled: Dialled = phone === "OFF" ? await byHand(tenantId, member, number) : await dial(agent, member);
  if (dialled.is === "NOT_THEM") {
    if (dialled.reason) await markCampaignMember(tenantId, member.id, "DO_NOT_CALL");
    await keep(agent, { last: null });
    return { is: "SKIPPED", skipped: [{ name: named(record), words: dialled.words }] };
  }
  if (dialled.is === "FAILED") return { is: "FAILED", words: dialled.words };
  if (dialled.is === "NOT_NOW" || (dialled.is === "BY_HAND" && !number)) {
    await releaseCampaignClaim(tenantId, last.claim); await keep(agent, { last: null });
    return { is: "END", words: dialled.is === "NOT_NOW" ? dialled.words : "The number is hidden from you, and there is no phone system that can call for you. Ask an admin." };
  }
  const made: Last = { ...last, called: true, byHand: dialled.is === "BY_HAND", callLogId: dialled.callLogId, at: new Date().toISOString() };
  await keep(agent, { last: made });
  return calling(agent, member, made, record);
}

async function byHand(tenantId: string, member: RunMember, number: string | null): Promise<Dialled> {
  if (!number) return { is: "NOT_NOW", words: PHONE_OFF };
  const allowed = await checkTelephonyComplianceForCall(tenantId, number, { entityType: member.leadId ? "LEAD" : "OPPORTUNITY", entityId: member.leadId ?? member.opportunityId });
  if (allowed.allowed) return { is: "BY_HAND", callLogId: null };
  return allowed.reason === "QUIET_HOURS" ? { is: "NOT_NOW", words: QUIET } : { is: "NOT_THEM", reason: allowed.reason, words: NOT_CALLED[allowed.reason] ?? "They can't be called." };
}

/** Ends the run; somebody whose details were open but who wasn't called goes back into the campaign. */
async function endRun(agent: Agent, run: string): Promise<RunAnswer> {
  await withTransaction({ id: agent.user.id, tenantId: agent.tenantId }, async (tx) => {
    const row = await readRun(agent, tx);
    if (!row || row.run !== run) return;
    const last = row.state.last ?? null;
    if (last && !last.called && !startingNow(row)) { await releaseIfTheirs(agent, last, tx); await keep(agent, { last: null }, tx); }
    await tx.query(`update "RequestIdempotencyKey" set "requestHash" = '' where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3`, [agent.tenantId, SOURCE, agent.user.id]);
  });
  return { is: "STOPPED" };
}
const releaseIfTheirs = async (agent: Agent, last: Last, tx: Queryable) => { if (await stillTheirs(agent, last, tx)) await releaseCampaignClaim(agent.tenantId, last.claim, tx); };
const startingNow = (row: RunRow) => !!row.state.starting && Date.now() - Date.parse(row.state.starting) < STARTING_MS;

/** A new run takes over from the one before it, in this window or another. */
async function startRun(agent: Agent, campaign: Campaign, run: string, tx: Queryable): Promise<void> {
  const { user, tenantId } = agent;
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${SOURCE}:${tenantId}:${user.id}`]);
  const row = await readRun(agent, tx);
  if (!row) {
    await tx.query(
      `insert into "RequestIdempotencyKey" (id, "tenantId", source, "idempotencyKey", "requestHash", "entityType", "entityId", "responseSnapshot", "createdAt") values ($1, $2, $3, $4, $5, 'CALL_CAMPAIGN', $6, '{}'::jsonb, now())`,
      [randomUUID(), tenantId, SOURCE, user.id, run, campaign.id]);
  } else {
    let last = row.state.last ?? null;
    if (last && !last.called && !startingNow(row)) { await releaseIfTheirs(agent, last, tx); last = null; }
    if (last && (row.campaignId !== campaign.id || Date.now() - Date.parse(last.at) > OWED_MS)) last = null;
    await tx.query(`update "RequestIdempotencyKey" set "requestHash" = $4, "entityId" = $5, "createdAt" = now() where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3`, [tenantId, SOURCE, user.id, run, campaign.id]);
    await keep(agent, { last }, tx);
  }
  await writeAuditRow(user, { action: "CALLS_STARTED", entityType: "CALL_CAMPAIGN", entityId: campaign.id, after: { dialler: campaign.dialler } }, tx);
}

/** The agent says that the call is over, for a phone system that hasn't said anything since it began to dial. */
async function sayOver(agent: Agent, last: Last | null, tx: Queryable): Promise<RunAnswer> {
  const log = await callLog(agent.tenantId, last?.callLogId ?? null, tx);
  if (!log || log.over) return { is: "OVER" };
  if (log.provider === "plivo" || log.status !== "dialing") return { is: "STILL_ON", words: "The phone system says that this call is still on. Hang up first." };
  await tx.query(`update "TelephonyCallLog" set "endedAt" = now(), metadata = coalesce(metadata, '{}'::jsonb) || $3::jsonb where "tenantId" = $1 and id::text = $2`, [agent.tenantId, last!.callLogId, JSON.stringify({ endSaidBy: agent.user.id })]);
  await writeAuditRow(agent.user, { action: "UPDATE", entityType: "TELEPHONY_CALL_LOG", entityId: last!.callLogId!, after: { endSaidBy: agent.user.id } }, tx);
  return { is: "OVER" };
}

/** What stops the whole run, or null. Asked at every step. */
function campaignOver(campaign: Campaign | null): string | null {
  if (!campaign) return ENDED.GONE;
  if (campaign.status !== "ACTIVE") return ENDED[campaign.status as "PAUSED" | "COMPLETED" | "DRAFT"] ?? ENDED.PAUSED;
  return campaign.dialledBy === "BOT" ? CAMPAIGN_DIALLING_MESSAGES.CAMPAIGN_DIALLED_BY_BOT : campaign.dialler === "MANUAL" ? ENDED.MANUAL : null;
}

type Gate = { answer: RunAnswer } | { resume: { member: RunMember; last: Last } } | { go: "NEXT" } | { go: "CALL"; last: Last; member: RunMember };

export async function campaignRunStep(user: TenantUser, campaignId: string, run: string, request: RunRequest): Promise<RunAnswer> {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user), agent: Agent = { user, tenantId };
  if (request.do === "STOP") return endRun(agent, run);
  const campaign: Campaign | null = await getCallCampaignForTenant(user, campaignId).catch((error) => { if (error instanceof Error && error.message === "CALL_CAMPAIGN_NOT_FOUND") return null; throw error; });
  if (campaign && !(await mayTakeCampaignCalls(user, tenantId, campaign.assignedTeamId))) throw new Error("FORBIDDEN");
  // The end of a call may still be said when the campaign was paused during it.
  const over = campaignOver(campaign);
  if (!campaign || (over && request.do !== "OVER")) { await endRun(agent, run); return { is: "END", words: over ?? ENDED.GONE }; }
  const phone = await phoneSystem(tenantId), mode = campaign.dialler === "AUTO" && phone === "DIALS" ? "AUTO" : "PREVIEW";

  const gate = await withTransaction({ id: user.id, tenantId }, async (tx): Promise<Gate> => {
    if (request.do === "START") await startRun(agent, campaign, run, tx);
    const row = await readRun(agent, tx);
    if (!row || row.run !== run || row.campaignId !== campaign.id) return { answer: { is: "END", words: ENDED.ELSEWHERE } };
    if (startingNow(row)) return { answer: { is: "WAIT", why: "BUSY", words: WAIT.BUSY } };
    const last = row.state.last ?? null;
    if (request.do === "OVER") return { answer: await sayOver(agent, last, tx) };
    const member = last && (await stillTheirs(agent, last, tx));
    if (last?.called && member) {
      const log = await callLog(tenantId, last.callLogId, tx);
      if (!("without" in request && request.without) || (log && !log.over)) return { resume: { member, last } };
      // They spoke, and the agent goes on without an outcome: the person isn't called again an hour later.
      if (log?.status === "completed") await markCampaignMember(tenantId, member.id, "COMPLETED", tx);
      await keep(agent, { last: null }, tx);
    }
    const why = await inTheWay(agent, tx);
    if (why) return { answer: { is: "WAIT", why, words: WAIT[why] } };
    if (request.do === "START" || request.do === "LOOK") return { answer: { is: "READY", mode } };
    if (request.do === "CALL" && (!last || last.called || !member || last.claim.id !== request.memberId)) return { answer: { is: "SKIPPED", skipped: [{ name: null, words: "Somebody else has this call now." }] } };
    await keep(agent, { starting: new Date().toISOString() }, tx);
    return request.do === "CALL" ? { go: "CALL", last: last!, member: member! } : { go: "NEXT" };
  });
  if ("answer" in gate) return gate.answer;
  if ("resume" in gate) return calling(agent, gate.resume.member, gate.resume.last);
  try {
    return gate.go === "CALL" ? await callOpen(agent, gate.last, gate.member, phone) : await nextOne(agent, campaign, mode);
  } finally {
    await keep(agent, { starting: null }).catch((error) => logEvent("error", "campaign_run_not_kept", { tenantId, error: errorDetail(error) }));
  }
}
