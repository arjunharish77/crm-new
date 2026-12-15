// Communications P3 WP-3F (P3_PLAN §6.5, §6.8; spec §14): the pure decisions of campaign execution.
// Browser-safe: no server or database imports. The server side is
// src/lib/server/communication-campaign-execution.ts (jobs) and communication-campaign-run-control.ts
// (start checks, launch, pause / cancel / resume).
//
// - Chunk size: at most DISPATCH_CHUNK_MAX recipients (= P2 WP-J's SEND_INTENT_BULK_MAX, one send-intent
//   call per chunk), further bounded by the approved budget and recipient cap, the per-tenant queued-intent
//   bound (backpressure), the Q13 warm-up allowance (WP-3K) and the shared account's 24-hour headroom.
// - Send-intent refusals are classified once (classifyIntentRefusal): what a chunk refusal means for the
//   run (exclude recipients, split a chunk, wait, stop for credits or budget, stop for a campaign fault).
// - Run outcome (decideRunOutcome): COMPLETED / PARTIAL / FAILED as spec §14 defines them.
// - Fairness (fairOrder): one chunk per tenant per turn, tenants in order of their oldest progress.

/** One send-intent call per chunk (P2 WP-J accepts at most 100 recipients for BULK and CAMPAIGN). */
export const DISPATCH_CHUNK_MAX = 100;
export const DISPATCH_CHUNK_DEFAULT = 100;

/** P3_PLAN §6.5: queued campaign intents per tenant (proposed 10 minutes of its rate, min 500, max 5,000). */
export const TENANT_QUEUED_CAP_DEFAULT = 2_000;
export const TENANT_QUEUED_CAP_MIN = 500;
export const TENANT_QUEUED_CAP_MAX = 5_000;

/** P1 limiter: 10 % of the rolling 24-hour quota is the auth reserve; P3_PLAN §6.5 keeps 15 % for transactional mail. */
export const ACCOUNT_AUTH_RESERVE_FRACTION = 0.1;
export const ACCOUNT_TRANSACTIONAL_HEADROOM_FRACTION = 0.15;

/** P3_PLAN §6.5: a DISPATCHING run without progress for this long raises one stalled-run alert. */
export const STALL_AFTER_MS = 15 * 60_000;
/** Consecutive unexpected chunk failures before the run stops (spec §14 "failing streak"). */
export const FAILING_STREAK_LIMIT = 5;
/** Queued outbox rows of a paused run are "parked" this far in the future so no claim takes them. */
export const PARK_YEARS = 100;
/** Pause / cancel cancel at most this many queued messages in the person's own transaction; the job does the rest. */
export const INLINE_CANCEL_LIMIT = 200;

export function boundedTenantQueuedCap(value: unknown): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return TENANT_QUEUED_CAP_DEFAULT;
  return Math.min(TENANT_QUEUED_CAP_MAX, Math.max(TENANT_QUEUED_CAP_MIN, n));
}

export function boundedChunkSize(value: unknown): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < 1) return DISPATCH_CHUNK_DEFAULT;
  return Math.min(DISPATCH_CHUNK_MAX, n);
}

// ---------------------------------------------------------------------------------------------
// Account headroom (shared SES account; P1 limiter shares, P3-Q13 / WP-3K quota setting)
// ---------------------------------------------------------------------------------------------
/**
 * What campaign traffic may still add across ALL tenants in the rolling 24 hours: the quota minus the auth
 * reserve and the transactional headroom, minus what was accepted and what is already queued. Never
 * negative. Native SES tenants do not isolate the account: this is the shared ceiling.
 */
export function accountCampaignHeadroom(input: { dailyQuota: number; accepted24h: number; queued: number }): number {
  const quota = Math.max(0, Math.trunc(input.dailyQuota));
  const usable = Math.floor(quota * (1 - ACCOUNT_AUTH_RESERVE_FRACTION - ACCOUNT_TRANSACTIONAL_HEADROOM_FRACTION));
  return Math.max(0, usable - Math.max(0, input.accepted24h) - Math.max(0, input.queued));
}

// ---------------------------------------------------------------------------------------------
// Chunk size
// ---------------------------------------------------------------------------------------------
export type ChunkLimit = "CHUNK_MAX" | "BUDGET_EXHAUSTED" | "RECIPIENT_CAP_REACHED" | "TENANT_BACKPRESSURE" | "DAILY_CAP_EXCEEDED" | "ACCOUNT_HEADROOM";

export type ChunkSizing = {
  chunkMax: number;
  /** null = no budget cap on the version. */
  budgetRemaining: number | null;
  /** null = no recipient cap on the version. */
  recipientCapRemaining: number | null;
  tenantQueued: number;
  tenantQueuedCap: number;
  /** null = no warm-up cap applies (non-marketing, or none configured). */
  warmupRemaining: number | null;
  accountHeadroom: number;
};

/** The size of the next chunk and what limited it. size 0 = do not dispatch now. */
export function sizeChunk(input: ChunkSizing): { size: number; limitedBy: ChunkLimit } {
  const candidates: Array<[number, ChunkLimit]> = [[boundedChunkSize(input.chunkMax), "CHUNK_MAX"]];
  if (input.budgetRemaining !== null) candidates.push([Math.max(0, input.budgetRemaining), "BUDGET_EXHAUSTED"]);
  if (input.recipientCapRemaining !== null) candidates.push([Math.max(0, input.recipientCapRemaining), "RECIPIENT_CAP_REACHED"]);
  candidates.push([Math.max(0, input.tenantQueuedCap - input.tenantQueued), "TENANT_BACKPRESSURE"]);
  if (input.warmupRemaining !== null) candidates.push([Math.max(0, input.warmupRemaining), "DAILY_CAP_EXCEEDED"]);
  candidates.push([Math.max(0, input.accountHeadroom), "ACCOUNT_HEADROOM"]);
  let best = candidates[0];
  for (const candidate of candidates) if (candidate[0] < best[0]) best = candidate;
  return { size: Math.trunc(best[0]), limitedBy: best[1] };
}

/** A zero-size chunk: stop the run for good (budget), hold it (cap), or wait and try again later. */
export function zeroChunkAction(limitedBy: ChunkLimit): "STOP" | "HOLD" | "WAIT" {
  if (limitedBy === "BUDGET_EXHAUSTED") return "STOP";
  if (limitedBy === "RECIPIENT_CAP_REACHED") return "HOLD";
  return "WAIT";
}

// ---------------------------------------------------------------------------------------------
// Send-intent refusals (P2 WP-J SEND_INTENT_STATUS codes)
// ---------------------------------------------------------------------------------------------
export type RefusalClass =
  /** Recipient-level eligibility: the recipient is excluded with the code; the chunk is done. */
  | "RECIPIENT"
  /** May concern only one recipient of the chunk (a deleted record, a variable it can't fill): retry one by one. */
  | "SPLIT"
  /** The chunk was committed earlier (a crash or a concurrent worker): reconcile from the outbox by key. */
  | "RECONCILE"
  /** Nothing was written; try again later without changing the run (stop, reputation, warm-up, gate, storage). */
  | "WAIT"
  /** Credits or price: stop dispatching; the run ends PARTIAL (or FAILED when nothing was dispatched). */
  | "STOP_CREDITS"
  /** The campaign itself can't be sent (template, sender, domain, configuration set): stop; FAILED when nothing was accepted. */
  | "CAMPAIGN_FAULT";

// DO_NOT_EMAIL: the lead's "Do not Email" flag (owner decision 14 Dec 2026), applied by the shared WP-H
// eligibility loader the send intent calls; counted as its own skip reason in the run counts.
const RECIPIENT_CODES = new Set(["DO_NOT_EMAIL", "RECIPIENT_INVALID", "SUPPRESSED", "PURPOSE_REQUIRED", "PURPOSE_UNKNOWN", "PURPOSE_INACTIVE", "OPTED_OUT", "CONSENT_REQUIRED", "NO_ELIGIBLE_RECIPIENTS"]);
const SPLIT_CODES = new Set(["RECORD_NOT_FOUND", "TEMPLATE_VARIABLE_INVALID"]);
const WAIT_CODES = new Set([
  "COMMUNICATIONS_PAUSED", "FEATURE_DISABLED", "ACTION_UNAVAILABLE", "TRIAL_EXPIRED", "TENANT_INACTIVE", "FORBIDDEN",
  "REPUTATION_PAUSED", "REPUTATION_RESTRICTED", "DOMAIN_REPUTATION_PAUSED", "DOMAIN_REPUTATION_RESTRICTED",
  "DAILY_CAP_EXCEEDED", "DOMAIN_DAILY_CAP_EXCEEDED", "SNAPSHOT_STORAGE_FAILED", "LINKS_UNAVAILABLE",
]);
const CREDIT_CODES = new Set(["INSUFFICIENT_CREDITS", "POSTPAID_CAP_REACHED", "QUOTA_EXCEEDED", "PRICE_NOT_CONFIGURED"]);

export function classifyIntentRefusal(code: string): RefusalClass {
  if (code === "IDEMPOTENCY_KEY_REUSED") return "RECONCILE";
  if (RECIPIENT_CODES.has(code)) return "RECIPIENT";
  if (SPLIT_CODES.has(code)) return "SPLIT";
  if (WAIT_CODES.has(code)) return "WAIT";
  if (CREDIT_CODES.has(code)) return "STOP_CREDITS";
  // Template, sender, domain, configuration set, request shape, postal address: the campaign is at fault.
  return "CAMPAIGN_FAULT";
}

// ---------------------------------------------------------------------------------------------
// Idempotency keys (one per run recipient, forever)
// ---------------------------------------------------------------------------------------------
/** The chunk's key base handed to the send intent. */
export function chunkKeyBase(runId: string, chunkNo: number): string {
  return `cr:${runId}:${chunkNo}`;
}

/**
 * The outbox idempotency key of recipient `index` of a chunk: WP-J stores the base itself for a
 * one-recipient request and `<base>:<index>` otherwise. A chunk retried one recipient at a time uses
 * `<base>:<index>` as each call's key, which is exactly the key the bulk call would have stored.
 */
export function recipientKey(base: string, index: number, recipientCount: number): string {
  return recipientCount === 1 ? base : `${base}:${index}`;
}

// ---------------------------------------------------------------------------------------------
// Run outcome (spec §14)
// ---------------------------------------------------------------------------------------------
export type RunTally = {
  /** Outbox rows written for the run (any status). */
  dispatched: number;
  /** Accepted by SES (SENT, or acceptedAt set). */
  accepted: number;
  /** Unknown acceptance (credits held): neither failed nor proven sent. */
  unknown: number;
  /** Rejected by the provider, or expired before acceptance: a provider/system reason. */
  failed: number;
  /** Eligible recipient rows never dispatched (budget, credits, cap, fault). */
  notDispatched: number;
  /** Why dispatching stopped early, if it did (BUDGET_EXHAUSTED, INSUFFICIENT_CREDITS, a fault code, FAILING_STREAK). */
  stopReason: string | null;
  /** The stop was a campaign-level fault (template, sender, domain…). */
  fault: boolean;
};

/**
 * COMPLETED: every eligible recipient was dispatched and nothing failed for a system, budget, cap or provider
 * reason (ineligible recipients never make a run partial). PARTIAL: some eligible recipients were not
 * dispatched or failed for such a reason. FAILED: the run stopped without any acceptance because of a
 * campaign-level fault or a failing streak, or nothing at all could be dispatched.
 */
export function decideRunOutcome(t: RunTally): { status: "COMPLETED" | "PARTIAL" | "FAILED"; reason: string | null } {
  const anySent = t.accepted + t.unknown > 0;
  if ((t.fault || t.stopReason === "FAILING_STREAK") && !anySent) return { status: "FAILED", reason: t.stopReason };
  if (t.stopReason && t.dispatched === 0) return { status: "FAILED", reason: t.stopReason };
  if (t.stopReason) return { status: "PARTIAL", reason: t.stopReason };
  if (t.notDispatched > 0) return { status: "PARTIAL", reason: "NOT_DISPATCHED" };
  if (t.failed > 0) return { status: t.dispatched > 0 && !anySent ? "FAILED" : "PARTIAL", reason: "PROVIDER_FAILED" };
  return { status: "COMPLETED", reason: null };
}

/** The campaign's system action when its last active run ends (WP-3A table). */
export function campaignActionForRunOutcome(outcome: "COMPLETED" | "PARTIAL" | "FAILED", moreOccurrences: boolean): "run_completed" | "run_partial" | "run_failed" | "occurrences_remain" {
  if (moreOccurrences) return "occurrences_remain";
  return outcome === "COMPLETED" ? "run_completed" : outcome === "PARTIAL" ? "run_partial" : "run_failed";
}

// ---------------------------------------------------------------------------------------------
// Fairness between tenants
// ---------------------------------------------------------------------------------------------
/**
 * Round-robin turns: one entry per tenant per round, tenants in order of first appearance (the caller
 * sorts candidates by oldest progress), each tenant's runs in rotation. `rounds` bounds the output.
 */
export function fairOrder<T extends { tenantId: string; runId: string }>(candidates: readonly T[], rounds: number): T[] {
  const tenants: Array<{ tenantId: string; runs: T[] }> = [];
  const index = new Map<string, { tenantId: string; runs: T[] }>();
  for (const candidate of candidates) {
    let entry = index.get(candidate.tenantId);
    if (!entry) {
      entry = { tenantId: candidate.tenantId, runs: [] };
      index.set(candidate.tenantId, entry);
      tenants.push(entry);
    }
    entry.runs.push(candidate);
  }
  const out: T[] = [];
  for (let round = 0; round < rounds; round += 1) {
    for (const tenant of tenants) out.push(tenant.runs[round % tenant.runs.length]);
  }
  return out;
}

/** Whether a dispatching run counts as stalled (no progress for STALL_AFTER_MS, not alerted since its last progress). */
export function isStalled(input: { lastProgressAt: Date | null; stalledAlertAt: Date | null; now: Date; stallAfterMs?: number }): boolean {
  if (!input.lastProgressAt) return false;
  if (input.stalledAlertAt && input.stalledAlertAt.getTime() >= input.lastProgressAt.getTime()) return false;
  return input.now.getTime() - input.lastProgressAt.getTime() >= (input.stallAfterMs ?? STALL_AFTER_MS);
}
