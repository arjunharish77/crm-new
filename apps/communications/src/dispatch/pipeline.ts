import type { CommAttemptOutcome, CommReleaseReason } from "../../../../packages/communication-contracts/src/index";
import type { Logger } from "../log";
import type { AlertEmitter } from "../limits/alerts";
import { limitClassFor } from "../limits/budget";
import type { AcquireDecision, RateLimiter } from "../limits/limiter";
import type { LatencyTargets } from "../limits/settings";
import { attemptNumberFor, newCommId } from "./attempts";
import type { OutcomeReporter } from "./reporter";
import {
  CrmOperationError,
  type AttemptStore,
  type ClaimedWork,
  type CrmOperations,
  type DispatchMetrics,
  type DispatchSendResult,
  type DispatchSender,
  type ProviderScope,
} from "./types";

// The send pipeline for one claimed message (p1-2 Task P1-2.7). The order is fixed:
//
//   1. lease / expiry / draining pre-checks (nothing written; draining releases the claim)
//   2. local open-attempt rule: an attempt for this claim generation already exists → never send
//      again (re-report its result if it has one; otherwise leave it to the CRM, whose claim turns
//      the open attempt into UNKNOWN_ACCEPTANCE after the lease expires)
//   3. eligibility recheck at the CRM, under the claim fence
//   4. rate limiter (reserved auth capacity, rolling 24 h quota); blocked, a wait past the lease, or
//      draining → skip and RELEASE the claim (the CRM re-queues it at once with its attempt budget
//      unspent). Release is best effort: if it fails, the lease expires and the message waits durably
//      in SQL (delayed, never failed)
//   5. sealed payload (platform) or claimed content
//   6. INSERT comm.attempt — committed BEFORE the provider call; a duplicate (another worker) → stop;
//      refused by the database claim fence (0183: the lease expired or a newer claim exists) →
//      CLAIM_LOST: no send, no report, the job is dropped and the newer claim owns the message.
//      A broken or missing fence (attemptFenceReady false, checked at step 1 and again just before the
//      insert) releases the claim instead; nothing is written or sent
//   7. provider call (outside any SQL transaction); a throw counts as UNKNOWN_ACCEPTANCE
//   8. INSERT comm.attempt_result — committed BEFORE the CRM report; retried briefly; if it cannot be
//      written the CRM is NOT told (the open attempt becomes UNKNOWN_ACCEPTANCE at reclaim)
//   9. outcome report (reporter keeps it pending on failure)
//
// UNKNOWN_ACCEPTANCE is never retried here: nothing in this file sends twice, BullMQ runs each job
// once (attempts 1, maxStalledCount 0), and the DB unique key allows one attempt per generation.
// A claim is released only before step 6 starts (`attemptStarted` guards it); the CRM also refuses a
// release once any attempt exists for the claim generation.

export type PipelineResult =
  | Readonly<{ status: "SENT"; outcome: CommAttemptOutcome; attemptId: string; reported: "REPORTED" | "QUEUED" | "DROPPED" }>
  | Readonly<{ status: "SKIPPED"; reason: string }>
  | Readonly<{ status: "RESULT_UNRECORDED"; attemptId: string; outcome: CommAttemptOutcome }>;

export type PipelineDeps = Readonly<{
  crm: CrmOperations;
  sender: DispatchSender;
  attempts: AttemptStore;
  limiter: Pick<RateLimiter, "acquire">;
  reporter: Pick<OutcomeReporter, "report">;
  provider: ProviderScope;
  log: Logger;
  metrics: DispatchMetrics;
  alerts: Pick<AlertEmitter, "operational"> | null;
  targets: LatencyTargets;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isDraining?: () => boolean;
  /** Do not start a send when the lease ends within this margin (default 20 s). */
  leaseSafetyMs?: number;
  /**
   * Review M-3: false while the comm.attempt claim fence (0183) is missing or broken
   * (AttemptFenceMonitor.healthy). The claim is then released before any attempt row is written.
   */
  attemptFenceReady?: () => boolean;
}>;

export type ClaimJob = Readonly<{ claim: ClaimedWork; claimedAt: number }>;

const RESULT_WRITE_DELAYS_MS = [0, 200, 800];

/** Release reason for a limiter denial (WP-5 release contract). */

/**
 * Review fix (22 Dec 2026, finding 3): the release reason for "a dependency is briefly unavailable". SENDER_PAUSED
 * re-queues after 30 s (2 s for sign-in mail), so a longer CRM or storage outage doesn't become a claim/release loop,
 * and no attempt of the message is spent.
 */
const DEPENDENCY_RELEASE: CommReleaseReason = "SENDER_PAUSED";
const retryableCrm = (error: unknown): boolean => error instanceof CrmOperationError && error.retryable;

export function releaseReasonForBlock(reason: Extract<AcquireDecision, { kind: "blocked" }>["reason"]): CommReleaseReason {
  switch (reason) {
    case "QUOTA_EXHAUSTED":
      return "QUOTA_PAUSED";
    case "NO_SAFE_CAPACITY":
      return "SENDER_PAUSED";
    case "REDIS_UNAVAILABLE":
    case "REBUILD_PENDING":
      return "NOT_READY";
  }
}

export const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms).unref?.());

export async function processClaim(job: ClaimJob, deps: PipelineDeps): Promise<PipelineResult> {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const draining = deps.isDraining ?? (() => false);
  const safety = deps.leaseSafetyMs ?? 20_000;
  const { claim, claimedAt } = job;
  const { log, metrics } = deps;
  const workload = claim.workload;
  const jobStart = now();
  metrics.observe("queue_wait", workload, Math.max(0, jobStart - claimedAt));
  const ref = { claimId: claim.claimId, generation: claim.generation, workload };
  const skip = (reason: string, extra: Record<string, unknown> = {}): PipelineResult => {
    log.info("dispatch_skipped", { ...ref, reason, ...extra });
    metrics.count(`skipped_${reason.split(":")[0].toLowerCase()}`, workload);
    return { status: "SKIPPED", reason };
  };
  const deadline = () => Math.min(Date.parse(claim.leaseExpiresAt) - safety, Date.parse(claim.expiresAt));
  // Set before the attempt insert is even tried (an insert error may still have committed): from then
  // on the claim is never released.
  let attemptStarted = false;
  const skipAndRelease = async (reason: string, releaseReason: CommReleaseReason): Promise<PipelineResult> => {
    const result = skip(reason);
    if (attemptStarted) return result;
    try {
      const answer = await deps.crm.releaseClaim({ claimId: claim.claimId, generation: claim.generation, reason: releaseReason });
      log.info("dispatch_released", { ...ref, reason: releaseReason, released: answer.released, status: answer.status });
      metrics.count(answer.released ? "claim_released" : "claim_release_closed", workload);
    } catch (error) {
      log.warn("dispatch_release_failed", { ...ref, reason: releaseReason, code: error instanceof CrmOperationError ? error.code : "ERROR", note: "the lease expiry re-queues it" });
      metrics.count("claim_release_failed", workload);
    }
    return result;
  };

  // 1. Pre-checks.
  if (draining()) return skipAndRelease("DRAINING", "DRAINING");
  const fenceReady = () => !deps.attemptFenceReady || deps.attemptFenceReady();
  if (!fenceReady()) return skipAndRelease("ATTEMPT_FENCE_UNAVAILABLE", "NOT_READY");
  if (now() >= deadline()) return skip("LEASE_OR_EXPIRY");
  const cls = limitClassFor(workload);
  if (!cls) return skip("WORKLOAD_NOT_SENDABLE");
  // P2 WP-J: a tenant claim must carry its workspace binding (CRM tenant id for comm.attempt, SES
  // tenant, verified From domain); the contract refuses one without it, this is defence in depth.
  if (claim.scope === "TENANT" && !claim.tenant) return skip("TENANT_BINDING_MISSING");

  // 2. Local open-attempt rule.
  let existing;
  try {
    existing = await deps.attempts.findByClaim(claim.claimId, claim.generation);
  } catch (error) {
    log.warn("attempt_lookup_failed", { ...ref, err: error });
    // Review fix (22 Dec 2026, finding 3): no attempt exists yet, so handing the claim back is safe and spends no
    // attempt; holding it would wait out the 5-minute lease and use up one of the message's 5 attempts.
    return skipAndRelease("ATTEMPT_LOOKUP_FAILED", DEPENDENCY_RELEASE);
  }
  if (existing.length) {
    const recorded = existing.find(item => item.result);
    if (recorded?.result) {
      const reported = await deps.reporter.report({
        claimId: claim.claimId,
        generation: claim.generation,
        attemptId: recorded.attemptId,
        outcome: recorded.result.outcome,
        ...(recorded.result.providerMessageId ? { providerMessageId: recorded.result.providerMessageId } : {}),
        ...(recorded.result.errorCode ? { errorCode: recorded.result.errorCode } : {}),
        ...(recorded.result.retryAfterSeconds !== null ? { retryAfterSeconds: recorded.result.retryAfterSeconds } : {}),
      });
      log.info("dispatch_rereported", { ...ref, attemptId: recorded.attemptId, reported });
      return { status: "SKIPPED", reason: "ALREADY_ATTEMPTED_REREPORTED" };
    }
    return skip("OPEN_ATTEMPT", { attemptId: existing[0].attemptId });
  }

  // 3. Eligibility.
  try {
    const eligible = await deps.crm.eligibility({ claimId: claim.claimId, generation: claim.generation });
    if (!eligible.ok) return skip(`INELIGIBLE:${eligible.errorCode}`);
  } catch (error) {
    const reason = `ELIGIBILITY_UNAVAILABLE:${error instanceof CrmOperationError ? error.code : "ERROR"}`;
    // A temporary CRM problem (network, timeout, 5xx, a restart during a deploy): hand the claim back. A refusal
    // (e.g. CLAIM_SUPERSEDED, the fence) is not retryable and must keep its lease untouched.
    return retryableCrm(error) ? skipAndRelease(reason, DEPENDENCY_RELEASE) : skip(reason);
  }

  // 4. Rate limiter.
  const limiterStart = now();
  for (;;) {
    if (draining()) return skipAndRelease("DRAINING", "DRAINING");
    const decision = await deps.limiter.acquire(cls, 1);
    if (decision.kind === "granted") break;
    if (decision.kind === "blocked") return skipAndRelease(`RATE_BLOCKED:${decision.reason}`, releaseReasonForBlock(decision.reason));
    if (now() + decision.waitMs >= deadline()) return skipAndRelease("RATE_WAIT_PAST_LEASE", "RATE_LIMITED");
    await sleep(decision.waitMs);
  }
  metrics.observe("limiter_wait", workload, now() - limiterStart);

  // 5. Content.
  let content: { subject: string; html: string; text: string; headers?: { from: string; replyTo?: string; listUnsubscribe?: string; listUnsubscribePost?: string } };
  if (claim.hasSealedPayload) {
    try {
      content = await deps.crm.payload({ claimId: claim.claimId, generation: claim.generation });
    } catch (error) {
      const reason = `PAYLOAD_UNAVAILABLE:${error instanceof CrmOperationError ? error.code : "ERROR"}`;
      // Same rule; the CRM refuses the release itself if the payload was already handed to this claim.
      return retryableCrm(error) ? skipAndRelease(reason, DEPENDENCY_RELEASE) : skip(reason);
    }
  } else if (claim.content) {
    content = claim.content;
  } else {
    return skip("NO_CONTENT");
  }
  // P2 WP-J: a tenant payload is the stored snapshot; its From must be the claimed sender.
  let tenantSend: { fromName?: string; replyTo?: string; listUnsubscribe?: string; listUnsubscribePost?: string } | null = null;
  if (claim.scope === "TENANT") {
    const from = content.headers ? splitFrom(content.headers.from) : null;
    if (!from || from.address !== claim.sender.from.toLowerCase()) return skip("PAYLOAD_SENDER_MISMATCH");
    tenantSend = {
      ...(from.name ? { fromName: from.name } : {}),
      ...(content.headers?.replyTo ? { replyTo: content.headers.replyTo } : claim.sender.replyTo ? { replyTo: claim.sender.replyTo } : {}),
      ...(content.headers?.listUnsubscribe ? { listUnsubscribe: content.headers.listUnsubscribe } : {}),
      ...(content.headers?.listUnsubscribePost ? { listUnsubscribePost: content.headers.listUnsubscribePost } : {}),
    };
  }
  if (now() >= deadline()) return skip("LEASE_OR_EXPIRY");
  if (!fenceReady()) return skipAndRelease("ATTEMPT_FENCE_UNAVAILABLE", "NOT_READY");

  // 6. Attempt row, committed before the provider call.
  const attemptId = newCommId();
  const correlationId = `att.${attemptId}`;
  attemptStarted = true;
  try {
    const inserted = await deps.attempts.insertAttempt(
      {
        id: attemptId,
        // TENANT attempts carry the claim's tenant id: the 0172 composite key to the outbox row, and
        // the 0183 fence admits them only while that COMM_SERVICE row is SENDING under this claim.
        scope: claim.scope,
        targetId: claim.intentRef,
        tenantId: claim.scope === "TENANT" ? claim.tenant!.tenantId : null,
        claimId: claim.claimId,
        claimGeneration: claim.generation,
        attemptNumber: attemptNumberFor(claim.correlation.attemptHint),
        configurationSet: claim.configurationSet,
        correlationId,
        startedAt: new Date(now()),
      },
      deps.provider,
    );
    if (inserted === "DUPLICATE") return skip("OPEN_ATTEMPT_RACE");
    if (inserted === "CLAIM_LOST") {
      // The database fence (0183) refused the row: this claim's lease is over and a newer claim may
      // own the message. Nothing was written, so nothing is sent or reported and the job ends here.
      log.warn("attempt_claim_lost", { ...ref, note: "the database claim fence refused the attempt; not sent" });
      return skip("CLAIM_LOST");
    }
  } catch (error) {
    log.warn("attempt_insert_failed", { ...ref, err: error });
    return skip("ATTEMPT_INSERT_FAILED");
  }

  // 7. Provider call.
  const callStart = now();
  metrics.observe("processing", workload, callStart - jobStart);
  let result: DispatchSendResult;
  try {
    result = await deps.sender.send(claim.scope === "TENANT" && tenantSend
      ? {
        scope: "TENANT",
        category: tenantCategoryFor(workload),
        workload,
        intentRef: claim.intentRef,
        attemptId,
        correlationId,
        to: claim.recipient,
        from: claim.sender.from,
        ...(tenantSend.replyTo ? { replyTo: tenantSend.replyTo } : {}),
        configurationSet: claim.configurationSet,
        subject: content.subject,
        text: content.text,
        ...(content.html ? { html: content.html } : {}),
        tenant: {
          binding: claim.tenant!,
          ...(tenantSend.fromName ? { fromName: tenantSend.fromName } : {}),
          ...(tenantSend.listUnsubscribe ? { listUnsubscribe: tenantSend.listUnsubscribe } : {}),
          ...(tenantSend.listUnsubscribePost ? { listUnsubscribePost: tenantSend.listUnsubscribePost } : {}),
        },
      }
      : {
        scope: "PLATFORM",
        category: workload === "auth" ? "AUTHENTICATION" : "SYSTEM",
        workload,
        intentRef: claim.intentRef,
        attemptId,
        correlationId,
        to: claim.recipient,
        from: claim.sender.from,
        ...(claim.sender.replyTo ? { replyTo: claim.sender.replyTo } : {}),
        configurationSet: claim.configurationSet,
        subject: content.subject,
        text: content.text,
        ...(content.html ? { html: content.html } : {}),
      });
  } catch (error) {
    log.error("provider_send_threw", { ...ref, attemptId, err: error });
    result = { outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SEND_THREW", networkCallMade: true };
  }
  const callMs = now() - callStart;
  metrics.observe("provider_call", workload, callMs);
  if (callMs > deps.targets.sesAcceptanceAlertMs) {
    deps.alerts?.operational("COMM_SES_ACCEPTANCE_SLOW", "warning", { ms: callMs, thresholdMs: deps.targets.sesAcceptanceAlertMs }, now());
  }
  const outcome = normalizeOutcome(result);

  // 8. Result row, committed before the CRM report.
  let written = false;
  for (const delay of RESULT_WRITE_DELAYS_MS) {
    if (delay) await sleep(delay);
    try {
      await deps.attempts.insertResult({
        id: newCommId(),
        attemptId,
        outcome: outcome.outcome,
        providerMessageId: outcome.providerMessageId,
        errorCode: outcome.errorCode,
        retryAfterSeconds: outcome.retryAfterSeconds,
        finishedAt: new Date(now()),
      });
      written = true;
      break;
    } catch (error) {
      log.warn("attempt_result_insert_failed", { ...ref, attemptId, err: error });
    }
  }
  metrics.observe("job_total", workload, now() - jobStart);
  if (!written) {
    log.error("attempt_result_unrecorded", { ...ref, attemptId, outcome: outcome.outcome, note: "not reported; CRM marks UNKNOWN_ACCEPTANCE at reclaim" });
    return { status: "RESULT_UNRECORDED", attemptId, outcome: outcome.outcome };
  }

  // 9. Report.
  const reported = await deps.reporter.report({
    claimId: claim.claimId,
    generation: claim.generation,
    attemptId,
    outcome: outcome.outcome,
    ...(outcome.providerMessageId ? { providerMessageId: outcome.providerMessageId } : {}),
    ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
    ...(outcome.retryAfterSeconds !== null ? { retryAfterSeconds: outcome.retryAfterSeconds } : {}),
  });
  metrics.count(`outcome_${outcome.outcome.toLowerCase()}`, workload);
  log.info("dispatch_attempted", { ...ref, attemptId, outcome: outcome.outcome, errorCode: outcome.errorCode, reported, providerMs: callMs });
  return { status: "SENT", outcome: outcome.outcome, attemptId, reported };
}

/** P2 WP-J: the tenant category a workload carries (comm-operation-support tenantCategoriesForWorkload). */
export function tenantCategoryFor(workload: string): "TRANSACTIONAL" | "BUSINESS_COMMUNICATION" | "MARKETING" {
  if (workload === "campaign") return "MARKETING";
  if (workload === "interactive") return "BUSINESS_COMMUNICATION";
  return "TRANSACTIONAL";
}

/** P2 WP-J: `Name <address>` or a bare address from a snapshot's From header. */
export function splitFrom(value: string): { name: string | null; address: string } | null {
  const angle = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(value);
  if (angle) return { name: angle[1] ? angle[1].replace(/^"(.*)"$/, "$1") : null, address: angle[2].toLowerCase() };
  const bare = /^\s*([^<>\s]+@[^<>\s]+)\s*$/.exec(value);
  return bare ? { name: null, address: bare[1].toLowerCase() } : null;
}

/**
 * Makes the result fit 0172's checks: ACCEPTED iff a provider message id; an error code iff not
 * ACCEPTED; retryAfterSeconds only for TRANSIENT. An ACCEPTED without a message id cannot be proven
 * and becomes UNKNOWN_ACCEPTANCE (never a resend).
 */
export function normalizeOutcome(result: DispatchSendResult): {
  outcome: CommAttemptOutcome;
  providerMessageId: string | null;
  errorCode: string | null;
  retryAfterSeconds: number | null;
} {
  const code = (value: string | undefined, fallback: string) => (value && /^[A-Z][A-Z0-9_]{1,63}$/.test(value) ? value : fallback);
  if (result.outcome === "ACCEPTED") {
    if (result.providerMessageId && /^[A-Za-z0-9._@<>=+-]{1,200}$/.test(result.providerMessageId)) {
      return { outcome: "ACCEPTED", providerMessageId: result.providerMessageId, errorCode: null, retryAfterSeconds: null };
    }
    return { outcome: "UNKNOWN_ACCEPTANCE", providerMessageId: null, errorCode: "ACCEPTED_WITHOUT_MESSAGE_ID", retryAfterSeconds: null };
  }
  if (result.outcome === "TRANSIENT") {
    // The adapter's taxonomy decides (WP-7 errors.ts: TRANSIENT only when transmission was not
    // possible, e.g. connect timeout or throttling; a request timeout is UNKNOWN_ACCEPTANCE).
    const retry = result.retryAfterSeconds;
    return {
      outcome: "TRANSIENT",
      providerMessageId: null,
      errorCode: code(result.errorCode, "PROVIDER_TRANSIENT"),
      retryAfterSeconds: typeof retry === "number" && retry >= 0 && retry <= 86_400 ? Math.floor(retry) : null,
    };
  }
  return {
    outcome: result.outcome,
    providerMessageId: null,
    errorCode: code(result.errorCode, result.outcome === "REJECTED" ? "PROVIDER_REJECTED" : "UNKNOWN_ACCEPTANCE"),
    retryAfterSeconds: null,
  };
}
