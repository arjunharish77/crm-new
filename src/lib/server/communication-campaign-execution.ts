import { randomUUID } from "crypto";
import { hostname } from "os";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { withClient } from "@/lib/db/pool";
import { logEvent } from "@/lib/server/logger";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { createSendIntent, SendIntentError, storedIntentIdempotencyKey, type RecipientRefusal, type SendIntentAccepted, type SendIntentDeps } from "@/lib/server/comm-send-intent";
import { checkSendingAllowance, getAccountSendingStatus, loadReputationSettings } from "@/lib/server/comm-reputation";
import { loadExecutionOwner } from "@/lib/server/communication-audience-expansion";
import { applySystemCampaignTransition, failMissedOneTimeCampaign } from "@/lib/server/communication-campaigns";
import { notifyUsers } from "@/lib/server/communication-approvals";
import { decideOccurrence, effectiveQuietHours, quietHoursReleaseAt } from "@/lib/communication-campaigns/schedule";
import {
  FAILING_STREAK_LIMIT,
  STALL_AFTER_MS,
  accountCampaignHeadroom,
  boundedChunkSize,
  boundedTenantQueuedCap,
  campaignActionForRunOutcome,
  chunkKeyBase,
  classifyIntentRefusal,
  decideRunOutcome,
  recipientKey,
  sizeChunk,
  zeroChunkAction,
} from "@/lib/communication-campaigns/execution";
import { loadVersionFacts, recordRunEvent, runStartChecks, senderDomainFor, variantFacts, workerScope, type VersionFacts } from "@/lib/server/communication-campaign-run-control";
import { isFollowUpKind, pickByRule, variantResults, worseOutcome } from "@/lib/communication-campaigns/ab-test";
import {
  assignVariantsBatch,
  assignmentSummary,
  ensureRemainderRun,
  loadVariantTallies,
  materializeFollowUpBatch,
  nextVariantWithReadyRows,
  runBudgetRemaining,
  lockRunBudgetFamily,
} from "@/lib/server/communication-campaign-followups";

// Communications P3 WP-3F (P3_PLAN §5 WP-3F, §6.5, §6.8, §6.17; spec §14): campaign execution jobs.
//
//   startDueCampaignRuns     DUE runs whose releaseAt has come (WP-3E): re-check everything (staleness under
//                            the Q8 missed-run policy, run-control runStartChecks: WP-3H approval recheck,
//                            MARKETING, the WP-A gate with the CAMPAIGN entry point, enforced reputation, WP-3K
//                            allowance, credit account and price) -> HELD / SKIPPED, or PENDING with the campaign
//                            moved to RUNNING (system action occurrence_started). WP-3D's expansion job then
//                            expands the run (EXPANDING ... cursor.phase = EXPANDED).
//   dispatchCampaignRuns     EXPANDED runs -> DISPATCHING (moved here, WP-3D contract), then one chunk per turn,
//                            round-robin across tenants (fairness). A chunk is at most 100 recipients (one P2
//                            WP-J send-intent call, entry point CAMPAIGN, system actor) and further bounded by:
//                            the approved budget (credits reserved/captured by the version's messages) and
//                            recipient cap, the tenant's queued campaign intents (backpressure), the Q13 warm-up
//                            allowance (WP-3K checkSendingAllowance, called BEFORE the intent reserves credits),
//                            the shared account's rolling 24-hour headroom, and quiet hours. WP-J writes, per
//                            recipient, the sealed snapshot, the credit reservation and the outbox row (with
//                            the run and variant on it, and the version's tracking / UTM for WP-3C's link
//                            policy), all-or-nothing per chunk.
//   completeRunIfSettled     once nothing is left to dispatch and no message of the run is queued or in flight:
//                            COMPLETED / PARTIAL / FAILED with counts (spec §14), and the campaign follows
//                            (run_completed / run_partial / run_failed, or occurrences_remain for recurring).
//   detectStalledRuns        a DISPATCHING run without progress for 15 minutes alerts the campaign's people once.
//   processCampaignExecution the job body (start, release, dispatch, stalls). NOT registered here: see the
//                            WP-3F report for the exact job-registry.ts / scripts/worker.ts entries.
//
// Idempotency per (run, recipient): a chunk's recipients and their order are frozen on the recipient rows
// (dispatchChunkId / dispatchIndex) BEFORE the send intent is called, and the intent's idempotency key base is
// the chunk's (cr:<runId>:<chunkNo>), so each recipient has exactly one outbox key forever. A worker that
// crashes after the intent committed leaves the chunk SENDING; the next worker looks the keys up and records
// what exists (or calls the intent again with the same keys: WP-J answers duplicates, never a second row).
// A recipient is put back for a NEW chunk only when the intent refused the whole chunk (nothing committed).
// The run lease (120 s, renewed per chunk) fences concurrent owners within a pass; a pass hands its leases back
// when it ends (WP-3P F4, releasePassLeases), and a crashed owner's lease simply expires.
//
// P3 WP-3I (A/B tests and resends) extends the same engine:
//   - an A/B test run assigns stable buckets after eligibility (communication-campaign-followups.ts) before its
//     first chunk; each chunk is ONE variant (rotating between variants), sent with that variant's template,
//     subject and sender; held rows wait for the remainder;
//   - REMAINDER and RESEND runs (kinds from 0186, linked to their parent run) start from DUE like any run, but
//     their recipients come from the parent run (materialized in bounded batches at start), never from a second
//     audience expansion; a remainder first needs its winner (the author's pick, or the optional rule at the end
//     of the window); a resend may run while its campaign is SCHEDULED, COMPLETED or PARTIAL and never moves the
//     campaign's state;
//   - the budget cap applies per run (owner decision P3-12): a run's family (the run and its follow-ups) shares it.
//
// Logs carry ids and codes only (logEvent redacts). Nothing here talks to SES.

export type ExecutionOptions = {
  leaseOwner?: string;
  leaseMs?: number;
  chunkSize?: number;
  tenantQueuedCap?: number;
  timeBudgetMs?: number;
  maxChunks?: number;
  now?: Date;
  /** Passed to createSendIntent (the workspace postal address for WP-3C footers; tests: storage). */
  intentDeps?: Partial<SendIntentDeps>;
  /**
   * Native checks only: simulate a worker dying after the chunk was frozen (before the intent) or after the
   * intent committed (before the chunk was recorded). A hook that throws aborts the call at that point.
   */
  testHooks?: { afterChunkFrozen?: () => void | Promise<void>; afterIntent?: () => void | Promise<void> };
};

const DEFAULT_OWNER = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
const DEFAULT_LEASE_MS = 120_000;
const ACTIVE_RUN_STATUSES = ["DUE", "PENDING", "EXPANDING", "DISPATCHING", "PAUSED"];

function leaseMsOf(value: unknown) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= 5_000 && n <= 900_000 ? n : DEFAULT_LEASE_MS;
}

function errorFields(error: unknown) {
  return { errorName: error instanceof Error ? error.name : "unknown", errorCode: (error as { code?: string })?.code ?? null };
}

type RunRow = {
  id: string; tenantId: string; campaignId: string; versionId: string; kind: string; parentRunId: string | null; status: string; statusReason: string | null;
  scheduledFor: Date | string | null; releaseAt: Date | string | null; reasons: Record<string, any> | null; cursor: Record<string, any> | null;
  executionOwnerId: string | null; leaseOwner: string | null; leaseUntil: Date | string | null; generation: number;
  dispatchState: Record<string, any> | null; counts: Record<string, any> | null; lastProgressAt: Date | string | null;
  /** Review M-8: the lease is live by the DATABASE clock (the lease itself is set from it), never the app clock. */
  leaseLive: boolean;
};
const RUN_COLUMNS = `r.id, r."tenantId", r."campaignId", r."versionId", r.kind, r."parentRunId", r.status, r."statusReason", r."scheduledFor", r."releaseAt", r.reasons, r.cursor,
  r."executionOwnerId", r."leaseOwner", r."leaseUntil", r.generation, r."dispatchState", r.counts, r."lastProgressAt",
  coalesce(r."leaseUntil" > clock_timestamp(), false) as "leaseLive"`;

const toDate = (value: Date | string | null | undefined) => (value ? (value instanceof Date ? value : new Date(value)) : null);

/** WP-3I: a resend may run after its campaign's sending finished (or between recurring occurrences). */
const RESEND_CAMPAIGN_STATUSES = ["RUNNING", "SCHEDULED", "COMPLETED", "PARTIAL"];
function campaignAllowsDispatch(kind: string, campaignStatus: string) {
  return campaignStatus === "RUNNING" || (kind === "RESEND" && RESEND_CAMPAIGN_STATUSES.includes(campaignStatus));
}
/** A parked release time: a remainder waiting for its winner is not picked again until someone chooses. */
const PARKED_RELEASE_SQL = "now() + interval '100 years'";

type CampaignFacts = { id: string; name: string; status: string; approvedVersionId: string | null; createdBy: string | null; submittedBy: string | null; recurrence: unknown; nextOccurrenceAt: Date | string | null };

async function loadCampaignForRun(tx: Queryable, tenantId: string, campaignId: string, lock: boolean): Promise<CampaignFacts | null> {
  return (await tx.query<CampaignFacts>(
    `select id, name, status, "approvedVersionId", "createdBy", "submittedBy", recurrence, "nextOccurrenceAt" from "MarketingCampaign"
      where "tenantId" = $1 and id = $2 and engine = 'COMM_V1'${lock ? " for update" : ""}`, [tenantId, campaignId])).rows[0] ?? null;
}

async function notifyCampaignPeople(tx: Queryable, tenantId: string, campaign: CampaignFacts, message: { title: string; message: string; data: Record<string, unknown> }) {
  const people = [campaign.createdBy, campaign.submittedBy].filter((id): id is string => !!id);
  if (people.length) await notifyUsers(tx, tenantId, people, message);
}

// ---------------------------------------------------------------------------------------------
// 1. Start due runs
// ---------------------------------------------------------------------------------------------
export type StartOutcome = { kind: "STARTED" | "HELD" | "SKIPPED" | "CANCELLED" | "NOT_CLAIMED" | "AWAITING_WINNER" | "MATERIALIZING"; reason?: string | null };

/** One DUE run, in a transaction already scoped to `tenantId`. Exported for the native check and unit tests. */
export async function startCampaignRun(tx: Queryable, tenantId: string, runId: string, now: Date): Promise<StartOutcome> {
  const run = (await tx.query<RunRow>(`select ${RUN_COLUMNS} from "MarketingCampaignRun" r where r."tenantId" = $1 and r.id = $2 and r.status = 'DUE' for update skip locked`, [tenantId, runId])).rows[0];
  if (!run) return { kind: "NOT_CLAIMED" };
  const campaign = await loadCampaignForRun(tx, tenantId, run.campaignId, true);
  if (campaign?.status === "PAUSED") return { kind: "NOT_CLAIMED", reason: "CAMPAIGN_PAUSED" };
  const event = (kind: "STARTED" | "HELD" | "SKIPPED" | "CANCELLED", to: string, reason: string | null, details: Record<string, unknown> = {}) =>
    recordRunEvent(tx, { tenantId, campaignId: run.campaignId, runId, kind, fromStatus: "DUE", toStatus: to, reason, details });
  if (isFollowUpKind(run.kind)) return startFollowUpRun(tx, run, campaign, now);
  if (!campaign || !["SCHEDULED", "APPROVED", "RUNNING"].includes(campaign.status)) {
    await tx.query(`update "MarketingCampaignRun" set status = 'CANCELLED', "statusReason" = 'CAMPAIGN_NOT_STARTABLE', "finishedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, runId]);
    await event("CANCELLED", "CANCELLED", "CAMPAIGN_NOT_STARTABLE", { campaignStatus: campaign?.status ?? null });
    return { kind: "CANCELLED", reason: "CAMPAIGN_NOT_STARTABLE" };
  }
  const facts = await loadVersionFacts(tx, tenantId, run.campaignId, run.versionId);
  // Staleness (Q8): from the scheduled instant, or from the end of quiet hours for a run they delayed.
  const base = (run.reasons?.quietHoursDeferred ? toDate(run.releaseAt) : null) ?? toDate(run.scheduledFor) ?? toDate(run.releaseAt) ?? now;
  const occurrence = decideOccurrence(base, now, (facts?.missedRunPolicy ?? null) as never);
  if (occurrence.status === "SKIPPED") {
    await tx.query(`update "MarketingCampaignRun" set status = 'SKIPPED', "statusReason" = $3, "finishedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, runId, occurrence.reason]);
    await event("SKIPPED", "SKIPPED", occurrence.reason, { lateByMs: occurrence.lateByMs });
    await notifyCampaignPeople(tx, tenantId, campaign, {
      title: "Campaign run skipped", message: `"${campaign.name.slice(0, 120)}" couldn't start in time, so this run was skipped and nothing was sent.`,
      data: { kind: "COMM_CAMPAIGN_RUN_SKIPPED", campaignId: campaign.id, runId, reason: occurrence.reason },
    });
    if (run.kind === "ONE_TIME" && campaign.status === "SCHEDULED" && !campaign.nextOccurrenceAt) {
      await failMissedOneTimeCampaign(tx, tenantId, campaign.id, { runId, runReason: occurrence.reason, now });
    }
    return { kind: "SKIPPED", reason: occurrence.reason };
  }
  const check = await runStartChecks(tx, { tenantId, campaignId: run.campaignId, versionId: run.versionId, now });
  if (!check.ok) {
    await tx.query(`update "MarketingCampaignRun" set status = 'HELD', "statusReason" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, runId, check.reason]);
    await event("HELD", "HELD", check.reason);
    await notifyCampaignPeople(tx, tenantId, campaign, {
      title: "Campaign run held", message: `"${campaign.name.slice(0, 120)}" was not started (${check.reason}). Nothing was sent.`,
      data: { kind: "COMM_CAMPAIGN_RUN_HELD", campaignId: campaign.id, runId, reason: check.reason },
    });
    return { kind: "HELD", reason: check.reason };
  }
  if (campaign.status === "SCHEDULED" || campaign.status === "APPROVED") {
    await applySystemCampaignTransition(tx, tenantId, campaign.id, "occurrence_started", { runId, now });
  }
  await tx.query(
    `update "MarketingCampaignRun" set status = 'PENDING', "startedAt" = coalesce("startedAt", now()), "lastProgressAt" = now(), "updatedAt" = now()
      where "tenantId" = $1 and id = $2`, [tenantId, runId]);
  await event("STARTED", "PENDING", null, { lateByMs: occurrence.lateByMs, sendingDomainKnown: !!check.domainId });
  return { kind: "STARTED" };
}

/**
 * WP-3I: a DUE REMAINDER or RESEND run. No staleness rule (it is an explicit follow-up, not a scheduled
 * occurrence). A remainder needs its winner first. Then the run-start re-checks (approval of the approved
 * version, MARKETING, the WP-A gate, reputation, credit account and price) and its recipients are written
 * from the parent run in bounded batches (the run stays DUE until done), then it goes straight to
 * EXPANDING / EXPANDED for the dispatcher. Eligibility is re-checked per recipient by the send intent.
 */
async function startFollowUpRun(tx: Queryable, run: RunRow, campaign: CampaignFacts | null, now: Date): Promise<StartOutcome> {
  const event = (kind: "STARTED" | "HELD" | "CANCELLED" | "MATERIALIZED" | "WINNER_SELECTED" | "AWAITING_WINNER", to: string | null, reason: string | null, details: Record<string, unknown> = {}) =>
    recordRunEvent(tx, { tenantId: run.tenantId, campaignId: run.campaignId, runId: run.id, kind, fromStatus: "DUE", toStatus: to, reason, details });
  const allowed = run.kind === "REMAINDER" ? ["RUNNING"] : RESEND_CAMPAIGN_STATUSES;
  if (!campaign || !allowed.includes(campaign.status) || !run.parentRunId) {
    await tx.query(`update "MarketingCampaignRun" set status = 'CANCELLED', "statusReason" = 'CAMPAIGN_NOT_STARTABLE', "finishedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [run.tenantId, run.id]);
    await event("CANCELLED", "CANCELLED", "CAMPAIGN_NOT_STARTABLE", { campaignStatus: campaign?.status ?? null });
    return { kind: "CANCELLED", reason: "CAMPAIGN_NOT_STARTABLE" };
  }
  const facts = await loadVersionFacts(tx, run.tenantId, run.campaignId, run.versionId);
  let reasons = { ...(run.reasons ?? {}) } as Record<string, any>;
  if (run.kind === "REMAINDER" && !reasons.winner?.variantKey) {
    // The window has ended (releaseAt = its end). The optional rule picks now; otherwise the author is asked.
    const ab = facts?.abTest ?? null;
    let ruleOutcome: string | null = null;
    if (ab && facts && ab.winnerRule === "HIGHEST_RATE") {
      const until = toDate(reasons.ab?.windowEndsAt) ?? now;
      const tallies = await loadVariantTallies(tx, run.tenantId, run.parentRunId, facts.variants.map(v => v.key), until);
      const pick = pickByRule(variantResults(tallies, ab.metric), ab.metric, ab.windowHours);
      if (pick.ok) {
        reasons = { ...reasons, winner: { variantKey: pick.variantKey, method: "RULE", label: pick.label, selectedBy: null, selectedAt: now.toISOString(), early: false } };
        await tx.query(`update "MarketingCampaignRun" set reasons = $3::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [run.tenantId, run.id, JSON.stringify(reasons)]);
        await event("WINNER_SELECTED", null, "RULE", { variantKey: pick.variantKey, metric: ab.metric, windowHours: ab.windowHours });
        await notifyCampaignPeople(tx, run.tenantId, campaign, {
          title: "A/B test: version chosen by rule",
          message: `"${campaign.name.slice(0, 120)}": version ${pick.variantKey} will be sent to the remaining recipients. ${pick.label}`,
          data: { kind: "COMM_CAMPAIGN_AB_WINNER_SELECTED", campaignId: campaign.id, runId: run.id, variantKey: pick.variantKey, method: "RULE" },
        });
      } else ruleOutcome = pick.reason;
    }
    if (!reasons.winner?.variantKey) {
      await tx.query(`update "MarketingCampaignRun" set "releaseAt" = ${PARKED_RELEASE_SQL}, reasons = $3::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
        [run.tenantId, run.id, JSON.stringify({ ...reasons, awaitingSince: reasons.awaitingSince ?? now.toISOString(), ruleOutcome })]);
      await event("AWAITING_WINNER", "DUE", ruleOutcome ?? "MANUAL", { held: Number(reasons.held ?? 0) });
      await notifyCampaignPeople(tx, run.tenantId, campaign, {
        title: "A/B test: choose the version to send",
        message: `The test window of "${campaign.name.slice(0, 120)}" has ended${ruleOutcome ? " and the rule couldn't choose" : ""}. Choose the version to send to the remaining ${Number(reasons.held ?? 0)} recipients, or send nothing more.`,
        data: { kind: "COMM_CAMPAIGN_AB_PICK_WINNER", campaignId: campaign.id, runId: run.id, ruleOutcome },
      });
      return { kind: "AWAITING_WINNER", reason: ruleOutcome };
    }
  }
  const check = await runStartChecks(tx, { tenantId: run.tenantId, campaignId: run.campaignId, versionId: run.versionId, now, followUp: true });
  if (!check.ok) {
    await tx.query(`update "MarketingCampaignRun" set status = 'HELD', "statusReason" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [run.tenantId, run.id, check.reason]);
    await event("HELD", "HELD", check.reason);
    await notifyCampaignPeople(tx, run.tenantId, campaign, {
      title: run.kind === "RESEND" ? "Resend held" : "A/B remainder held", message: `"${campaign.name.slice(0, 120)}" was not sent (${check.reason}). Nothing was sent.`,
      data: { kind: "COMM_CAMPAIGN_RUN_HELD", campaignId: campaign.id, runId: run.id, reason: check.reason },
    });
    return { kind: "HELD", reason: check.reason };
  }
  const batch = await materializeFollowUpBatch(tx, { tenantId: run.tenantId, id: run.id, campaignId: run.campaignId, kind: run.kind as "REMAINDER" | "RESEND", parentRunId: run.parentRunId, cursor: run.cursor, reasons });
  if (!batch.done) {
    await tx.query(`update "MarketingCampaignRun" set cursor = $3::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [run.tenantId, run.id, JSON.stringify(batch.cursor)]);
    return { kind: "MATERIALIZING" };
  }
  const eligible = Number(batch.cursor.eligible ?? 0);
  const records = Number(batch.cursor.records ?? 0);
  const counts = { records, recipients: eligible, eligible, excluded: Math.max(0, records - eligible) };
  await tx.query(
    `update "MarketingCampaignRun" set status = 'EXPANDING', cursor = $3::jsonb, counts = $4::jsonb, "startedAt" = coalesce("startedAt", now()), "lastProgressAt" = now(), "updatedAt" = now()
      where "tenantId" = $1 and id = $2`, [run.tenantId, run.id, JSON.stringify(batch.cursor), JSON.stringify(counts)]);
  await event("STARTED", "EXPANDING", null, { kind: run.kind, parentRunId: run.parentRunId });
  await recordRunEvent(tx, { tenantId: run.tenantId, campaignId: run.campaignId, runId: run.id, kind: "MATERIALIZED", reason: String(batch.cursor.source ?? run.kind).slice(0, 64), details: counts });
  return { kind: "STARTED" };
}

export async function startDueCampaignRuns(options: { now?: Date; limit?: number } = {}) {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
  const due = await queryAsSystem<{ id: string; tenantId: string }>(
    `/* campaign run start discovery */ select r.id, r."tenantId" from "MarketingCampaignRun" r
       join "MarketingCampaign" c on c."tenantId" = r."tenantId" and c.id = r."campaignId" and c.engine = 'COMM_V1' and c.status <> 'PAUSED'
       join "Tenant" t on t.id = r."tenantId" and t.status = 'ACTIVE'
      where r.status = 'DUE' and r."releaseAt" <= $1
      order by r."releaseAt" asc, r.id asc limit $2`, [now.toISOString(), limit]);
  const summary = { examined: due.length, started: 0, held: 0, skipped: 0, cancelled: 0, notClaimed: 0, failed: 0, awaitingWinner: 0, materializing: 0 };
  for (const row of due) {
    try {
      const outcome = await workerScope(row.tenantId, tx => startCampaignRun(tx, row.tenantId, row.id, now));
      if (outcome.kind === "STARTED") summary.started += 1;
      else if (outcome.kind === "HELD") summary.held += 1;
      else if (outcome.kind === "SKIPPED") summary.skipped += 1;
      else if (outcome.kind === "CANCELLED") summary.cancelled += 1;
      else if (outcome.kind === "AWAITING_WINNER") summary.awaitingWinner += 1;
      else if (outcome.kind === "MATERIALIZING") summary.materializing += 1;
      else summary.notClaimed += 1;
    } catch (error) {
      summary.failed += 1;
      logEvent("warn", "comm_campaign_run.start_failed", { tenantId: row.tenantId, runId: row.id, ...errorFields(error) });
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------------------------
// 2. Dispatch
// ---------------------------------------------------------------------------------------------
export type ChunkResult =
  | { state: "CHUNK"; chunkNo: number; queued: number; refused: number; returned: number }
  | { state: "WAITING"; reason: string }
  | { state: "DISPATCHED" }
  | { state: "HELD"; reason: string }
  | { state: "NOT_CLAIMED" }
  | { state: "LEASE_LOST" }
  | { state: "RETRY"; reason: string }
  // WP-3I: A/B buckets are still being assigned (bounded batches); the run keeps its turn.
  | { state: "ASSIGNING"; assigned: number };

type ChunkRow = { id: string; chunkNo: number; idempotencyKey: string; recipientCount: number; attempts: number };
type ChunkRecipient = { id: string; entityType: "LEAD" | "OPPORTUNITY"; entityId: string; normalizedAddress: string; dispatchIndex: number; variantKey?: string | null };

type Prepared =
  | { kind: "SEND"; run: RunRow; generation: number; facts: VersionFacts; purposeKey: string | null; chunk: ChunkRow; recipients: ChunkRecipient[]; recovering: boolean; variantKey: string }
  | { kind: "DONE"; result: ChunkResult };

async function patchDispatchState(tx: Queryable, run: { tenantId: string; id: string }, patch: Record<string, unknown>, options: { releaseLease?: boolean; progress?: boolean } = {}) {
  await tx.query(
    `update "MarketingCampaignRun" set "dispatchState" = coalesce("dispatchState", '{}'::jsonb) || $3::jsonb,
            "leaseOwner" = case when $4 then null else "leaseOwner" end, "leaseUntil" = case when $4 then null else "leaseUntil" end,
            "lastProgressAt" = case when $5 then now() else "lastProgressAt" end, "stalledAlertAt" = case when $5 then null else "stalledAlertAt" end,
            "updatedAt" = now()
      where "tenantId" = $1 and id = $2`, [run.tenantId, run.id, JSON.stringify(patch), options.releaseLease === true, options.progress === true]);
}

async function holdRunNow(tx: Queryable, run: RunRow, reason: string, campaign: CampaignFacts | null) {
  await tx.query(`update "MarketingCampaignRun" set status = 'HELD', "statusReason" = $3, "leaseOwner" = null, "leaseUntil" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [run.tenantId, run.id, reason]);
  await recordRunEvent(tx, { tenantId: run.tenantId, campaignId: run.campaignId, runId: run.id, kind: "HELD", fromStatus: "DISPATCHING", toStatus: "HELD", reason });
  if (campaign) {
    await notifyCampaignPeople(tx, run.tenantId, campaign, {
      title: "Campaign sending held", message: `"${campaign.name.slice(0, 120)}" stopped sending (${reason}). Messages already queued continue.`,
      data: { kind: "COMM_CAMPAIGN_RUN_HELD", campaignId: campaign.id, runId: run.id, reason },
    });
  }
}

async function prepareChunk(input: { tenantId: string; runId: string; leaseOwner: string; leaseMs: number; chunkSize: number; tenantQueuedCap: number; headroom: number; now: Date }): Promise<Prepared> {
  const { tenantId, runId, leaseOwner } = input;
  // The execution owner is read outside the transaction (it is a global read), then re-checked per chunk.
  const ownerOf = await workerScope(tenantId, async tx => (await tx.query<{ owner: string | null }>(
    `select coalesce(r."executionOwnerId", d."createdBy") as owner from "MarketingCampaignRun" r
       left join "MarketingCampaignAudienceDefinition" d on d."tenantId" = r."tenantId" and d."versionId" = r."versionId"
      where r."tenantId" = $1 and r.id = $2`, [tenantId, runId])).rows[0]?.owner ?? null);
  const owner = await loadExecutionOwner(tenantId, ownerOf);
  return workerScope(tenantId, async (tx): Promise<Prepared> => {
    const run = (await tx.query<RunRow & { campaignStatus: string }>(
      `select ${RUN_COLUMNS}, c.status as "campaignStatus" from "MarketingCampaignRun" r
         join "MarketingCampaign" c on c."tenantId" = r."tenantId" and c.id = r."campaignId" and c.engine = 'COMM_V1'
        where r."tenantId" = $1 and r.id = $2 for update of r skip locked`, [tenantId, runId])).rows[0];
    if (!run || !campaignAllowsDispatch(run.kind, run.campaignStatus)) return { kind: "DONE", result: { state: "NOT_CLAIMED" } };
    const expanded = run.status === "EXPANDING" && run.cursor?.phase === "EXPANDED";
    if (run.status !== "DISPATCHING" && !expanded) return { kind: "DONE", result: { state: "NOT_CLAIMED" } };
    // Review M-8: compared on the database clock (as the lease was set), so app-to-database skew can't
    // let a second worker take over a live lease.
    const leaseLive = run.leaseLive === true;
    if (leaseLive && run.leaseOwner !== leaseOwner) return { kind: "DONE", result: { state: "NOT_CLAIMED" } };
    const generation = leaseLive && run.leaseOwner === leaseOwner ? run.generation : run.generation + 1;
    await tx.query(
      `update "MarketingCampaignRun" set status = 'DISPATCHING', "leaseOwner" = $3, "leaseUntil" = now() + ($4::int * interval '1 millisecond'), generation = $5,
              "lastProgressAt" = coalesce("lastProgressAt", now()), "updatedAt" = now()
        where "tenantId" = $1 and id = $2`, [tenantId, runId, leaseOwner, input.leaseMs, generation]);
    if (expanded) {
      // WP-3D contract: the run moves EXPANDING -> DISPATCHING here, only once cursor.phase = EXPANDED.
      await recordRunEvent(tx, { tenantId, campaignId: run.campaignId, runId, kind: "DISPATCHING", fromStatus: "EXPANDING", toStatus: "DISPATCHING",
        details: { eligible: Number(run.cursor?.eligible ?? run.counts?.eligible ?? 0), records: Number(run.cursor?.records ?? 0) } });
      await tx.query(`update "MarketingCampaignRun" set "lastProgressAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, runId]);
    }
    run.status = "DISPATCHING";
    run.generation = generation;
    run.leaseOwner = leaseOwner;
    const facts = await loadVersionFacts(tx, tenantId, run.campaignId, run.versionId);
    const definition = (await tx.query<{ purposeKey: string | null }>(
      `select definition->>'purposeKey' as "purposeKey" from "MarketingCampaignAudienceDefinition" where "tenantId" = $1 and "versionId" = $2`, [tenantId, run.versionId])).rows[0];
    const campaign = await loadCampaignForRun(tx, tenantId, run.campaignId, false);
    if (!facts) {
      await holdRunNow(tx, run, "RUN_VERSION_NOT_APPROVED", campaign);
      return { kind: "DONE", result: { state: "HELD", reason: "RUN_VERSION_NOT_APPROVED" } };
    }
    // Owner decision (14 Dec 2026): no per-purpose consent is required for marketing; the frozen purpose (if
    // any) is passed through for the record and the preference links. Eligibility (suppression, the lead's
    // "Do not Email" flag) is the shared WP-H loader the send intent applies per recipient, at intent and claim.
    const purposeKey = definition?.purposeKey ?? null;

    // A chunk left SENDING (crash, or an unexpected error after the intent was called): finish it first.
    const open = (await tx.query<ChunkRow>(
      `select id, "chunkNo", "idempotencyKey", "recipientCount", attempts from "MarketingCampaignDispatchChunk"
        where "tenantId" = $1 and "runId" = $2 and status = 'SENDING' order by "chunkNo" limit 1`, [tenantId, runId])).rows[0];
    if (open) {
      const recipients = (await tx.query<ChunkRecipient>(
        `select id, "entityType", "entityId", "normalizedAddress", "dispatchIndex", "variantKey" from "MarketingCampaignRecipient"
          where "tenantId" = $1 and "runId" = $2 and "dispatchChunkId" = $3 order by "dispatchIndex"`, [tenantId, runId, open.id])).rows;
      await tx.query(`update "MarketingCampaignDispatchChunk" set attempts = attempts + 1, "leaseGeneration" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, open.id, generation]);
      // Every recipient of a chunk has the same variant (assigned before the chunk was frozen).
      return { kind: "SEND", run, generation, facts, purposeKey, chunk: open, recipients, recovering: true, variantKey: recipients.find(r => r.variantKey)?.variantKey ?? "A" };
    }
    if (run.dispatchState?.phase === "DISPATCHED") {
      await patchDispatchState(tx, run, {}, { releaseLease: true });
      return { kind: "DONE", result: { state: "DISPATCHED" } };
    }
    // Plan §6.1: each chunk re-checks the execution owner.
    if ("hold" in owner) {
      await holdRunNow(tx, run, owner.hold, campaign);
      return { kind: "DONE", result: { state: "HELD", reason: owner.hold } };
    }
    const wait = async (reason: string): Promise<Prepared> => {
      if (run.dispatchState?.waitingReason !== reason) {
        await recordRunEvent(tx, { tenantId, campaignId: run.campaignId, runId, kind: "WAITING", reason });
      }
      await patchDispatchState(tx, run, { waitingReason: reason, waitingSince: run.dispatchState?.waitingReason === reason ? run.dispatchState?.waitingSince ?? input.now.toISOString() : input.now.toISOString() }, { releaseLease: true });
      return { kind: "DONE", result: { state: "WAITING", reason } };
    };
    // WP-3I: an A/B test run assigns its stable buckets (after eligibility: the run is EXPANDED) before its
    // first chunk, in bounded batches. Test-group rows get their variant; the rest are HELD for the remainder.
    const variantKeys = facts.variants.map(v => v.key);
    if (facts.abTest && !isFollowUpKind(run.kind) && !run.dispatchState?.ab?.assignedAt) {
      let done = false;
      let assigned = 0;
      for (let i = 0; i < 5 && !done; i += 1) {
        const batch = await assignVariantsBatch(tx, run, facts.abTest, variantKeys);
        done = batch.done;
        assigned += batch.assigned;
      }
      if (!done) {
        await patchDispatchState(tx, run, {}, { releaseLease: true, progress: true });
        return { kind: "DONE", result: { state: "ASSIGNING", assigned } };
      }
      const summary = await assignmentSummary(tx, run);
      const ab = { assignedAt: input.now.toISOString(), testPercent: facts.abTest.testPercent, assigned: summary.assigned, holdout: summary.holdout };
      await patchDispatchState(tx, run, { ab }, { progress: true });
      run.dispatchState = { ...(run.dispatchState ?? {}), ab };
      await recordRunEvent(tx, { tenantId, campaignId: run.campaignId, runId, kind: "VARIANTS_ASSIGNED", reason: facts.abTest.metric,
        details: { assigned: summary.assigned, holdout: summary.holdout, testPercent: facts.abTest.testPercent, windowHours: facts.abTest.windowHours, winnerRule: facts.abTest.winnerRule } });
    }
    // Quiet hours apply again per chunk (WP-3E): nothing new is released inside them.
    const quiet = effectiveQuietHours(facts.quietHours, await getTenantTimeZone(tenantId, tx));
    if (quietHoursReleaseAt(input.now, quiet)) return wait("QUIET_HOURS");

    // WP-3I: one variant per chunk. A/B runs rotate between the variants that still have rows ready, so no
    // variant is sent systematically earlier than another; each chunk uses its variant's sender and domain.
    let chunkVariant = "A";
    let variantFilter: string | null = null;
    let noVariantReady = false;
    if (facts.abTest) {
      const next = await nextVariantWithReadyRows(tx, run, variantKeys, run.dispatchState?.lastVariant ?? null);
      if (next) { chunkVariant = next; variantFilter = next; } else noVariantReady = true;
    }
    const variant = variantFacts(facts, chunkVariant);
    const domainId = await senderDomainFor(tx, tenantId, variant.senderIdentityId);
    // P3-12: the budget cap applies per run; follow-up runs spend their original run's budget.
    // Review M-9: the family's budget check and the chunk it sizes are serialised under one lock per budget
    // family (held until this transaction commits the frozen chunk), and the family's spend counts the
    // frozen chunks whose intent has not been linked yet (creditsUsedByRunFamily). Two runs of one family
    // (a remainder and a resend, or two workers) can therefore never size chunks past the cap together.
    if (facts.budgetCredits !== null) await lockRunBudgetFamily(tx, tenantId, runId);
    const budgetRemaining = await runBudgetRemaining(tx, tenantId, runId, facts.budgetCredits);
    const queuedInRun = facts.maxRecipients === null ? 0 : Number((await tx.query<{ n: number }>(
      `select count(*)::int as n from "MarketingCampaignRecipient" where "tenantId" = $1 and "runId" = $2 and status = 'QUEUED'`, [tenantId, runId])).rows[0].n);
    const tenantQueued = Number((await tx.query<{ n: number }>(
      `select count(*)::int as n from "CommunicationOutbox"
        where "tenantId" = $1 and dispatcher = 'COMM_SERVICE' and "entryPoint" = 'CAMPAIGN' and status in ('QUEUED', 'SENDING')
          and "nextAttemptAt" < clock_timestamp() + interval '50 years'`, [tenantId])).rows[0].n);
    // WP-3K: reputation state and the Q13 warm-up allowance, before anything reserves credits.
    const allowance = await checkSendingAllowance(tx, { tenantId, category: "MARKETING", count: 1, domainId });
    let warmupRemaining: number | null = null;
    if (!allowance.ok) {
      if (allowance.code !== "DAILY_CAP_EXCEEDED" && allowance.code !== "DOMAIN_DAILY_CAP_EXCEEDED") return wait(allowance.code);
      warmupRemaining = 0;
    } else warmupRemaining = allowance.remaining === null ? null : allowance.remaining + 1; // `remaining` is after the count (1) asked for
    const sizing = sizeChunk({
      chunkMax: input.chunkSize, budgetRemaining, recipientCapRemaining: facts.maxRecipients === null ? null : facts.maxRecipients - queuedInRun,
      tenantQueued, tenantQueuedCap: input.tenantQueuedCap, warmupRemaining, accountHeadroom: input.headroom,
    });
    const ready = noVariantReady ? [] : (await tx.query<Omit<ChunkRecipient, "dispatchIndex">>(
      `select id, "entityType", "entityId", "normalizedAddress" from "MarketingCampaignRecipient"
        where "tenantId" = $1 and "runId" = $2 and status = 'READY' and eligibility = 'ELIGIBLE' and ($4::text is null or "variantKey" = $4)
        order by id limit $3 for update skip locked`, [tenantId, runId, Math.max(1, sizing.size), variantFilter])).rows;
    if (!ready.length) {
      await patchDispatchState(tx, run, { phase: "DISPATCHED", waitingReason: null }, { releaseLease: true, progress: true });
      return { kind: "DONE", result: { state: "DISPATCHED" } };
    }
    if (sizing.size <= 0) {
      const action = zeroChunkAction(sizing.limitedBy);
      if (action === "STOP") {
        await recordRunEvent(tx, { tenantId, campaignId: run.campaignId, runId, kind: "CHUNK_REFUSED", reason: sizing.limitedBy, details: { budgetCredits: facts.budgetCredits } });
        await patchDispatchState(tx, run, { phase: "DISPATCHED", stopReason: sizing.limitedBy, waitingReason: null }, { releaseLease: true, progress: true });
        return { kind: "DONE", result: { state: "DISPATCHED" } };
      }
      if (action === "HOLD") {
        await holdRunNow(tx, run, "AUDIENCE_CAP_EXCEEDED", campaign);
        return { kind: "DONE", result: { state: "HELD", reason: "AUDIENCE_CAP_EXCEEDED" } };
      }
      return wait(sizing.limitedBy);
    }
    const chunkNo = Number((await tx.query<{ n: number }>(
      `select coalesce(max("chunkNo"), 0)::int + 1 as n from "MarketingCampaignDispatchChunk" where "tenantId" = $1 and "runId" = $2`, [tenantId, runId])).rows[0].n);
    const chunk: ChunkRow = { id: randomUUID(), chunkNo, idempotencyKey: chunkKeyBase(runId, chunkNo), recipientCount: ready.length, attempts: 1 };
    await tx.query(
      `insert into "MarketingCampaignDispatchChunk" (id, "tenantId", "campaignId", "runId", "chunkNo", "idempotencyKey", "recipientCount", attempts, "leaseGeneration")
       values ($1, $2, $3, $4, $5, $6, $7, 1, $8)`, [chunk.id, tenantId, run.campaignId, runId, chunkNo, chunk.idempotencyKey, ready.length, generation]);
    await tx.query(
      `update "MarketingCampaignRecipient" r set status = 'PENDING', "dispatchChunkId" = $3, "dispatchIndex" = x.idx - 1, "updatedAt" = now()
         from unnest($4::text[]) with ordinality as x(id, idx)
        where r."tenantId" = $1 and r."runId" = $2 and r.id = x.id`, [tenantId, runId, chunk.id, ready.map(r => r.id)]);
    return { kind: "SEND", run, generation, facts, purposeKey, chunk, recipients: ready.map((r, index) => ({ ...r, dispatchIndex: index })), recovering: false, variantKey: chunkVariant };
  });
}

/** The send-intent request of a chunk (deterministic: a retry sends the same request, so WP-J answers duplicates). */
export function chunkIntentRequest(input: { runId: string; facts: VersionFacts; purposeKey: string | null; idempotencyKey: string; recipients: Array<Pick<ChunkRecipient, "entityType" | "entityId" | "normalizedAddress">>; variantKey?: string }) {
  const { facts } = input;
  // WP-3I: the chunk's variant supplies the template / subject and the sender (sender variants, spec §14).
  const variant = variantFacts(facts, input.variantKey ?? "A");
  return {
    category: "MARKETING" as const,
    ...(input.purposeKey ? { purposeKey: input.purposeKey } : {}),
    ...(variant.senderIdentityId ? { senderId: variant.senderIdentityId } : {}),
    ...(variant.templateId ? { templateId: variant.templateId } : { subject: variant.subject ?? undefined, text: facts.body || undefined }),
    recipients: input.recipients.map(r => ({ to: r.normalizedAddress, record: { entityType: r.entityType, entityId: r.entityId } })),
    idempotencyKey: input.idempotencyKey,
    campaign: { runId: input.runId, variantKey: variant.key, trackingMode: facts.trackingMode, ...(Object.keys(facts.utm).length ? { utm: facts.utm } : {}) },
  };
}

type IntentOutcome =
  | { kind: "ACCEPTED"; accepted: SendIntentAccepted }
  | { kind: "REFUSED"; code: string; refused: RecipientRefusal[] }
  | { kind: "ERROR"; error: unknown };

async function callIntent(tenantId: string, request: unknown, deps: Partial<SendIntentDeps> | undefined): Promise<IntentOutcome> {
  try {
    return { kind: "ACCEPTED", accepted: await createSendIntent("CAMPAIGN", { kind: "WORKFLOW", tenantId }, request, deps) };
  } catch (error) {
    if (error instanceof SendIntentError) return { kind: "REFUSED", code: error.code, refused: error.refused ?? [] };
    return { kind: "ERROR", error };
  }
}

type LinkPlan = {
  /** Recipient index -> refusal code (excluded). */
  refused: Map<number, string>;
  /** Indexes put back for a later chunk (a split stopped before them: nothing was written for them). */
  returned: Set<number>;
  /** A row-less recipient in a committed chunk was refused at intent (reconcile after a crash). */
  reconcile: boolean;
  outcomeCode: string | null;
};

/** Records a chunk's result from the outbox (the source of truth), under the run lock and lease fence. */
async function linkChunk(p: Extract<Prepared, { kind: "SEND" }>, leaseOwner: string, plan: LinkPlan, leaseMs: number): Promise<ChunkResult> {
  const { run, chunk, recipients } = p;
  // Review M-4: WP-J stores CAMPAIGN keys in their own namespace (`cmp:`), so only this engine's rows match.
  const keys = recipients.map(r => storedIntentIdempotencyKey("CAMPAIGN", recipientKey(chunk.idempotencyKey, r.dispatchIndex, chunk.recipientCount)));
  return workerScope(run.tenantId, async tx => {
    const current = (await tx.query<{ status: string; leaseOwner: string | null; generation: number }>(
      `select status, "leaseOwner", generation from "MarketingCampaignRun" where "tenantId" = $1 and id = $2 for update`, [run.tenantId, run.id])).rows[0];
    // A pause/cancel (lease cleared) or a takeover: the next owner (or the release job) records what exists.
    if (!current || current.leaseOwner !== leaseOwner || current.generation !== p.generation || current.status !== "DISPATCHING") return { state: "LEASE_LOST" } as const;
    const rows = (await tx.query<{ id: string; idempotencyKey: string; creditReservationId: string | null; status: string; error: string | null; campaignRunId: string | null }>(
      `select id, "idempotencyKey", "creditReservationId", status, error, "campaignRunId" from "CommunicationOutbox"
        where "tenantId" = $1 and "idempotencyKey" = any($2::text[]) and ("campaignRunId" is null or "campaignRunId" = $3)`, [run.tenantId, keys, run.id])).rows;
    const byKey = new Map(rows.map(row => [row.idempotencyKey, row]));
    const queued: Array<{ id: string; outboxId: string; reservationId: string | null }> = [];
    const excluded: Array<{ id: string; code: string }> = [];
    const back: string[] = [];
    const cancelled: string[] = [];
    const refusedByCode: Record<string, number> = {};
    recipients.forEach((recipient, i) => {
      const row = byKey.get(keys[i]);
      if (row) {
        if (row.status === "CANCELLED" && row.error === "CAMPAIGN_PAUSED") back.push(recipient.id);
        else if (row.status === "CANCELLED" && row.error === "CAMPAIGN_CANCELLED") cancelled.push(recipient.id);
        else queued.push({ id: recipient.id, outboxId: row.id, reservationId: row.creditReservationId });
        return;
      }
      const code = plan.refused.get(recipient.dispatchIndex) ?? (plan.returned.has(recipient.dispatchIndex) ? null : "REFUSED_AT_INTENT");
      if (code === null) back.push(recipient.id);
      else {
        excluded.push({ id: recipient.id, code });
        refusedByCode[code] = (refusedByCode[code] ?? 0) + 1;
      }
    });
    // Older rows written before the intent carried the run (or by a concurrent worker): make sure they name it.
    const unlinked = rows.filter(row => !row.campaignRunId).map(row => row.id);
    if (unlinked.length) {
      await tx.query(`update "CommunicationOutbox" set "campaignRunId" = $2, "campaignVariantKey" = $4 where "tenantId" = $1 and id = any($3::text[]) and "campaignRunId" is null`, [run.tenantId, run.id, unlinked, p.variantKey]);
    }
    if (queued.length) {
      await tx.query(
        `update "MarketingCampaignRecipient" r set status = 'QUEUED', "outboxId" = x.outbox, "reservationId" = x.reservation, "variantKey" = $6, "updatedAt" = now()
           from unnest($3::text[], $4::text[], $5::text[]) as x(id, outbox, reservation)
          where r."tenantId" = $1 and r."runId" = $2 and r.id = x.id`,
        [run.tenantId, run.id, queued.map(q => q.id), queued.map(q => q.outboxId), queued.map(q => q.reservationId), p.variantKey]);
    }
    if (excluded.length) {
      await tx.query(
        `update "MarketingCampaignRecipient" r set status = 'EXCLUDED', eligibility = 'EXCLUDED', "exclusionReason" = x.code, "updatedAt" = now()
           from unnest($3::text[], $4::text[]) as x(id, code)
          where r."tenantId" = $1 and r."runId" = $2 and r.id = x.id`, [run.tenantId, run.id, excluded.map(e => e.id), excluded.map(e => e.code)]);
    }
    if (back.length) {
      await tx.query(
        `update "MarketingCampaignRecipient" set status = 'READY', "outboxId" = null, "reservationId" = null, "dispatchChunkId" = null, "dispatchIndex" = null, "updatedAt" = now()
          where "tenantId" = $1 and "runId" = $2 and id = any($3::text[])`, [run.tenantId, run.id, back]);
    }
    if (cancelled.length) {
      await tx.query(`update "MarketingCampaignRecipient" set status = 'CANCELLED', "updatedAt" = now() where "tenantId" = $1 and "runId" = $2 and id = any($3::text[])`, [run.tenantId, run.id, cancelled]);
    }
    await tx.query(
      `update "MarketingCampaignDispatchChunk" set status = 'DONE', "queuedCount" = $3, "refusedCount" = $4, "outcomeCode" = $5, "finishedAt" = now(), "updatedAt" = now()
        where "tenantId" = $1 and id = $2`, [run.tenantId, chunk.id, queued.length, excluded.length, plan.outcomeCode]);
    const state = (await tx.query<{ dispatchState: Record<string, any> | null }>(`select "dispatchState" from "MarketingCampaignRun" where "tenantId" = $1 and id = $2`, [run.tenantId, run.id])).rows[0]?.dispatchState ?? {};
    const refused = { ...(state.refusedByCode ?? {}) } as Record<string, number>;
    for (const [code, n] of Object.entries(refusedByCode)) refused[code] = (refused[code] ?? 0) + n;
    await tx.query(
      `update "MarketingCampaignRun" set "dispatchState" = coalesce("dispatchState", '{}'::jsonb) || $3::jsonb, "lastProgressAt" = now(), "stalledAlertAt" = null,
              "leaseUntil" = now() + ($4::int * interval '1 millisecond'), "updatedAt" = now()
        where "tenantId" = $1 and id = $2`,
      [run.tenantId, run.id, JSON.stringify({
        chunks: Number(state.chunks ?? 0) + 1, queued: Number(state.queued ?? 0) + queued.length, refused: Number(state.refused ?? 0) + excluded.length,
        refusedByCode: refused, failureStreak: 0, waitingReason: null, lastVariant: p.variantKey,
      }), leaseMs]);
    await recordRunEvent(tx, { tenantId: run.tenantId, campaignId: run.campaignId, runId: run.id, kind: p.recovering ? "RECOVERED" : "CHUNK",
      details: { chunkNo: chunk.chunkNo, recipients: recipients.length, queued: queued.length, refused: excluded.length, returned: back.length, refusedByCode, variantKey: p.variantKey } });
    return { state: "CHUNK", chunkNo: chunk.chunkNo, queued: queued.length, refused: excluded.length, returned: back.length } as const;
  });
}

/** A whole-chunk refusal (nothing committed): the chunk's recipients go back for a later chunk. */
async function abandonChunk(p: Extract<Prepared, { kind: "SEND" }>, leaseOwner: string, code: string, effect: { wait?: boolean; stop?: boolean; fault?: boolean; streak?: number }): Promise<ChunkResult> {
  const { run, chunk } = p;
  return workerScope(run.tenantId, async tx => {
    const current = (await tx.query<{ status: string; leaseOwner: string | null; generation: number }>(
      `select status, "leaseOwner", generation from "MarketingCampaignRun" where "tenantId" = $1 and id = $2 for update`, [run.tenantId, run.id])).rows[0];
    if (!current || current.leaseOwner !== leaseOwner || current.generation !== p.generation) return { state: "LEASE_LOST" } as const;
    await tx.query(
      `update "MarketingCampaignRecipient" set status = 'READY', "dispatchChunkId" = null, "dispatchIndex" = null, "updatedAt" = now()
        where "tenantId" = $1 and "runId" = $2 and "dispatchChunkId" = $3 and status = 'PENDING'`, [run.tenantId, run.id, chunk.id]);
    await tx.query(
      `update "MarketingCampaignDispatchChunk" set status = 'ABANDONED', "outcomeCode" = $3, "finishedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [run.tenantId, chunk.id, code.slice(0, 64)]);
    await recordRunEvent(tx, { tenantId: run.tenantId, campaignId: run.campaignId, runId: run.id, kind: "CHUNK_REFUSED", reason: code,
      details: { chunkNo: chunk.chunkNo, recipients: chunk.recipientCount, class: classifyIntentRefusal(code), streak: effect.streak ?? 0 } });
    if (effect.stop) {
      await patchDispatchState(tx, run, { phase: "DISPATCHED", stopReason: code, fault: effect.fault === true, waitingReason: null }, { releaseLease: true, progress: true });
      return { state: "DISPATCHED" } as const;
    }
    await patchDispatchState(tx, run, { waitingReason: code, waitingSince: new Date().toISOString(), failureStreak: effect.streak ?? 0 }, { releaseLease: true });
    return { state: "WAITING", reason: code } as const;
  });
}

async function existingKeys(tenantId: string, keys: string[]): Promise<number> {
  // Review M-4: the caller passes the chunk's own keys; WP-J stored them in the CAMPAIGN namespace.
  const stored = keys.map(key => storedIntentIdempotencyKey("CAMPAIGN", key));
  return workerScope(tenantId, async tx => Number((await tx.query<{ n: number }>(
    `select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and "idempotencyKey" = any($2::text[])`, [tenantId, stored])).rows[0].n));
}

/**
 * One chunk of one run: prepare (claim the lease, size and freeze the chunk) -> the send intent -> record.
 * `headroom` is the account's remaining campaign headroom for this job pass (shared across tenants).
 */
export async function dispatchRunChunk(input: { tenantId: string; runId: string } & ExecutionOptions & { headroom?: number }): Promise<ChunkResult> {
  const leaseOwner = input.leaseOwner ?? DEFAULT_OWNER;
  const leaseMs = leaseMsOf(input.leaseMs);
  const prepared = await prepareChunk({
    tenantId: input.tenantId, runId: input.runId, leaseOwner, leaseMs, chunkSize: boundedChunkSize(input.chunkSize),
    tenantQueuedCap: boundedTenantQueuedCap(input.tenantQueuedCap), headroom: Math.max(0, Math.trunc(input.headroom ?? Number.MAX_SAFE_INTEGER)), now: input.now ?? new Date(),
  });
  if (prepared.kind === "DONE") return prepared.result;
  const { run, chunk, recipients } = prepared;
  const keys = recipients.map(r => recipientKey(chunk.idempotencyKey, r.dispatchIndex, chunk.recipientCount));
  const plan: LinkPlan = { refused: new Map(), returned: new Set(), reconcile: false, outcomeCode: null };
  // Recovery: the intent may have committed before the crash. What exists is recorded; nothing is re-picked.
  if (prepared.recovering && (await existingKeys(run.tenantId, keys)) > 0) {
    plan.reconcile = true;
    plan.outcomeCode = "RECOVERED";
    return linkChunk(prepared, leaseOwner, plan, leaseMs);
  }
  await input.testHooks?.afterChunkFrozen?.();
  const request = chunkIntentRequest({ runId: run.id, facts: prepared.facts, purposeKey: prepared.purposeKey, idempotencyKey: chunk.idempotencyKey, recipients, variantKey: prepared.variantKey });
  const outcome = await callIntent(run.tenantId, request, input.intentDeps);
  await input.testHooks?.afterIntent?.();
  if (outcome.kind === "ACCEPTED") {
    for (const refusal of outcome.accepted.refused) plan.refused.set(recipients[refusal.index]?.dispatchIndex ?? refusal.index, refusal.code);
    return linkChunk(prepared, leaseOwner, plan, leaseMs);
  }
  if (outcome.kind === "ERROR") {
    // The intent's transactions are over: if it committed, its rows are visible now.
    if ((await existingKeys(run.tenantId, keys)) > 0) {
      plan.reconcile = true;
      plan.outcomeCode = "RECOVERED";
      return linkChunk(prepared, leaseOwner, plan, leaseMs);
    }
    const streak = Number(run.dispatchState?.failureStreak ?? 0) + 1;
    logEvent("warn", "comm_campaign_chunk.error", { tenantId: run.tenantId, runId: run.id, chunkNo: chunk.chunkNo, streak, ...errorFields(outcome.error) });
    if (streak >= FAILING_STREAK_LIMIT) return abandonChunk(prepared, leaseOwner, "FAILING_STREAK", { stop: true, fault: true, streak });
    // Left SENDING with the same keys: the next turn retries it idempotently.
    await workerScope(run.tenantId, tx => patchDispatchState(tx, run, { failureStreak: streak, waitingReason: "CHUNK_ERROR" }, { releaseLease: true }));
    return { state: "RETRY", reason: "CHUNK_ERROR" };
  }
  const cls = classifyIntentRefusal(outcome.code);
  if (cls === "RECONCILE") {
    plan.reconcile = true;
    plan.outcomeCode = outcome.code;
    return linkChunk(prepared, leaseOwner, plan, leaseMs);
  }
  if (cls === "RECIPIENT") {
    if (outcome.refused.length) for (const refusal of outcome.refused) plan.refused.set(recipients[refusal.index]?.dispatchIndex ?? refusal.index, refusal.code);
    else for (const r of recipients) plan.refused.set(r.dispatchIndex, outcome.code);
    plan.outcomeCode = outcome.code;
    return linkChunk(prepared, leaseOwner, plan, leaseMs);
  }
  if (cls === "SPLIT") {
    if (recipients.length === 1) {
      plan.refused.set(recipients[0].dispatchIndex, outcome.code);
      plan.outcomeCode = outcome.code;
      return linkChunk(prepared, leaseOwner, plan, leaseMs);
    }
    // One recipient at a time with each recipient's own key (identical to what the bulk call would store).
    plan.outcomeCode = `SPLIT:${outcome.code}`.slice(0, 64);
    let stopped: { code: string; cls: ReturnType<typeof classifyIntentRefusal> } | null = null;
    for (let i = 0; i < recipients.length; i += 1) {
      const recipient = recipients[i];
      if (stopped) { plan.returned.add(recipient.dispatchIndex); continue; }
      const single = chunkIntentRequest({ runId: run.id, facts: prepared.facts, purposeKey: prepared.purposeKey, idempotencyKey: keys[i], recipients: [recipient], variantKey: prepared.variantKey });
      const result = await callIntent(run.tenantId, single, input.intentDeps);
      if (result.kind === "ACCEPTED") continue;
      if (result.kind === "ERROR") { stopped = { code: "CHUNK_ERROR", cls: "WAIT" }; plan.returned.add(recipient.dispatchIndex); continue; }
      const c = classifyIntentRefusal(result.code);
      if (c === "RECIPIENT" || c === "SPLIT") plan.refused.set(recipient.dispatchIndex, result.code);
      else if (c === "RECONCILE") continue;
      else { stopped = { code: result.code, cls: c }; plan.returned.add(recipient.dispatchIndex); }
    }
    const linked = await linkChunk(prepared, leaseOwner, plan, leaseMs);
    if (stopped && linked.state === "CHUNK" && (stopped.cls === "STOP_CREDITS" || stopped.cls === "CAMPAIGN_FAULT")) {
      await workerScope(run.tenantId, tx => patchDispatchState(tx, run, { phase: "DISPATCHED", stopReason: stopped!.code, fault: stopped!.cls === "CAMPAIGN_FAULT" }, { releaseLease: true }));
    }
    return linked;
  }
  if (cls === "WAIT") return abandonChunk(prepared, leaseOwner, outcome.code, { wait: true });
  return abandonChunk(prepared, leaseOwner, outcome.code, { stop: true, fault: cls === "CAMPAIGN_FAULT" });
}

// ---------------------------------------------------------------------------------------------
// 3. Completion
// ---------------------------------------------------------------------------------------------
export type CompletionResult = { state: "NOT_DONE"; reason: string } | { state: "COMPLETED" | "PARTIAL" | "FAILED"; reason: string | null; counts: Record<string, number> };

/** Ends a DISPATCHING run once nothing is left to dispatch and nothing of it is queued or in flight. */
export async function completeRunIfSettled(input: { tenantId: string; runId: string; leaseOwner?: string; now?: Date }): Promise<CompletionResult> {
  const leaseOwner = input.leaseOwner ?? DEFAULT_OWNER;
  const now = input.now ?? new Date();
  return workerScope(input.tenantId, async tx => {
    const run = (await tx.query<RunRow>(`select ${RUN_COLUMNS} from "MarketingCampaignRun" r where r."tenantId" = $1 and r.id = $2 and r.status = 'DISPATCHING' for update skip locked`, [input.tenantId, input.runId])).rows[0];
    if (!run) return { state: "NOT_DONE", reason: "NOT_DISPATCHING" } as const;
    if (run.leaseOwner && run.leaseOwner !== leaseOwner && run.leaseLive === true) return { state: "NOT_DONE", reason: "LEASED" } as const;
    const dispatch = run.dispatchState ?? {};
    const facts = (await tx.query<{ ready: number; pending: number; open: number }>(
      `select (select count(*)::int from "MarketingCampaignRecipient" where "tenantId" = $1 and "runId" = $2 and status = 'READY' and eligibility = 'ELIGIBLE') as ready,
              (select count(*)::int from "MarketingCampaignRecipient" where "tenantId" = $1 and "runId" = $2 and status = 'PENDING') as pending,
              (select count(*)::int from "MarketingCampaignDispatchChunk" where "tenantId" = $1 and "runId" = $2 and status = 'SENDING') as open`,
      [input.tenantId, input.runId])).rows[0];
    if (facts.open > 0 || facts.pending > 0) return { state: "NOT_DONE", reason: "CHUNK_OPEN" } as const;
    if (dispatch.phase !== "DISPATCHED" && facts.ready > 0) return { state: "NOT_DONE", reason: "READY_LEFT" } as const;
    const statuses = (await tx.query<{ status: string; n: number; accepted: number }>(
      `select status, count(*)::int as n, count(*) filter (where "acceptedAt" is not null)::int as accepted from "CommunicationOutbox"
        where "tenantId" = $1 and "campaignRunId" = $2 group by status`, [input.tenantId, input.runId])).rows;
    const by = (status: string) => statuses.find(s => s.status === status)?.n ?? 0;
    if (by("QUEUED") + by("SENDING") > 0) return { state: "NOT_DONE", reason: "IN_FLIGHT" } as const;
    const dispatched = statuses.reduce((sum, s) => sum + s.n, 0);
    const accepted = statuses.reduce((sum, s) => sum + s.accepted, 0);
    const credits = (await tx.query<{ captured: string | null; released: string | null; held: string | null }>(
      `select sum(cr."capturedCredits") as captured, sum(cr."releasedCredits") as released,
              sum(case when cr.state = 'HELD' then cr."requestedCredits" else 0 end) as held
         from "CommunicationOutbox" o join "CommunicationCreditReservation" cr on cr."tenantId" = o."tenantId" and cr."intentRef" = o.id
        where o."tenantId" = $1 and o."campaignRunId" = $2`, [input.tenantId, input.runId])).rows[0];
    const tally = {
      dispatched, accepted, unknown: by("UNKNOWN_ACCEPTANCE"), failed: by("FAILED") + by("EXPIRED"), notDispatched: facts.ready,
      stopReason: (dispatch.stopReason as string | undefined) ?? null, fault: dispatch.fault === true,
    };
    const outcome = decideRunOutcome(tally);
    const counts: Record<string, number> = {
      ...Object.fromEntries(Object.entries(run.counts ?? {}).filter(([, v]) => typeof v === "number")) as Record<string, number>,
      dispatched, accepted, unknownAcceptance: tally.unknown, failed: tally.failed, suppressedAtSend: by("SUPPRESSED"), cancelledAtSend: by("CANCELLED"),
      notDispatched: facts.ready, refusedAtIntent: Number(dispatch.refused ?? 0), chunks: Number(dispatch.chunks ?? 0),
      creditsCaptured: Number(credits?.captured ?? 0), creditsReleased: Number(credits?.released ?? 0), creditsHeld: Number(credits?.held ?? 0),
    };
    // DO_NOT_EMAIL (owner decision 14 Dec 2026) as its own skip reason: at expansion (recipient rows or
    // record exclusions, once the shared loader reports it) and at intent (refused by the send intent).
    const dne = (await tx.query<{ n: number }>(
      `select ((select count(*) from "MarketingCampaignRecipient" where "tenantId" = $1 and "runId" = $2 and "exclusionReason" = 'DO_NOT_EMAIL')
             + (select count(*) from "MarketingCampaignAudienceExclusion" where "tenantId" = $1 and "runId" = $2 and reason = 'DO_NOT_EMAIL'))::int as n`,
      [input.tenantId, input.runId])).rows[0];
    // (Recipient rows refused at intent carry the code as their exclusionReason too, so they are in the first count.)
    counts.skippedDoNotEmail = Number(dne?.n ?? 0);
    const reasons: Record<string, unknown> = { ...(run.reasons ?? {}), refusedAtIntent: dispatch.refusedByCode ?? {} };
    // WP-3I: an A/B test run records its assignment; with held rows it gets its remainder run (DUE, released
    // at the end of the predeclared window, waiting for the winner), so the campaign stays RUNNING.
    let remainder: Awaited<ReturnType<typeof ensureRemainderRun>> = null;
    if (!isFollowUpKind(run.kind) && dispatch.ab) {
      counts.abHoldout = Number(dispatch.ab.holdout ?? 0);
      reasons.ab = { assigned: dispatch.ab.assigned ?? {}, holdout: Number(dispatch.ab.holdout ?? 0), testPercent: dispatch.ab.testPercent ?? null };
      const facts = outcome.status !== "FAILED" ? await loadVersionFacts(tx, input.tenantId, run.campaignId, run.versionId) : null;
      if (facts) remainder = await ensureRemainderRun(tx, run, facts, now);
      if (remainder) reasons.ab = { ...(reasons.ab as Record<string, unknown>), remainderRunId: remainder.id, windowEndsAt: remainder.windowEndsAt };
    }
    await tx.query(
      `update "MarketingCampaignRun" set status = $3, "statusReason" = $4, counts = $5::jsonb, reasons = $6::jsonb, "finishedAt" = now(),
              "leaseOwner" = null, "leaseUntil" = null, "updatedAt" = now()
        where "tenantId" = $1 and id = $2`, [input.tenantId, input.runId, outcome.status, outcome.reason, JSON.stringify(counts), JSON.stringify(reasons)]);
    await recordRunEvent(tx, { tenantId: input.tenantId, campaignId: run.campaignId, runId: run.id, kind: outcome.status, fromStatus: "DISPATCHING", toStatus: outcome.status, reason: outcome.reason, details: counts });
    // The campaign follows once its last active run has ended. Resend runs never move the campaign (they may
    // run after it COMPLETED) and don't keep it RUNNING; a remainder ends with the worse of its own and its
    // test run's outcome.
    const others = Number((await tx.query<{ n: number }>(
      `select count(*)::int as n from "MarketingCampaignRun" where "tenantId" = $1 and "campaignId" = $2 and id <> $3 and status = any($4::text[]) and kind <> 'RESEND'`,
      [input.tenantId, run.campaignId, run.id, ACTIVE_RUN_STATUSES])).rows[0].n);
    const campaign = await loadCampaignForRun(tx, input.tenantId, run.campaignId, false);
    if (!others && campaign && run.kind !== "RESEND" && campaign.status === "RUNNING") {
      const more = !!campaign.recurrence && !!campaign.nextOccurrenceAt;
      let campaignOutcome: "COMPLETED" | "PARTIAL" | "FAILED" = outcome.status;
      if (run.kind === "REMAINDER" && run.parentRunId) {
        const parent = (await tx.query<{ status: string }>(`select status from "MarketingCampaignRun" where "tenantId" = $1 and id = $2`, [input.tenantId, run.parentRunId])).rows[0]?.status;
        campaignOutcome = worseOutcome(outcome.status, parent);
      }
      await applySystemCampaignTransition(tx, input.tenantId, campaign.id, campaignActionForRunOutcome(campaignOutcome, more), { runId: run.id, reason: outcome.reason, now });
    }
    if (campaign && remainder) {
      await notifyCampaignPeople(tx, input.tenantId, campaign, {
        title: "A/B test sent",
        message: `"${campaign.name.slice(0, 120)}": the test versions were sent. ${remainder.held} recipients are waiting for the version you choose (results window ends ${remainder.windowEndsAt}).`,
        data: { kind: "COMM_CAMPAIGN_AB_TEST_SENT", campaignId: campaign.id, runId: run.id, remainderRunId: remainder.id, windowEndsAt: remainder.windowEndsAt },
      });
    }
    if (campaign) {
      await notifyCampaignPeople(tx, input.tenantId, campaign, {
        title: run.kind === "RESEND" ? `Resend ${outcome.status === "COMPLETED" ? "sent" : outcome.status === "PARTIAL" ? "partly sent" : "failed"}` : outcome.status === "COMPLETED" ? "Campaign sent" : outcome.status === "PARTIAL" ? "Campaign partly sent" : "Campaign failed",
        message: `"${campaign.name.slice(0, 120)}": ${accepted} accepted of ${dispatched} queued${outcome.reason ? ` (${outcome.reason})` : ""}.`,
        data: { kind: `COMM_CAMPAIGN_RUN_${outcome.status}`, campaignId: campaign.id, runId: run.id, reason: outcome.reason },
      });
    }
    return { state: outcome.status, reason: outcome.reason, counts } as const;
  });
}

// ---------------------------------------------------------------------------------------------
// 4. Account headroom, fair dispatch loop, stalled runs, the job body
// ---------------------------------------------------------------------------------------------
/**
 * The shared account's remaining campaign headroom for the rolling 24 hours (all tenants): WP-3K's
 * Super Admin quota setting minus the auth reserve and the transactional headroom, minus accepted (from
 * P1's comm.attempt_result when the CRM can read it, else the outbox) and queued tenant messages.
 */
export async function accountHeadroomNow() {
  return withClient(async client => {
    const settings = await loadReputationSettings(client);
    const status = await getAccountSendingStatus(client, settings);
    const queued = Number((await client.query<{ n: number }>(
      `select count(*)::int as n from "CommunicationOutbox" where dispatcher = 'COMM_SERVICE' and status in ('QUEUED', 'SENDING')
          and "nextAttemptAt" < clock_timestamp() + interval '50 years'`)).rows[0].n);
    const accepted = status.readable && status.accepted24h !== null
      ? status.accepted24h
      : Number((await client.query<{ n: number }>(`select count(*)::int as n from "CommunicationOutbox" where dispatcher = 'COMM_SERVICE' and "acceptedAt" > now() - interval '24 hours'`)).rows[0].n);
    return { headroom: accountCampaignHeadroom({ dailyQuota: settings.accountDailyQuota, accepted24h: accepted, queued }), dailyQuota: settings.accountDailyQuota, accepted24h: accepted, queued };
  });
}

export type DispatchSummary = {
  candidates: number; chunks: number; queued: number; refused: number; waiting: number; dispatched: number; completed: number; held: number;
  headroom: number; turns: Array<{ tenantId: string; runId: string; state: string; queued: number }>;
  /** WP-3P F4: run leases handed back at the end of the pass. */
  leasesReleased?: number;
};

/**
 * One pass: runs ready to dispatch, one chunk per tenant per turn (round-robin, tenants in order of their
 * oldest progress), until the time budget, the chunk limit or the account headroom is used up.
 */
export async function dispatchCampaignRuns(options: ExecutionOptions = {}): Promise<DispatchSummary> {
  const deadline = Date.now() + Math.max(1_000, Math.min(240_000, options.timeBudgetMs ?? 40_000));
  const maxChunks = Math.max(1, Math.min(10_000, Math.trunc(options.maxChunks ?? 500)));
  let { headroom } = await accountHeadroomNow();
  const summary: DispatchSummary = { candidates: 0, chunks: 0, queued: 0, refused: 0, waiting: 0, dispatched: 0, completed: 0, held: 0, headroom, turns: [] };
  const candidates = await queryAsSystem<{ runId: string; tenantId: string }>(
    `/* campaign dispatch discovery */ select r.id as "runId", r."tenantId" from "MarketingCampaignRun" r
       join "MarketingCampaign" c on c."tenantId" = r."tenantId" and c.id = r."campaignId" and c.engine = 'COMM_V1'
        and (c.status = 'RUNNING' or (r.kind = 'RESEND' and c.status in ('SCHEDULED', 'COMPLETED', 'PARTIAL')))
       join "Tenant" t on t.id = r."tenantId" and t.status = 'ACTIVE'
      where (r.status = 'DISPATCHING' or (r.status = 'EXPANDING' and r.cursor->>'phase' = 'EXPANDED'))
        and (r."leaseUntil" is null or r."leaseUntil" < now())
      order by coalesce(r."lastProgressAt", r."updatedAt") asc, r.id asc limit 200`);
  summary.candidates = candidates.length;
  const queue: Array<{ tenantId: string; runs: string[]; next: number }> = [];
  const byTenant = new Map<string, { tenantId: string; runs: string[]; next: number }>();
  for (const c of candidates) {
    let entry = byTenant.get(c.tenantId);
    if (!entry) { entry = { tenantId: c.tenantId, runs: [], next: 0 }; byTenant.set(c.tenantId, entry); queue.push(entry); }
    entry.runs.push(c.runId);
  }
  const touched = new Map<string, string>();
  while (queue.length && Date.now() < deadline && summary.chunks < maxChunks) {
    const tenant = queue.shift()!;
    const runId = tenant.runs[tenant.next % tenant.runs.length];
    tenant.next += 1;
    touched.set(runId, tenant.tenantId);
    let keep = false;
    try {
      const result = await dispatchRunChunk({ ...options, tenantId: tenant.tenantId, runId, headroom });
      if (summary.turns.length < 500) summary.turns.push({ tenantId: tenant.tenantId, runId, state: result.state, queued: result.state === "CHUNK" ? result.queued : 0 });
      if (result.state === "CHUNK") {
        summary.chunks += 1;
        summary.queued += result.queued;
        summary.refused += result.refused;
        headroom = Math.max(0, headroom - result.queued);
        keep = true;
      } else if (result.state === "DISPATCHED") {
        summary.dispatched += 1;
        const done = await completeRunIfSettled({ tenantId: tenant.tenantId, runId, leaseOwner: options.leaseOwner, now: options.now });
        if (done.state !== "NOT_DONE") summary.completed += 1;
      } else if (result.state === "ASSIGNING") keep = true;
      else if (result.state === "WAITING" || result.state === "RETRY") summary.waiting += 1;
      else if (result.state === "HELD") summary.held += 1;
    } catch (error) {
      logEvent("warn", "comm_campaign_dispatch.failed", { tenantId: tenant.tenantId, runId, ...errorFields(error) });
    }
    if (!keep) tenant.runs = tenant.runs.filter(id => id !== runId);
    if (tenant.runs.length) queue.push(tenant);
    if (headroom <= 0) break;
  }
  summary.headroom = headroom;
  // WP-3P F4: hand back the run leases this pass still holds, so the next pass (this worker or another) picks
  // the run up again at once instead of after the 120 s lease (which capped one run near 12/s).
  summary.leasesReleased = await releasePassLeases(touched, options.leaseOwner ?? DEFAULT_OWNER);
  return summary;
}

/**
 * WP-3P F4: clears the run lease of every run this pass dispatched for, where the lease is still this
 * owner's. It runs after the pass loop, so nothing of this owner is in flight for those runs any more:
 * every chunk was linked or abandoned (both under the lease fence), or left SENDING after an error.
 * Releasing is exactly what a WAITING turn already does, and the no-double-send guarantees do not depend
 * on the lease being held between passes:
 *   - a chunk's membership and order are frozen on the recipient rows before its intent call, and its
 *     idempotency keys are fixed (cr:<runId>:<chunkNo>), so whoever takes the run next finishes an open
 *     chunk from the outbox by key (WP-J answers duplicates, never a second row);
 *   - the next owner takes generation + 1, so a late linkChunk/abandonChunk of an older generation is fenced;
 *   - a crashed worker never reaches this point: its lease still expires after leaseMs (crash recovery as before).
 * The update is fenced on leaseOwner, so a lease another owner took (or a pause/cancel cleared) is untouched.
 */
export async function releasePassLeases(touched: ReadonlyMap<string, string>, leaseOwner: string): Promise<number> {
  let released = 0;
  for (const [runId, tenantId] of touched) {
    try {
      released += await workerScope(tenantId, async tx => (await tx.query(
        `update "MarketingCampaignRun" set "leaseOwner" = null, "leaseUntil" = null, "updatedAt" = now()
          where "tenantId" = $1 and id = $2 and "leaseOwner" = $3`, [tenantId, runId, leaseOwner])).rowCount ?? 0);
    } catch (error) {
      // The lease then simply expires (as before this fix).
      logEvent("warn", "comm_campaign_dispatch.lease_release_failed", { tenantId, runId, ...errorFields(error) });
    }
  }
  return released;
}

/** Runs whose dispatching stopped making progress: one alert per stall (notification, run history, log line). */
export async function detectStalledRuns(options: { now?: Date; stallAfterMs?: number } = {}) {
  const now = options.now ?? new Date();
  const stallAfterMs = options.stallAfterMs ?? STALL_AFTER_MS;
  const rows = await queryAsSystem<{ id: string; tenantId: string }>(
    `/* stalled campaign runs */ select r.id, r."tenantId" from "MarketingCampaignRun" r
      where r.status = 'DISPATCHING' and r."lastProgressAt" <= $1 and (r."stalledAlertAt" is null or r."stalledAlertAt" < r."lastProgressAt")
      order by r."lastProgressAt" limit 100`, [new Date(now.getTime() - stallAfterMs).toISOString()]);
  let alerted = 0;
  for (const row of rows) {
    try {
      const done = await workerScope(row.tenantId, async tx => {
        const run = (await tx.query<RunRow>(`select ${RUN_COLUMNS} from "MarketingCampaignRun" r where r."tenantId" = $1 and r.id = $2 and r.status = 'DISPATCHING' for update skip locked`, [row.tenantId, row.id])).rows[0];
        if (!run) return false;
        await tx.query(`update "MarketingCampaignRun" set "stalledAlertAt" = $3 where "tenantId" = $1 and id = $2`, [row.tenantId, row.id, now.toISOString()]);
        const waitingReason = (run.dispatchState?.waitingReason as string | undefined) ?? null;
        await recordRunEvent(tx, { tenantId: row.tenantId, campaignId: run.campaignId, runId: run.id, kind: "STALLED", reason: waitingReason,
          details: { lastProgressAt: toDate(run.lastProgressAt)?.toISOString() ?? null, queued: Number(run.dispatchState?.queued ?? 0) } });
        const campaign = await loadCampaignForRun(tx, row.tenantId, run.campaignId, false);
        if (campaign) {
          await notifyCampaignPeople(tx, row.tenantId, campaign, {
            title: "Campaign sending has stalled",
            message: `"${campaign.name.slice(0, 120)}" has made no sending progress for ${Math.round(stallAfterMs / 60_000)} minutes${waitingReason ? ` (waiting: ${waitingReason})` : ""}.`,
            data: { kind: "COMM_CAMPAIGN_RUN_STALLED", campaignId: campaign.id, runId: run.id, reason: waitingReason },
          });
        }
        logEvent("warn", "comm_campaign_run.stalled", { tenantId: row.tenantId, campaignId: run.campaignId, runId: run.id, waitingReason });
        return true;
      });
      if (done) alerted += 1;
    } catch (error) {
      logEvent("warn", "comm_campaign_run.stall_check_failed", { tenantId: row.tenantId, runId: row.id, ...errorFields(error) });
    }
  }
  return { examined: rows.length, alerted };
}

/** The job body: start due runs, release paused/cancelled messages, dispatch fairly, flag stalls. */
export async function processCampaignExecution(options: ExecutionOptions = {}) {
  const { releaseCampaignMessages } = await import("@/lib/server/communication-campaign-run-control");
  const started = await startDueCampaignRuns({ now: options.now });
  const released = await releaseCampaignMessages();
  const dispatched = await dispatchCampaignRuns(options);
  const stalled = await detectStalledRuns({ now: options.now });
  return { started, released, dispatched: { ...dispatched, turns: dispatched.turns.length }, stalled };
}
