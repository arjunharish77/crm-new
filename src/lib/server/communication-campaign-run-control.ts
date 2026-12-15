import { randomUUID } from "crypto";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { COMMUNICATION_ENTRY_POINTS, decideTenantCommunicationGate } from "@/lib/communication-gates/registry";
import { checkSendingAllowance } from "@/lib/server/comm-reputation";
import { findPriceVersion, loadCreditAccount } from "@/lib/server/comm-credits";
import { lockTenantRow, writeRow } from "@/lib/server/comm-rows";
import { listCampaignApprovalRequests, recheckRunApprovalForRun } from "@/lib/server/communication-approvals";
import { recheckRunApproval, type RunApprovalRecheck } from "@/lib/communication-approvals/policy";
import type { AbTestConfig } from "@/lib/communication-campaigns/ab-test";
import { effectiveQuietHours, quietHoursReleaseAt } from "@/lib/communication-campaigns/schedule";
import { INLINE_CANCEL_LIMIT, PARK_YEARS } from "@/lib/communication-campaigns/execution";

// Communications P3 WP-3F (P3_PLAN §6.1, §6.5, §6.8; spec §14): run control shared by the person-facing
// campaign transitions (communication-campaigns.ts) and the execution jobs
// (communication-campaign-execution.ts). It never imports communication-campaigns.ts (no import cycle).
//
//   runStartChecks       the re-checks before a run starts (scheduled DUE run, or a launch): the approval
//                        recheck (WP-3H recheckRunApprovalForRun), MARKETING on, the WP-A gate with the
//                        CAMPAIGN entry point (stop, workspace active, EMAIL + BULK + CAMPAIGNS keys, enforced
//                        reputation), WP-3K checkSendingAllowance (reputation state), credit account + price.
//   createLaunchRun      "send now": one DUE run for the approved version (the start job starts it).
//   onCampaignPaused / onCampaignCancelled / onCampaignResumed
//                        called by the one guarded transition function, in the person's transaction: pause
//                        and cancel stop pending work and release reservations of messages no claim has taken
//                        (spec §14: never touch accepted or in-flight ones); resume re-checks and continues.
//   releaseCampaignMessages
//                        the job half of pause/cancel: queued messages of paused or cancelled runs (and the
//                        ones parked by the person's transaction beyond INLINE_CANCEL_LIMIT) are cancelled
//                        through comm-rows writeRow, so WP-I releases their credits in the same transaction.
//
// How "not yet claimed" is guaranteed: a queued message is cancelled only under its own row lock while it is
// still QUEUED (comm-rows lockTenantRow + the guarded writeRow); a claim in progress holds that lock, and once
// it commits the row is SENDING and is left alone. Parking (nextAttemptAt far in the future, one statement)
// makes every remaining queued message of the run unclaimable at once, before the bounded cancellation.
//
// Nothing here sends. Every statement names "tenantId" and runs on the caller's tenant transaction.

export type RunEventKind =
  | "STARTED" | "HELD" | "DISPATCHING" | "CHUNK" | "CHUNK_REFUSED" | "WAITING" | "PAUSED" | "RESUMED"
  | "CANCELLED" | "STALLED" | "COMPLETED" | "PARTIAL" | "FAILED" | "SKIPPED" | "RECOVERED" | "RELEASED"
  // WP-3I (migration 0200): A/B buckets assigned, a remainder waiting for its winner, the winner chosen,
  // a follow-up run's recipients written.
  | "VARIANTS_ASSIGNED" | "AWAITING_WINNER" | "WINNER_SELECTED" | "MATERIALIZED";

/** One append-only history row (counts and reason codes only; never addresses or content). */
export async function recordRunEvent(tx: Queryable, event: {
  tenantId: string; campaignId: string; runId: string; kind: RunEventKind;
  fromStatus?: string | null; toStatus?: string | null; reason?: string | null; details?: Record<string, unknown>;
}) {
  await tx.query(
    `insert into "MarketingCampaignRunEvent" (id, "tenantId", "campaignId", "runId", kind, "fromStatus", "toStatus", reason, details)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [randomUUID(), event.tenantId, event.campaignId, event.runId, event.kind, event.fromStatus ?? null, event.toStatus ?? null,
      event.reason ? event.reason.slice(0, 64) : null, JSON.stringify(event.details ?? {})]);
}

/** A worker transaction scoped to one workspace (restricted runtime login when ENFORCE_TENANT_RLS=true). Never borrows a person. */
export function workerScope<T>(tenantId: string, work: (tx: Queryable) => Promise<T>): Promise<T> {
  return runWithTenantContext({ tenantId, userId: null, roleId: null, requestId: getTenantContext()?.requestId }, () =>
    withTransaction({ id: "", tenantId, roleId: null }, async tx => {
      await tx.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true), set_config('app.role_id', '', true)", [tenantId]);
      return work(tx);
    }));
}

// ---------------------------------------------------------------------------------------------
// Version facts
// ---------------------------------------------------------------------------------------------
export type VariantFacts = { key: string; senderIdentityId: string | null; templateId: string | null; subject: string | null };

export type VersionFacts = {
  versionId: string;
  content: Record<string, any>;
  /** Variant A's sender / template / subject (the single-variant fields WP-3F used). */
  senderIdentityId: string | null;
  templateId: string | null;
  subject: string | null;
  body: string;
  trackingMode: "ON" | "OFF";
  utm: Record<string, string>;
  maxRecipients: number | null;
  budgetCredits: number | null;
  quietHours: unknown;
  missedRunPolicy: { lateSend?: boolean; lateSendMaxMinutes?: number } | null;
  recurring: boolean;
  /** WP-3I: every variant of the version in key order (one entry, A, unless it is an A/B test). */
  variants: VariantFacts[];
  /** WP-3I: the frozen A/B settings, or null. */
  abTest: AbTestConfig | null;
};

function intOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

export async function loadVersionFacts(tx: Queryable, tenantId: string, campaignId: string, versionId: string): Promise<VersionFacts | null> {
  const row = (await tx.query<{ content: Record<string, any> }>(
    `select content from "MarketingCampaignVersion" where "tenantId" = $1 and "campaignId" = $2 and id = $3`, [tenantId, campaignId, versionId])).rows[0];
  if (!row) return null;
  const content = row.content ?? {};
  const variant = Array.isArray(content.variants) ? content.variants.find((v: { key?: string }) => v?.key === "A") ?? content.variants[0] ?? {} : {};
  const variants: VariantFacts[] = (Array.isArray(content.variants) ? content.variants : [variant])
    .filter((v: { key?: unknown }) => typeof v?.key === "string" && /^[A-E]$/.test(v.key as string))
    .map((v: Record<string, any>) => ({ key: v.key, senderIdentityId: v.senderIdentityId ?? null, templateId: v.templateId ?? null, subject: v.subject ?? null }))
    .sort((a: VariantFacts, b: VariantFacts) => a.key.localeCompare(b.key));
  const abTest = variants.length >= 2 && content.abTest && typeof content.abTest === "object" ? (content.abTest as AbTestConfig) : null;
  const utm: Record<string, string> = {};
  for (const [key, value] of Object.entries((content.utmDefaults ?? {}) as Record<string, unknown>)) {
    if (/^utm_(source|medium|campaign|term|content)$/.test(key) && typeof value === "string" && value.trim() && value.length <= 200) utm[key] = value;
  }
  return {
    versionId,
    content,
    senderIdentityId: variant.senderIdentityId ?? null,
    templateId: variant.templateId ?? null,
    subject: variant.subject ?? null,
    body: typeof content.body === "string" ? content.body : "",
    trackingMode: content.trackingMode === "OFF" ? "OFF" : "ON",
    utm,
    maxRecipients: intOrNull(content.caps?.maxRecipients),
    budgetCredits: intOrNull(content.caps?.budgetCredits),
    quietHours: content.quietHours ?? null,
    missedRunPolicy: content.schedule?.missedRunPolicy ?? null,
    recurring: !!content.schedule?.recurrence,
    variants: variants.length ? variants : [{ key: "A", senderIdentityId: variant.senderIdentityId ?? null, templateId: variant.templateId ?? null, subject: variant.subject ?? null }],
    abTest,
  };
}

/** One variant's facts (falls back to A). */
export function variantFacts(facts: VersionFacts, key: string | null | undefined): VariantFacts {
  const list = facts.variants?.length ? facts.variants : [{ key: "A", senderIdentityId: facts.senderIdentityId, templateId: facts.templateId, subject: facts.subject }];
  return list.find(v => v.key === key) ?? list.find(v => v.key === "A") ?? list[0];
}

/** The sending domain of the version's sender (or the workspace's default MARKETING sender). Null = unknown. */
export async function senderDomainFor(tx: Queryable, tenantId: string, senderIdentityId: string | null): Promise<string | null> {
  const row = (await tx.query<{ domainId: string | null }>(
    senderIdentityId
      ? `select "domainId" from "SenderIdentity" where "tenantId" = $1 and id = $2 and channel = 'EMAIL'`
      : `select s."domainId" from "CommunicationSenderDefault" d join "SenderIdentity" s on s."tenantId" = d."tenantId" and s.id = d."senderId"
          where d."tenantId" = $1 and d.channel = 'EMAIL' and d.category = 'MARKETING'`,
    senderIdentityId ? [tenantId, senderIdentityId] : [tenantId])).rows[0];
  return row?.domainId ?? null;
}

// ---------------------------------------------------------------------------------------------
// Start checks
// ---------------------------------------------------------------------------------------------
export type StartCheck = { ok: true; domainId: string | null } | { ok: false; reason: string };

/**
 * Everything re-checked before a run starts, in this order (first failure wins):
 * approval recheck (WP-3H: still approved, the run's version, hash, complete levels) -> MARKETING module ->
 * WP-A gate for the CAMPAIGN entry point (emergency stop, workspace active, EMAIL + BULK + CAMPAIGNS keys,
 * enforced reputation of the workspace and the sender's domain) -> WP-3K checkSendingAllowance (reputation
 * state; a full warm-up cap is not a hold, dispatch waits for it) -> credit account and a price in force.
 */
export async function runStartChecks(tx: Queryable, input: { tenantId: string; campaignId: string; versionId: string; now: Date; followUp?: boolean }): Promise<StartCheck> {
  const { tenantId, campaignId, versionId, now } = input;
  const approval = input.followUp
    ? await recheckFollowUpApproval(tx, { tenantId, campaignId, runVersionId: versionId })
    : await recheckRunApprovalForRun(tx, { tenantId, campaignId, runVersionId: versionId });
  if (!approval.ok) return { ok: false, reason: approval.reason };
  if (!(await isModuleEnabledForTenant(tenantId, "MARKETING", tx))) return { ok: false, reason: "MODULE_DISABLED" };
  const facts = await loadVersionFacts(tx, tenantId, campaignId, versionId);
  if (!facts) return { ok: false, reason: "RUN_VERSION_NOT_APPROVED" };
  const domainId = await senderDomainFor(tx, tenantId, facts.senderIdentityId);
  // WP-3I: sender variants (spec §14) may send from other domains; each one's gate and reputation is checked.
  const domains = [domainId];
  for (const variant of facts.variants) {
    if (variant.key === "A" || variant.senderIdentityId === facts.senderIdentityId) continue;
    const other = await senderDomainFor(tx, tenantId, variant.senderIdentityId);
    if (!domains.includes(other)) domains.push(other);
  }
  const snapshot = await loadTenantCommunicationGateSnapshot(tx, tenantId);
  for (const domain of domains) {
    const gate = decideTenantCommunicationGate(snapshot, { features: COMMUNICATION_ENTRY_POINTS.CAMPAIGN, category: "MARKETING", domainId: domain, now });
    if (!gate.ok) return { ok: false, reason: gate.code === "FEATURE_UNAVAILABLE" ? "FEATURE_DISABLED" : gate.code };
    const allowance = await checkSendingAllowance(tx, { tenantId, category: "MARKETING", count: 1, domainId: domain });
    if (!allowance.ok && allowance.code !== "DAILY_CAP_EXCEEDED" && allowance.code !== "DOMAIN_DAILY_CAP_EXCEEDED") return { ok: false, reason: allowance.code };
  }
  const account = await loadCreditAccount(tx, tenantId);
  if (!account) return { ok: false, reason: "CREDIT_ACCOUNT_MISSING" };
  if (!(await findPriceVersion(tx, tenantId, account.currency, now))) return { ok: false, reason: "PRICE_NOT_CONFIGURED" };
  return { ok: true, domainId };
}

/**
 * WP-3I follow-up runs (remainder, resend): the same WP-3H recheck (approved version, hash, complete
 * levels), except that a campaign whose sending finished COMPLETED or PARTIAL still counts as approved for a
 * resend of its approved version: the resend sends exactly the approved content to part of the approved
 * audience within the original run's budget (P3-12).
 */
export async function recheckFollowUpApproval(tx: Queryable, input: { tenantId: string; campaignId: string; runVersionId: string }): Promise<RunApprovalRecheck> {
  const campaign = (await tx.query<{ status: string; approvedVersionId: string | null; approvalBasis: string | null; approvedBy: string | null; engine: string }>(
    `select status, "approvedVersionId", "approvalBasis", "approvedBy", engine from "MarketingCampaign" where "tenantId" = $1 and id = $2`,
    [input.tenantId, input.campaignId])).rows[0];
  if (!campaign || campaign.engine !== "COMM_V1") return { ok: false, reason: "CAMPAIGN_NOT_APPROVED" };
  if (campaign.status !== "COMPLETED" && campaign.status !== "PARTIAL") return recheckRunApprovalForRun(tx, input);
  const versions = (await tx.query<{ id: string; contentHash: string; content: Record<string, unknown> }>(
    `select id, "contentHash", content from "MarketingCampaignVersion" where "tenantId" = $1 and "campaignId" = $2 and id = any($3::text[])`,
    [input.tenantId, input.campaignId, [input.runVersionId, campaign.approvedVersionId].filter(Boolean)])).rows;
  const runVersion = versions.find(v => v.id === input.runVersionId);
  if (!runVersion) return { ok: false, reason: "RUN_VERSION_NOT_APPROVED" };
  const requests = await listCampaignApprovalRequests(tx, input.tenantId, input.campaignId);
  const iso = (value: unknown) => (value ? (value instanceof Date ? value.toISOString() : String(value)) : null);
  return recheckRunApproval({
    campaign: { ...campaign, status: "RUNNING" },
    approvedVersion: versions.find(v => v.id === campaign.approvedVersionId) ?? null,
    runVersion,
    requests: requests.map(r => ({ versionId: r.versionId, contentHash: r.contentHash, level: r.level, levelCount: r.levelCount, status: r.status, decidedBy: r.decidedBy, invalidatedAt: iso(r.invalidatedAt) })),
  });
}

// ---------------------------------------------------------------------------------------------
// Launch ("send now")
// ---------------------------------------------------------------------------------------------
/**
 * One DUE run for the approved version, released now (or when quiet hours end). The launcher is the run's
 * execution owner (P3_PLAN §6.1). One launch per approved version (unique idempotency key).
 */
export async function createLaunchRun(tx: Queryable, input: { tenantId: string; campaignId: string; versionId: string; launchedBy: string; now: Date }) {
  const facts = await loadVersionFacts(tx, input.tenantId, input.campaignId, input.versionId);
  const quiet = effectiveQuietHours(facts?.quietHours ?? null, await getTenantTimeZone(input.tenantId, tx));
  const releaseAt = quietHoursReleaseAt(input.now, quiet) ?? input.now;
  const id = randomUUID();
  const inserted = (await tx.query<{ id: string }>(
    `insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", kind, "occurrenceKey", "idempotencyKey", "scheduledFor", status,
       "statusReason", "executionOwnerId", "releaseAt", reasons, "createdAt", "updatedAt")
     values ($1, $2, $3, $4, 'ONE_TIME', $5, $6, $7, 'DUE', 'LAUNCHED', $8, $9, $10::jsonb, $7, $7)
     on conflict do nothing returning id`,
    [id, input.tenantId, input.campaignId, input.versionId, `launch:${input.now.toISOString()}`, `launch:${input.campaignId}:${input.versionId}`,
      input.now.toISOString(), input.launchedBy, releaseAt.toISOString(),
      JSON.stringify({ launchedBy: input.launchedBy, quietHoursDeferred: releaseAt.getTime() > input.now.getTime() })])).rows[0];
  return inserted ? { runId: inserted.id, releaseAt: releaseAt.toISOString() } : null;
}

// ---------------------------------------------------------------------------------------------
// Cancelling queued messages (never claimed, never accepted)
// ---------------------------------------------------------------------------------------------
/**
 * Cancels each message that is still QUEUED under its own row lock (skip locked: a claim in progress
 * keeps its message). writeRow moves the WP-I reservation (release) in the same transaction. Returns the
 * ids actually cancelled.
 */
export async function cancelQueuedMessages(tx: Queryable, tenantId: string, outboxIds: readonly string[], errorCode: "CAMPAIGN_PAUSED" | "CAMPAIGN_CANCELLED"): Promise<string[]> {
  const cancelled: string[] = [];
  for (const id of outboxIds) {
    const row = await lockTenantRow(tx, id, tenantId, { skipLocked: true });
    if (!row || row.status !== "QUEUED") continue;
    const written = await writeRow(tx, row, { status: "CANCELLED", errorCode, clearLease: true });
    if (written) cancelled.push(id);
  }
  return cancelled;
}

/** Makes every queued message of these runs unclaimable at once (one statement); the ids parked. */
async function parkQueuedMessages(tx: Queryable, tenantId: string, runIds: readonly string[]): Promise<string[]> {
  if (!runIds.length) return [];
  return (await tx.query<{ id: string }>(
    `update "CommunicationOutbox" set "nextAttemptAt" = clock_timestamp() + make_interval(years => $3::int), "updatedAt" = clock_timestamp()
      where "tenantId" = $1 and "campaignRunId" = any($2::text[]) and dispatcher = 'COMM_SERVICE' and status = 'QUEUED'
      returning id`, [tenantId, runIds, PARK_YEARS])).rows.map(row => row.id);
}

/** Recipient rows of cancelled messages: back to READY (pause: resume dispatches them again) or CANCELLED. */
async function settleRecipientsOfCancelled(tx: Queryable, tenantId: string, outboxIds: readonly string[], to: "READY" | "CANCELLED") {
  if (!outboxIds.length) return 0;
  const result = to === "READY"
    ? await tx.query(
      `update "MarketingCampaignRecipient" set status = 'READY', "outboxId" = null, "reservationId" = null, "dispatchChunkId" = null, "dispatchIndex" = null, "updatedAt" = now()
        where "tenantId" = $1 and "outboxId" = any($2::text[]) and "runId" is not null`, [tenantId, outboxIds])
    : await tx.query(
      `update "MarketingCampaignRecipient" set status = 'CANCELLED', "updatedAt" = now()
        where "tenantId" = $1 and "outboxId" = any($2::text[]) and "runId" is not null`, [tenantId, outboxIds]);
  return result.rowCount ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Pause / cancel / resume (called by communication-campaigns.ts applyTransition, same transaction)
// ---------------------------------------------------------------------------------------------
export type RunControlSummary = { runs: number; parked: number; cancelled: number; held?: number };

/** Campaign -> PAUSED: active runs pause (remembering where), queued messages are parked and (up to a bound) cancelled. */
export async function onCampaignPaused(tx: Queryable, campaign: { tenantId: string; id: string }, context: { actorId: string | null; reason?: string | null }): Promise<RunControlSummary> {
  const runs = (await tx.query<{ id: string; pausedFrom: string }>(
    `update "MarketingCampaignRun" set status = 'PAUSED', "pausedFrom" = status, "leaseOwner" = null, "leaseUntil" = null, "updatedAt" = now()
      where "tenantId" = $1 and "campaignId" = $2 and status in ('PENDING', 'EXPANDING', 'DISPATCHING')
      returning id, "pausedFrom"`, [campaign.tenantId, campaign.id])).rows;
  const parked = await parkQueuedMessages(tx, campaign.tenantId, runs.map(r => r.id));
  const cancelled = await cancelQueuedMessages(tx, campaign.tenantId, parked.slice(0, INLINE_CANCEL_LIMIT), "CAMPAIGN_PAUSED");
  await settleRecipientsOfCancelled(tx, campaign.tenantId, cancelled, "READY");
  for (const run of runs) {
    await recordRunEvent(tx, { tenantId: campaign.tenantId, campaignId: campaign.id, runId: run.id, kind: "PAUSED", fromStatus: run.pausedFrom, toStatus: "PAUSED",
      reason: context.reason ?? null, details: { actor: context.actorId ? "USER" : "SYSTEM", parked: parked.length, cancelledInline: cancelled.length } });
  }
  return { runs: runs.length, parked: parked.length, cancelled: cancelled.length };
}

/** Campaign -> CANCELLED: every unfinished run ends CANCELLED; queued messages are cancelled (credits released). */
export async function onCampaignCancelled(tx: Queryable, campaign: { tenantId: string; id: string }, context: { actorId: string | null; reason?: string | null }): Promise<RunControlSummary> {
  return cancelRuns(tx, campaign, null, context);
}

/**
 * Cancels unfinished runs of a campaign (all of them, or the ids given: WP-3I cancels one follow-up run).
 * Queued messages of those runs are parked and cancelled through the claim-safe writer (credits released);
 * messages a claim took are never touched; READY/PENDING recipients end CANCELLED; open chunks close.
 */
export async function cancelRuns(tx: Queryable, campaign: { tenantId: string; id: string }, onlyRunIds: readonly string[] | null, context: { actorId: string | null; reason?: string | null }): Promise<RunControlSummary> {
  const runs = (await tx.query<{ id: string; from: string }>(
    `select id, status as "from" from "MarketingCampaignRun"
      where "tenantId" = $1 and "campaignId" = $2 and status in ('DUE', 'PENDING', 'EXPANDING', 'DISPATCHING', 'PAUSED', 'HELD')
        and ($3::text[] is null or id = any($3::text[])) and ($3::text[] is not null or status <> 'DUE') for update`,
    [campaign.tenantId, campaign.id, onlyRunIds ? [...onlyRunIds] : null])).rows;
  const ids = runs.map(r => r.id);
  const reasonCode = onlyRunIds ? "RUN_CANCELLED" : "CAMPAIGN_CANCELLED";
  if (ids.length) {
    await tx.query(
      `update "MarketingCampaignRun" set status = 'CANCELLED', "statusReason" = $3, "pausedFrom" = null, "leaseOwner" = null, "leaseUntil" = null,
              "finishedAt" = now(), "updatedAt" = now()
        where "tenantId" = $1 and id = any($2::text[])`, [campaign.tenantId, ids, reasonCode]);
  }
  const parked = await parkQueuedMessages(tx, campaign.tenantId, ids);
  const cancelled = await cancelQueuedMessages(tx, campaign.tenantId, parked.slice(0, INLINE_CANCEL_LIMIT), "CAMPAIGN_CANCELLED");
  await settleRecipientsOfCancelled(tx, campaign.tenantId, cancelled, "CANCELLED");
  if (ids.length) {
    await tx.query(
      `update "MarketingCampaignRecipient" set status = 'CANCELLED', "updatedAt" = now()
        where "tenantId" = $1 and "runId" = any($2::text[]) and status in ('READY', 'PENDING')`, [campaign.tenantId, ids]);
    await tx.query(
      `update "MarketingCampaignDispatchChunk" set status = 'CANCELLED', "outcomeCode" = $3, "finishedAt" = now(), "updatedAt" = now()
        where "tenantId" = $1 and "runId" = any($2::text[]) and status = 'SENDING'`, [campaign.tenantId, ids, reasonCode]);
  }
  for (const run of runs) {
    await recordRunEvent(tx, { tenantId: campaign.tenantId, campaignId: campaign.id, runId: run.id, kind: "CANCELLED", fromStatus: run.from, toStatus: "CANCELLED",
      reason: context.reason ?? reasonCode, details: { actor: context.actorId ? "USER" : "SYSTEM", parked: parked.length, cancelledInline: cancelled.length } });
  }
  return { runs: runs.length, parked: parked.length, cancelled: cancelled.length };
}

/** Campaign PAUSED -> RUNNING: each paused run is re-checked (WP-3H) and continues where it was, or is held. */
export async function onCampaignResumed(tx: Queryable, campaign: { tenantId: string; id: string }, context: { actorId: string | null; now: Date }): Promise<RunControlSummary> {
  const runs = (await tx.query<{ id: string; versionId: string; pausedFrom: string }>(
    `select id, "versionId", "pausedFrom" from "MarketingCampaignRun" where "tenantId" = $1 and "campaignId" = $2 and status = 'PAUSED' for update`,
    [campaign.tenantId, campaign.id])).rows;
  let held = 0;
  for (const run of runs) {
    const check = await recheckRunApprovalForRun(tx, { tenantId: campaign.tenantId, campaignId: campaign.id, runVersionId: run.versionId });
    const to = check.ok ? (run.pausedFrom ?? "DISPATCHING") : "HELD";
    if (!check.ok) held += 1;
    await tx.query(
      `update "MarketingCampaignRun" set status = $3, "pausedFrom" = null, "statusReason" = $4, "lastProgressAt" = case when $3 = 'DISPATCHING' then now() else "lastProgressAt" end,
              "stalledAlertAt" = null, "updatedAt" = now()
        where "tenantId" = $1 and id = $2`, [campaign.tenantId, run.id, to, check.ok ? null : check.reason]);
    await recordRunEvent(tx, { tenantId: campaign.tenantId, campaignId: campaign.id, runId: run.id, kind: check.ok ? "RESUMED" : "HELD", fromStatus: "PAUSED", toStatus: to,
      reason: check.ok ? null : check.reason, details: { actor: context.actorId ? "USER" : "SYSTEM" } });
  }
  return { runs: runs.length, parked: 0, cancelled: 0, held };
}

// ---------------------------------------------------------------------------------------------
// The job half: queued messages of paused / cancelled runs, and parked ones
// ---------------------------------------------------------------------------------------------
/**
 * Cancels (and so releases the credits of) queued campaign messages that must not be sent: those parked by
 * a pause/cancel, and any still claimable whose run is PAUSED or CANCELLED (a chunk committed concurrently
 * with the pause, or a worker that crashed before recording its chunk). Bounded per call.
 */
export async function releaseCampaignMessages(options: { limit?: number } = {}) {
  const limit = Math.max(1, Math.min(5_000, Math.trunc(options.limit ?? 1_000)));
  const rows = await queryAsSystem<{ id: string; tenantId: string; runId: string; campaignId: string; runStatus: string }>(
    `/* campaign message release */
     select o.id, o."tenantId", o."campaignRunId" as "runId", r."campaignId", r.status as "runStatus"
       from "MarketingCampaignRun" r
       join "CommunicationOutbox" o on o."tenantId" = r."tenantId" and o."campaignRunId" = r.id and o.status = 'QUEUED' and o.dispatcher = 'COMM_SERVICE'
      where r.status = 'PAUSED' or (r.status = 'CANCELLED' and r."finishedAt" > now() - interval '7 days')
     union
     select o.id, o."tenantId", o."campaignRunId", r."campaignId", r.status
       from "CommunicationOutbox" o
       join "MarketingCampaignRun" r on r."tenantId" = o."tenantId" and r.id = o."campaignRunId"
      where o.dispatcher = 'COMM_SERVICE' and o.status = 'QUEUED' and o."campaignRunId" is not null
        and o."nextAttemptAt" > clock_timestamp() + interval '50 years'
     limit $1`, [limit]);
  const byTenant = new Map<string, typeof rows>();
  for (const row of rows) byTenant.set(row.tenantId, [...(byTenant.get(row.tenantId) ?? []), row]);
  const summary = { examined: rows.length, cancelled: 0, failed: 0 };
  for (const [tenantId, list] of byTenant) {
    try {
      summary.cancelled += await workerScope(tenantId, async tx => {
        let count = 0;
        const byRun = new Map<string, typeof list>();
        for (const row of list) byRun.set(row.runId, [...(byRun.get(row.runId) ?? []), row]);
        for (const [runId, items] of byRun) {
          const status = (await tx.query<{ status: string }>(`select status from "MarketingCampaignRun" where "tenantId" = $1 and id = $2 for update`, [tenantId, runId])).rows[0]?.status;
          const cancelledRun = status === "CANCELLED";
          const ids = await cancelQueuedMessages(tx, tenantId, items.map(i => i.id), cancelledRun ? "CAMPAIGN_CANCELLED" : "CAMPAIGN_PAUSED");
          await settleRecipientsOfCancelled(tx, tenantId, ids, cancelledRun ? "CANCELLED" : "READY");
          if (ids.length) await recordRunEvent(tx, { tenantId, campaignId: items[0].campaignId, runId, kind: "RELEASED", reason: cancelledRun ? "CAMPAIGN_CANCELLED" : "CAMPAIGN_PAUSED", details: { cancelled: ids.length } });
          count += ids.length;
        }
        return count;
      });
    } catch (error) {
      summary.failed += 1;
      logEvent("warn", "comm_campaign_release.failed", { tenantId, errorName: error instanceof Error ? error.name : "unknown", errorCode: (error as { code?: string })?.code ?? null });
    }
  }
  return summary;
}
