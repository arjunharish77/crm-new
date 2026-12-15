import { randomUUID } from "crypto";
import type { Queryable } from "@/lib/db/query";
import { writeAuditRow } from "@/lib/server/audit-write";
import { checkSendingAllowance } from "@/lib/server/comm-reputation";
import {
  CampaignServiceError,
  applySystemCampaignTransition,
  campaignAuditor,
  parseCampaignInput,
  withCampaignAccess,
  type CampaignUser,
} from "@/lib/server/communication-campaigns";
import { cancelRuns, loadVersionFacts, recordRunEvent, senderDomainFor } from "@/lib/server/communication-campaign-run-control";
import { countResendCandidates, loadVariantTallies, runBudgetRemaining } from "@/lib/server/communication-campaign-followups";
import { abWinnerSchema, resendSchema, runCancelSchema } from "@/lib/communication-campaigns/schemas";
import { campaignActionForRunOutcome } from "@/lib/communication-campaigns/execution";
import {
  MANUAL_WINNER_LABEL,
  RESEND_MIN_DELAY_HOURS,
  abWindow,
  caveatsFor,
  earliestResendAt,
  isFollowUpKind,
  resendCaveat,
  ruleWinnerLabel,
  variantResults,
  type AbMetric,
  type ResendBasis,
} from "@/lib/communication-campaigns/ab-test";

// Communications P3 WP-3I (P3_PLAN §6.10; spec §14; P3-Q7, Q10, Q11, Q14, P3-12): what a person does with
// A/B tests and resends. Same access as every campaign route (feature keys, "Email campaigns: Manage" to
// change, either right to read, MARKETING) through communication-campaigns.ts withCampaignAccess.
//
//   getCampaignAbResults   per test run: the predeclared metric and window, per-variant recipients, messages,
//                          delivered, unique opens/clicks and the rate on each variant's own denominator, the
//                          difference from A in points, the fixed caveats; never a significance claim.
//   decideAbWinner         the author picks the version for the held recipients (Q10), by default after the
//                          window (choosing early is recorded), or sends nothing more ("skip").
//   previewResend / requestResend
//                          resend to apparent non-openers / non-clickers (Q11: unlimited): only for tracked
//                          marketing sends, each a new RESEND run linked to the original, at least 24 hours
//                          after the family's latest send, with the caveat acknowledged; it re-checks
//                          eligibility at send (the send intent's Do not Email / suppression checks) and
//                          shares the original run's budget (P3-12).
//   cancelFollowUpRun      cancels a resend or the remainder that hasn't finished (a resend may run after its
//                          campaign COMPLETED, when the campaign itself can't be paused or cancelled).
//   listCampaignRuns       the campaign's runs with their kind, parent and A/B facts (for the run views).
//
// Approval: a follow-up run sends the approved version's content to part of the approved audience within the
// original run's budget, so it is not approved again; the run start re-checks that the version is still the
// approved one (communication-campaign-run-control.ts recheckFollowUpApproval).

const FINAL_RUN = ["COMPLETED", "PARTIAL", "FAILED", "CANCELLED", "SKIPPED"];
const ACTIVE_RESEND = ["DUE", "PENDING", "EXPANDING", "DISPATCHING", "PAUSED", "HELD"];
const RESEND_PARENT_KINDS = ["ONE_TIME", "RECURRING", "REMAINDER"];
const RESEND_CAMPAIGN_STATUSES = ["RUNNING", "SCHEDULED", "COMPLETED", "PARTIAL"];

type RunFacts = {
  id: string; kind: string; status: string; statusReason: string | null; versionId: string; parentRunId: string | null;
  createdAt: Date | string; startedAt: Date | string | null; finishedAt: Date | string | null; releaseAt: Date | string | null;
  counts: Record<string, any> | null; reasons: Record<string, any> | null; dispatchState: Record<string, any> | null; executionOwnerId: string | null;
};
const RUN_FIELDS = `id, kind, status, "statusReason", "versionId", "parentRunId", "createdAt", "startedAt", "finishedAt", "releaseAt", counts, reasons, "dispatchState", "executionOwnerId"`;

const toDate = (value: Date | string | null | undefined) => (value ? (value instanceof Date ? value : new Date(value)) : null);
const iso = (value: Date | string | null | undefined) => toDate(value)?.toISOString() ?? null;

async function loadRun(tx: Queryable, tenantId: string, campaignId: string, runId: string, lock = false): Promise<RunFacts | null> {
  return (await tx.query<RunFacts>(
    `select ${RUN_FIELDS} from "MarketingCampaignRun" where "tenantId" = $1 and "campaignId" = $2 and id = $3${lock ? " for update" : ""}`,
    [tenantId, campaignId, runId])).rows[0] ?? null;
}

const METRIC_LABEL: Record<AbMetric, string> = { CLICKS: "Unique click rate", OPENS: "Unique open rate (estimate)", CONVERSIONS: "Attributed conversions" };

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------
export async function listCampaignRuns(user: CampaignUser, campaignId: string) {
  return withCampaignAccess(user, "read", campaignId, {}, async (tx, row, tenantId) => {
    const runs = (await tx.query<RunFacts>(
      `select ${RUN_FIELDS} from "MarketingCampaignRun" where "tenantId" = $1 and "campaignId" = $2 order by "createdAt" desc limit 200`, [tenantId, row.id])).rows;
    return {
      runs: runs.map(run => ({
        id: run.id, kind: run.kind, parentRunId: run.parentRunId, status: run.status, statusReason: run.statusReason, versionId: run.versionId,
        createdAt: iso(run.createdAt), startedAt: iso(run.startedAt), finishedAt: iso(run.finishedAt), releaseAt: run.status === "DUE" ? iso(run.releaseAt) : null,
        counts: run.counts ?? {}, waitingReason: run.dispatchState?.waitingReason ?? null,
        ab: run.dispatchState?.ab ? { assigned: run.dispatchState.ab.assigned ?? {}, holdout: Number(run.dispatchState.ab.holdout ?? 0), testPercent: run.dispatchState.ab.testPercent ?? null } : null,
        winner: run.kind === "REMAINDER" ? (run.reasons?.winner ?? null) : undefined,
        resendBasis: run.kind === "RESEND" ? (run.reasons?.basis ?? null) : undefined,
      })),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// A/B results
// ---------------------------------------------------------------------------------------------
export async function getCampaignAbResults(user: CampaignUser, campaignId: string, now = new Date()) {
  return withCampaignAccess(user, "read", campaignId, {}, async (tx, row, tenantId) => {
    const runs = (await tx.query<RunFacts>(
      `select ${RUN_FIELDS} from "MarketingCampaignRun" where "tenantId" = $1 and "campaignId" = $2 and kind in ('ONE_TIME', 'RECURRING')
        order by "createdAt" desc limit 20`, [tenantId, row.id])).rows;
    const tests = [];
    for (const run of runs) {
      const facts = await loadVersionFacts(tx, tenantId, row.id, run.versionId);
      const ab = facts?.abTest;
      if (!facts || !ab) continue;
      const remainder = (await tx.query<RunFacts>(
        `select ${RUN_FIELDS} from "MarketingCampaignRun" where "tenantId" = $1 and "parentRunId" = $2 and kind = 'REMAINDER'`, [tenantId, run.id])).rows[0] ?? null;
      const finished = run.status === "COMPLETED" || run.status === "PARTIAL";
      const window = abWindow({ testFinishedAt: finished ? toDate(run.finishedAt) : null, windowHours: ab.windowHours, now });
      const until = window.ended && window.endsAt ? window.endsAt : now;
      const keys = facts.variants.map(v => v.key);
      const results = variantResults(await loadVariantTallies(tx, tenantId, run.id, keys, until), ab.metric);
      tests.push({
        runId: run.id,
        runStatus: run.status,
        metric: ab.metric,
        metricLabel: METRIC_LABEL[ab.metric],
        windowHours: ab.windowHours,
        window: { startsAt: iso(window.startsAt), endsAt: iso(window.endsAt), ended: window.ended },
        testPercent: ab.testPercent,
        holdout: Number(run.dispatchState?.ab?.holdout ?? run.counts?.abHoldout ?? 0),
        winnerRule: ab.winnerRule,
        ruleLabel: ab.winnerRule === "HIGHEST_RATE" ? ruleWinnerLabel(ab.metric, ab.windowHours) : null,
        variants: results.map(result => {
          const variant = facts.variants.find(v => v.key === result.key);
          return { ...result, subject: variant?.subject ?? null, templateId: variant?.templateId ?? null, senderIdentityId: variant?.senderIdentityId ?? null };
        }),
        remainder: remainder ? { runId: remainder.id, status: remainder.status, releaseAt: remainder.status === "DUE" ? iso(remainder.releaseAt) : null, winner: remainder.reasons?.winner ?? null, held: Number(remainder.reasons?.held ?? 0) } : null,
        caveats: caveatsFor(ab.metric),
        countedUntil: until.toISOString(),
      });
    }
    return { tests };
  });
}

// ---------------------------------------------------------------------------------------------
// The winner (Q10: the author picks; "skip" sends nothing more)
// ---------------------------------------------------------------------------------------------
async function followCampaignAfterRemainder(tx: Queryable, row: { tenantId: string; id: string; status: string; recurrence?: unknown; nextOccurrenceAt?: unknown }, parentStatus: string, now: Date, runId: string) {
  if (row.status !== "RUNNING") return null;
  const others = Number((await tx.query<{ n: number }>(
    `select count(*)::int as n from "MarketingCampaignRun" where "tenantId" = $1 and "campaignId" = $2 and kind <> 'RESEND'
       and status in ('DUE', 'PENDING', 'EXPANDING', 'DISPATCHING', 'PAUSED')`, [row.tenantId, row.id])).rows[0].n);
  if (others) return null;
  const outcome = parentStatus === "PARTIAL" ? "PARTIAL" : parentStatus === "FAILED" ? "FAILED" : "COMPLETED";
  return applySystemCampaignTransition(tx, row.tenantId, row.id, campaignActionForRunOutcome(outcome, !!row.recurrence && !!row.nextOccurrenceAt), { runId, reason: "AB_REMAINDER_SKIPPED", now });
}

export async function decideAbWinner(user: CampaignUser, campaignId: string, body: unknown, now = new Date()) {
  const input = parseCampaignInput(abWinnerSchema, body);
  return withCampaignAccess(user, "manage", campaignId, { lock: true }, async (tx, row, tenantId) => {
    const remainder = (await tx.query<RunFacts>(
      `select ${RUN_FIELDS} from "MarketingCampaignRun" where "tenantId" = $1 and "campaignId" = $2 and kind = 'REMAINDER' and status = 'DUE'
        order by "createdAt" desc limit 1 for update`, [tenantId, row.id])).rows[0];
    if (!remainder || !remainder.parentRunId) throw new CampaignServiceError("AB_NOT_CONFIGURED");
    if (remainder.reasons?.winner?.variantKey) throw new CampaignServiceError("AB_WINNER_ALREADY_CHOSEN");
    const parent = await loadRun(tx, tenantId, row.id, remainder.parentRunId);
    if (!parent || (parent.status !== "COMPLETED" && parent.status !== "PARTIAL")) throw new CampaignServiceError("AB_TEST_NOT_FINISHED");
    const reason = input.reason?.trim() || null;
    if (input.action === "skip") {
      await cancelRuns(tx, row, [remainder.id], { actorId: user.id, reason: "AB_REMAINDER_SKIPPED" });
      await writeAuditRow(campaignAuditor(user), {
        action: "COMM_CAMPAIGN_AB_REMAINDER_SKIPPED", entityType: "MARKETING_CAMPAIGN", entityId: row.id,
        diff: { remainderRunId: remainder.id, testRunId: parent.id, held: Number(remainder.reasons?.held ?? 0), reason },
      }, tx);
      const followed = await followCampaignAfterRemainder(tx, row, parent.status, now, remainder.id);
      return { remainderRunId: remainder.id, skipped: true, campaignStatus: followed?.status ?? row.status };
    }
    const facts = await loadVersionFacts(tx, tenantId, row.id, remainder.versionId);
    if (!facts?.abTest || !facts.variants.some(v => v.key === input.variantKey)) throw new CampaignServiceError("AB_VARIANT_UNKNOWN");
    const windowEndsAt = toDate(remainder.reasons?.ab?.windowEndsAt);
    const early = !!windowEndsAt && now.getTime() < windowEndsAt.getTime();
    if (early && input.early !== true) throw new CampaignServiceError("AB_WINDOW_OPEN", { earliestAt: windowEndsAt!.toISOString() });
    // What the author saw when choosing (counts and rates only), kept with the choice.
    const results = variantResults(await loadVariantTallies(tx, tenantId, parent.id, facts.variants.map(v => v.key), early ? now : windowEndsAt ?? now), facts.abTest.metric)
      .map(r => ({ key: r.key, delivered: r.delivered, metricCount: r.metricCount, rate: r.rate }));
    const winner = { variantKey: input.variantKey, method: "MANUAL", label: MANUAL_WINNER_LABEL, selectedBy: user.id, selectedAt: now.toISOString(), early, reason, metric: facts.abTest.metric, resultsAtSelection: results };
    await tx.query(
      `update "MarketingCampaignRun" set reasons = coalesce(reasons, '{}'::jsonb) || $3::jsonb, "releaseAt" = $4, "statusReason" = 'WINNER_SELECTED', "updatedAt" = now()
        where "tenantId" = $1 and id = $2 and status = 'DUE'`, [tenantId, remainder.id, JSON.stringify({ winner }), now.toISOString()]);
    await recordRunEvent(tx, { tenantId, campaignId: row.id, runId: remainder.id, kind: "WINNER_SELECTED", reason: "MANUAL", details: { variantKey: input.variantKey, early, metric: facts.abTest.metric } });
    await writeAuditRow(campaignAuditor(user), {
      action: "COMM_CAMPAIGN_AB_WINNER_SELECTED", entityType: "MARKETING_CAMPAIGN", entityId: row.id,
      diff: { remainderRunId: remainder.id, testRunId: parent.id, variantKey: input.variantKey, method: "MANUAL", early, reason, metric: facts.abTest.metric },
    }, tx);
    return { remainderRunId: remainder.id, winner, held: Number(remainder.reasons?.held ?? 0) };
  });
}

// ---------------------------------------------------------------------------------------------
// Resends (Q11)
// ---------------------------------------------------------------------------------------------
type ResendContext = { parent: RunFacts; problems: string[]; earliestAt: Date; active: boolean; previous: number; budgetRemaining: number | null; estimated: number };

async function resendContext(tx: Queryable, row: { tenantId: string; id: string; status: string; approvedVersionId?: string | null }, parentRunId: string, basis: ResendBasis, now: Date): Promise<ResendContext> {
  const parent = await loadRun(tx, row.tenantId, row.id, parentRunId);
  if (!parent) throw new CampaignServiceError("RUN_NOT_FOUND");
  const problems: string[] = [];
  if (!RESEND_PARENT_KINDS.includes(parent.kind)) problems.push("RESEND_OF_RESEND_NOT_ALLOWED");
  if (parent.status !== "COMPLETED" && parent.status !== "PARTIAL") problems.push("RESEND_PARENT_NOT_FINISHED");
  if (!RESEND_CAMPAIGN_STATUSES.includes(row.status)) problems.push("RESEND_CAMPAIGN_STATE");
  if (row.approvedVersionId !== parent.versionId) problems.push("RESEND_VERSION_NOT_APPROVED");
  const facts = await loadVersionFacts(tx, row.tenantId, row.id, parent.versionId);
  if (!facts || (facts.content.category ?? "MARKETING") !== "MARKETING") problems.push("RESEND_MARKETING_ONLY");
  // "Not opened" only means something when opens and clicks were tracked (Q7: on by default for marketing).
  if (!facts || facts.trackingMode !== "ON") problems.push("RESEND_REQUIRES_TRACKING");
  if (facts) {
    // P3_PLAN §6.11: a RESTRICTED (or paused) workspace or sending domain has resends disabled.
    const domainId = await senderDomainFor(tx, row.tenantId, facts.senderIdentityId);
    const allowance = await checkSendingAllowance(tx, { tenantId: row.tenantId, category: "MARKETING", count: 1, domainId });
    if (!allowance.ok && allowance.code !== "DAILY_CAP_EXCEEDED" && allowance.code !== "DOMAIN_DAILY_CAP_EXCEEDED") problems.push(allowance.code);
  }
  const budgetRemaining = await runBudgetRemaining(tx, row.tenantId, parent.id, facts?.budgetCredits ?? null);
  if (budgetRemaining !== null && budgetRemaining <= 0) problems.push("RESEND_BUDGET_EXHAUSTED");
  const family = (await tx.query<{ latest: Date | string | null; active: number; previous: number }>(
    `select max(coalesce("finishedAt", "startedAt", "scheduledFor", "createdAt")) filter (where id = $2 or status not in ('CANCELLED', 'SKIPPED') or "startedAt" is not null) as latest,
            count(*) filter (where kind = 'RESEND' and status = any($3::text[]))::int as active,
            count(*) filter (where kind = 'RESEND')::int as previous
       from "MarketingCampaignRun" where "tenantId" = $1 and (id = $2 or ("parentRunId" = $2 and kind = 'RESEND'))`,
    [row.tenantId, parent.id, ACTIVE_RESEND])).rows[0];
  const latest = toDate(family?.latest) ?? toDate(parent.finishedAt) ?? now;
  const estimated = problems.includes("RESEND_PARENT_NOT_FINISHED") ? 0 : await countResendCandidates(tx, row.tenantId, parent.id, basis);
  return { parent, problems, earliestAt: earliestResendAt(latest), active: Number(family?.active ?? 0) > 0, previous: Number(family?.previous ?? 0), budgetRemaining, estimated };
}

export async function previewResend(user: CampaignUser, campaignId: string, parentRunId: string, basisValue: string | null, now = new Date()) {
  const basis: ResendBasis = basisValue === "NOT_CLICKED" ? "NOT_CLICKED" : "NOT_OPENED";
  return withCampaignAccess(user, "manage", campaignId, {}, async (tx, row) => {
    const ctx = await resendContext(tx, row, parentRunId, basis, now);
    return {
      parentRunId: ctx.parent.id, basis, caveat: resendCaveat(basis), minDelayHours: RESEND_MIN_DELAY_HOURS,
      earliestAt: new Date(Math.max(ctx.earliestAt.getTime(), now.getTime())).toISOString(), estimatedRecipients: ctx.estimated,
      budgetRemaining: ctx.budgetRemaining, previousResends: ctx.previous, resendInProgress: ctx.active, problems: ctx.problems,
    };
  });
}

export async function requestResend(user: CampaignUser, campaignId: string, parentRunId: string, body: unknown, now = new Date()) {
  const input = parseCampaignInput(resendSchema, body);
  if (input.acknowledgeCaveat !== true) throw new CampaignServiceError("RESEND_CAVEAT_NOT_ACKNOWLEDGED");
  return withCampaignAccess(user, "manage", campaignId, { lock: true }, async (tx, row, tenantId) => {
    const ctx = await resendContext(tx, row, parentRunId, input.basis, now);
    if (ctx.problems.length) throw new CampaignServiceError("RESEND_NOT_AVAILABLE", { errors: ctx.problems });
    if (ctx.active) throw new CampaignServiceError("RESEND_IN_PROGRESS");
    const earliest = new Date(Math.max(ctx.earliestAt.getTime(), now.getTime()));
    const sendAt = input.sendAt ? new Date(input.sendAt) : earliest;
    if (sendAt.getTime() < ctx.earliestAt.getTime()) throw new CampaignServiceError("RESEND_TOO_EARLY", { earliestAt: ctx.earliestAt.toISOString() });
    const sequence = ctx.previous + 1;
    const id = randomUUID();
    const caveat = resendCaveat(input.basis);
    const inserted = (await tx.query<{ id: string }>(
      `insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", kind, "parentRunId", "occurrenceKey", "idempotencyKey", "scheduledFor", status,
         "statusReason", "executionOwnerId", "releaseAt", reasons, "createdAt", "updatedAt")
       values ($1, $2, $3, $4, 'RESEND', $5, $6, $6, $7, 'DUE', 'RESEND_REQUESTED', $8, $7, $9::jsonb, now(), now())
       on conflict do nothing returning id`,
      [id, tenantId, row.id, ctx.parent.versionId, ctx.parent.id, `resend:${ctx.parent.id}:${sequence}`, sendAt.toISOString(), user.id,
        JSON.stringify({ basis: input.basis, sequence, requestedBy: user.id, caveatAcknowledgedAt: now.toISOString(), caveat, minDelayHours: RESEND_MIN_DELAY_HOURS, estimatedAtRequest: ctx.estimated })])).rows[0];
    if (!inserted) throw new CampaignServiceError("RESEND_IN_PROGRESS");
    await writeAuditRow(campaignAuditor(user), {
      action: "COMM_CAMPAIGN_RESEND_REQUESTED", entityType: "MARKETING_CAMPAIGN", entityId: row.id,
      diff: { runId: id, parentRunId: ctx.parent.id, basis: input.basis, sequence, sendAt: sendAt.toISOString(), estimatedRecipients: ctx.estimated, caveatAcknowledged: true },
    }, tx);
    return { run: { id, kind: "RESEND", parentRunId: ctx.parent.id, sequence, releaseAt: sendAt.toISOString(), status: "DUE" }, caveat, estimatedRecipients: ctx.estimated, budgetRemaining: ctx.budgetRemaining };
  });
}

// ---------------------------------------------------------------------------------------------
// Cancel one follow-up run
// ---------------------------------------------------------------------------------------------
export async function cancelFollowUpRun(user: CampaignUser, campaignId: string, runId: string, body: unknown, now = new Date()) {
  const input = parseCampaignInput(runCancelSchema, body ?? {});
  return withCampaignAccess(user, "manage", campaignId, { lock: true }, async (tx, row, tenantId) => {
    const run = await loadRun(tx, tenantId, row.id, runId, true);
    if (!run) throw new CampaignServiceError("RUN_NOT_FOUND");
    if (!isFollowUpKind(run.kind) || FINAL_RUN.includes(run.status)) throw new CampaignServiceError("RUN_NOT_CANCELLABLE");
    const reason = input.reason?.trim() || null;
    const summary = await cancelRuns(tx, row, [run.id], { actorId: user.id, reason: reason ? "RUN_CANCELLED" : null });
    await writeAuditRow(campaignAuditor(user), {
      action: "COMM_CAMPAIGN_RUN_CANCELLED", entityType: "MARKETING_CAMPAIGN", entityId: row.id,
      diff: { runId: run.id, kind: run.kind, parentRunId: run.parentRunId, fromStatus: run.status, reason, cancelledMessages: summary.cancelled, parked: summary.parked },
    }, tx);
    let campaignStatus = row.status;
    if (run.kind === "REMAINDER" && run.parentRunId) {
      const parent = await loadRun(tx, tenantId, row.id, run.parentRunId);
      campaignStatus = (await followCampaignAfterRemainder(tx, row, parent?.status ?? "COMPLETED", now, run.id))?.status ?? row.status;
    }
    return { runId: run.id, status: "CANCELLED", cancelledMessages: summary.cancelled, campaignStatus };
  });
}
