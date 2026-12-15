// Communications P1 WP-5, p1-2 Task P1-2.5 (outcome half): the CRM `outcome` operation (G2 §4.2
// "report acceptance / outcome"; P0 invariants 4-5; T03, T08).
//
// The HTTP body is not the evidence. The CRM rereads the service's own durable records,
// comm.attempt + comm.attempt_result for attemptId, and refuses unless both exist and agree with the
// report (claim id, generation, outcome and, when given, provider message id / error code / retry
// after). The transition then uses the RECORDED values, under the row lock, through the WP-4 state
// model (comm-message-state.ts) via decideFromEvidence (comm-rows.ts):
//
//   ACCEPTED            -> SENT, acceptedAt and providerMessageId captured once, sealed payload cleared,
//                          payloadConsumedAt = now, lease cleared. Also from QUEUED or
//                          UNKNOWN_ACCEPTANCE, and even when the evidence comes from an earlier
//                          (superseded) claim: a message the provider accepted is never sent again.
//                          A message an early provider event already made SENT: an ACCEPTED report
//                          with the same provider message id (or none recorded) is a no-op; another
//                          provider message id is refused (OUTCOME_CONFLICT), nothing changes.
//   REJECTED            -> FAILED, payload cleared.
//   TRANSIENT           -> QUEUED with bounded exponential backoff + jitter (retry-after honoured), or
//                          EXPIRED when the retry would be past expiresAt, or FAILED after 5 attempts.
//                          A TRANSIENT with a pause/configuration code (COMM_HOLD_ERROR_CODES) HOLDS:
//                          re-queued without spending the budget, until recovery or expiry.
//   (SES 5xx is reported by WP-7 as UNKNOWN_ACCEPTANCE: held, never retried.)
//   Any report other than ACCEPTED-with-the-same-provider-id for a message already SENT -> refused
//   (OUTCOME_CONFLICT), no status change (WP-9: a provider event may have made it SENT first). Review
//   M-5: always a warn log (ids and codes), and evidence of a possible double send (a second provider
//   id, an SES acceptance of an SMTP-sent intent, another attempt's UNKNOWN_ACCEPTANCE) flags the
//   platform intent needsManualDecision (comm-rows.ts signalContradictingEvidence).
//   UNKNOWN_ACCEPTANCE  -> UNKNOWN_ACCEPTANCE: held (payload sealed until expiry), resolved only by
//                          provider evidence, a manual decision, or expiry. Never re-queued.
//   Any non-acceptance report while ANOTHER attempt of the message is still open -> UNKNOWN_ACCEPTANCE.
//
// Idempotent: a repeat of an applied report changes nothing and answers `duplicate: true`. A
// non-acceptance report from a superseded claim is refused (CLAIM_SUPERSEDED) and changes nothing.
// No activity, notification or workflow effect happens here for platform intents (spec §9).
import { OutcomeReport } from "@comm/contracts/envelopes";
import { COMM_CONTRACT_VERSION } from "@comm/contracts/version";
import { queryOneAsSystem } from "@/lib/db/query";
import {
  attemptEvidenceById,
  attemptEvidenceForRow,
  commFailure,
  commOk,
  readCommOperationSettings,
  scopeOfClaimId,
  tenantEvidenceReader,
  withPlatformOwnerTransaction,
  withTenantWorkerTransaction,
  type CommAttemptEvidence,
  type CommOperationResult,
  type CommOperationSettings,
  type CommOutcomeResponse,
} from "@/lib/server/comm-operation-support";
import { applyEvidence, evidenceMatchesScope, lockPlatformRow, lockTenantRow, type CommRow } from "@/lib/server/comm-rows";
import type { Queryable } from "@/lib/db/query";

export type CommOutcomeOptions = { settings?: CommOperationSettings; maxAttempts?: number; random?: number };

/** The report must describe exactly what the service recorded. */
export function outcomeReportMatchesEvidence(report: OutcomeReport, evidence: CommAttemptEvidence): boolean {
  if (evidence.outcome === null) return false;
  if (evidence.claimId !== report.claimId || evidence.claimGeneration !== report.generation) return false;
  if (evidence.outcome !== report.outcome) return false;
  if (report.providerMessageId !== undefined && report.providerMessageId !== evidence.providerMessageId) return false;
  if (report.errorCode !== undefined && report.errorCode !== evidence.errorCode) return false;
  if (report.retryAfterSeconds !== undefined && report.retryAfterSeconds !== evidence.retryAfterSeconds) return false;
  return true;
}

async function applyToRow(tx: Queryable, row: CommRow | null, evidence: CommAttemptEvidence, options: CommOutcomeOptions): Promise<CommOperationResult<CommOutcomeResponse>> {
  if (!row) return commFailure("CLAIM_NOT_FOUND");
  const attempts = await attemptEvidenceForRow(tx, row.scope, row.id, row.tenantId);
  const result = await applyEvidence(tx, row, evidence, attempts, options);
  const answer = (applied: boolean, duplicate: boolean): CommOperationResult<CommOutcomeResponse> =>
    commOk({ contractVersion: COMM_CONTRACT_VERSION, status: result.status, applied, duplicate });
  switch (result.decision.kind) {
    case "APPLY":
      return answer(true, false);
    case "DUPLICATE":
      return answer(false, true);
    case "STALE":
      return commFailure("CLAIM_SUPERSEDED");
    case "CONFLICT":
      return commFailure("OUTCOME_CONFLICT");
    case "HOLD":
    case "SETTLED":
      return answer(false, false);
  }
}

/**
 * The `outcome` operation. Input: the contracts' OutcomeReport. Output: CommOutcomeResponse (defined in
 * comm-operation-support.ts until the contracts package gets it). Errors: OUTCOME_EVIDENCE_MISSING,
 * OUTCOME_EVIDENCE_MISMATCH, OUTCOME_CONFLICT, CLAIM_NOT_FOUND, CLAIM_SUPERSEDED, TENANT_DISPATCH_DISABLED.
 */
export async function reportCommOutcome(input: OutcomeReport, options: CommOutcomeOptions = {}): Promise<CommOperationResult<CommOutcomeResponse>> {
  const report = OutcomeReport.parse(input);
  const settings = options.settings ?? readCommOperationSettings();
  const scope = scopeOfClaimId(report.claimId);
  if (!scope) return commFailure("CLAIM_NOT_FOUND");
  if (scope === "TENANT" && !settings.tenantDispatchEnabled) return commFailure("TENANT_DISPATCH_DISABLED");
  // comm.* is read by the CRM owner login (SELECT only; it never writes there). Tenant scope: the
  // tenant row is locked and written in its exact-tenant transaction, the evidence is read on the owner
  // pool (review I-1; comm-operation-support.ts tenantEvidenceReader documents the ordering).
  if (scope === "PLATFORM") {
    return withPlatformOwnerTransaction(async tx => {
      const evidence = await attemptEvidenceById(tx, report.attemptId);
      if (!evidence || evidence.outcome === null) return commFailure("OUTCOME_EVIDENCE_MISSING");
      if (!evidenceMatchesScope(evidence, "PLATFORM") || !outcomeReportMatchesEvidence(report, evidence)) return commFailure("OUTCOME_EVIDENCE_MISMATCH");
      return applyToRow(tx, await lockPlatformRow(tx, evidence.platformIntentId!, { skipLocked: false }), evidence, options);
    });
  }
  const head = await queryOneAsSystem<{ tenantId: string | null }>(`select "tenantId" from comm.attempt where id = $1`, [report.attemptId]);
  if (!head) return commFailure("OUTCOME_EVIDENCE_MISSING");
  if (!head.tenantId) return commFailure("OUTCOME_EVIDENCE_MISMATCH");
  return withTenantWorkerTransaction(head.tenantId, async tx => {
    // Review I-1 (G-W1): comm.* is read on the CRM owner pool, never on the restricted tenant login.
    const evidence = await attemptEvidenceById(tenantEvidenceReader(tx), report.attemptId);
    if (!evidence || evidence.outcome === null) return commFailure("OUTCOME_EVIDENCE_MISSING");
    if (!evidenceMatchesScope(evidence, "TENANT") || evidence.tenantId !== head.tenantId || !outcomeReportMatchesEvidence(report, evidence)) return commFailure("OUTCOME_EVIDENCE_MISMATCH");
    return applyToRow(tx, await lockTenantRow(tx, evidence.outboxId!, evidence.tenantId!, { skipLocked: false }), evidence, options);
  });
}

/** Used by the reconcile job: the same transition from recorded evidence alone (no report). */
export async function applyRecordedOutcome(attemptId: string, options: CommOutcomeOptions & { skipLocked?: boolean } = {}): Promise<{ status: string; applied: boolean; kind: string } | null> {
  const settings = options.settings ?? readCommOperationSettings();
  const head = await queryOneAsSystem<{ scope: string; tenantId: string | null }>(`select scope, "tenantId" from comm.attempt where id = $1`, [attemptId]);
  if (!head) return null;
  const work = async (tx: Queryable) => {
    // Review I-1 (G-W1): a tenant attempt's evidence is read on the owner pool (tenantEvidenceReader).
    const evidence = await attemptEvidenceById(head.scope === "PLATFORM" ? tx : tenantEvidenceReader(tx), attemptId);
    if (!evidence || evidence.outcome === null) return null;
    const row = evidence.scope === "PLATFORM"
      ? await lockPlatformRow(tx, evidence.platformIntentId!, { skipLocked: options.skipLocked ?? true })
      : await lockTenantRow(tx, evidence.outboxId!, evidence.tenantId!, { skipLocked: options.skipLocked ?? true });
    if (!row) return null;
    const attempts = await attemptEvidenceForRow(tx, row.scope, row.id, row.tenantId);
    const result = await applyEvidence(tx, row, evidence, attempts, options);
    return { status: result.status, applied: result.applied, kind: result.decision.kind };
  };
  if (head.scope === "PLATFORM") return withPlatformOwnerTransaction(work);
  if (!settings.tenantDispatchEnabled || !head.tenantId) return null;
  return withTenantWorkerTransaction(head.tenantId, work);
}
