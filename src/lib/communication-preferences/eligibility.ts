import type { ConsentPurpose, PreferenceChannel, PurposeCategory } from "@/lib/communication-preferences/purposes";

// Communications P2 WP-H, simplified by the owner decision of 14 December 2026 (P2 LEDGER, "simple
// do-not-contact flags replace per-purpose consent for sending"; it supersedes Q8 for sending): the
// recipient eligibility decision. PURE: it takes the facts the loader read
// (comm-preferences.ts loadRecipientEligibilityFacts, or WP-3D's bulk loader) and returns allowed or one
// stable refusal code. WP-J calls the loader + this function at enqueue AND again at claim time, so an
// unsubscribe or a bounce that lands after queueing still stops the send (T12).
//
// Tenant scope, first match wins, for EVERY category (transactional, business, marketing):
//   1. RECIPIENT_INVALID   the address doesn't normalize (P1 contracts normalizer).
//   2. SUPPRESSED          an active tenant suppression of ANY reason (hard bounce, complaint, manual,
//                          legacy unsubscribe; the WP-H suppression list is kept).
//   3. DO_NOT_EMAIL        the Do not Email flag holds: the record's lead (an opportunity's linked lead)
//                          has it, or (no record) a lead of the workspace with this address has it, or the
//                          person unsubscribed this address through a preference link (recipient-level
//                          opt-out). The loader works this out (facts.doNotEmail).
//   Otherwise allowed (basis OPT_OUT_BASIS). A marketing purpose no longer needs recorded consent, and a
//   purpose key no longer has to name an active purpose: purposes are labels for links and reporting.
// Platform scope (authentication and system mail): RECIPIENT_INVALID, then P1's platform suppression.
//
// The purpose and consent-decision facts stay in EligibilityFacts (the preference page and history read
// them) but no longer decide a send.

/**
 * A portal's sign-in code: the person asked for it themselves a moment ago (owner, 30 Dec 2026). The do-not-contact
 * switches of a lead and the monthly message limit don't hold it back; blocked and bounced addresses still do.
 */
export const isSignInCode = (sourceType: string | null | undefined) => sourceType === "PORTAL_CODE";

export type RefusalCode =
  | "RECIPIENT_INVALID"
  | "SUPPRESSED"
  | "DO_NOT_EMAIL"
  // No longer produced (owner decision 14 Dec 2026); kept so stored codes and older callers still type-check.
  | "PURPOSE_REQUIRED"
  | "PURPOSE_UNKNOWN"
  | "PURPOSE_INACTIVE"
  | "OPTED_OUT"
  | "CONSENT_REQUIRED";

export type SuppressionReason = "HARD_BOUNCE" | "COMPLAINT" | "MANUAL" | "UNSUBSCRIBE";
export type ConsentStatus = "OPTED_IN" | "OPTED_OUT" | "RESET";

export type ScopeKey = "channel" | `category:${PurposeCategory}` | `purpose:${string}`;

export type ConsentDecisionFact = { scopeKey: string; status: ConsentStatus; occurredAt: string | Date };

export type EligibilityRequest =
  | { scope: "TENANT"; channel: PreferenceChannel; purposeKey: string | null | undefined }
  | { scope: "PLATFORM"; channel: "EMAIL" };

export type EligibilityFacts = {
  /** False when the address did not normalize. */
  recipientValid: boolean;
  /** Active, unexpired suppressions for this address in the request's scope (tenant or platform). */
  suppressions: ReadonlyArray<{ reason: SuppressionReason; expiresAt?: string | Date | null }>;
  /** Tenant scope: the effective purpose (stored row or starter default), or null when unknown. */
  purpose: Pick<ConsentPurpose, "key" | "category" | "consentMode" | "isActive"> | null;
  /** Tenant scope: current decisions for every subject (recipient, linked records) on this channel. */
  decisions: ReadonlyArray<ConsentDecisionFact>;
  /** Evaluation time (expiry checks). */
  now: Date;
  /**
   * Tenant scope: the Do not Email fact (record flag, address flag without a record, or a recipient-level
   * opt-out). Every loader sets it; a caller that leaves it out is treated as "not flagged".
   */
  doNotEmail?: boolean;
};

export type EligibilityDecision =
  | { allowed: true; basis: "PLATFORM" | "OPT_OUT_BASIS" | "RECORDED_CONSENT" | "LAWFUL_BASIS"; category: PurposeCategory | "PLATFORM" | null }
  | { allowed: false; code: RefusalCode; detail?: SuppressionReason | ScopeKey; category: PurposeCategory | "PLATFORM" | null };

// Most severe first, so a bounce is reported before a manual block.
const SUPPRESSION_ORDER: SuppressionReason[] = ["COMPLAINT", "HARD_BOUNCE", "UNSUBSCRIBE", "MANUAL"];

export function scopeKeysFor(purpose: Pick<ConsentPurpose, "key" | "category">): ScopeKey[] {
  return [`purpose:${purpose.key}`, `category:${purpose.category}`, "channel"];
}

function time(value: string | Date) {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * The newest decision among the applicable scopes. Ties (same instant) go to the narrower scope:
 * purpose before category before channel, then OPTED_OUT before anything else (fail safe).
 */
export function effectiveDecision(decisions: ReadonlyArray<ConsentDecisionFact>, scopes: readonly string[]): ConsentDecisionFact | null {
  let best: ConsentDecisionFact | null = null;
  let bestRank = Infinity;
  for (const decision of decisions) {
    const rank = scopes.indexOf(decision.scopeKey);
    if (rank < 0) continue;
    if (!best) { best = decision; bestRank = rank; continue; }
    const a = time(decision.occurredAt), b = time(best.occurredAt);
    if (a > b || (a === b && (rank < bestRank || (rank === bestRank && decision.status === "OPTED_OUT")))) {
      best = decision;
      bestRank = rank;
    }
  }
  return best;
}

export function activeSuppressionReason(suppressions: EligibilityFacts["suppressions"], now: Date): SuppressionReason | null {
  const active = suppressions.filter(row => !row.expiresAt || time(row.expiresAt) > now.getTime());
  if (!active.length) return null;
  return SUPPRESSION_ORDER.find(reason => active.some(row => row.reason === reason)) ?? active[0].reason;
}

export function checkRecipientEligibility(request: EligibilityRequest, facts: EligibilityFacts): EligibilityDecision {
  if (request.scope === "PLATFORM") {
    if (!facts.recipientValid) return { allowed: false, code: "RECIPIENT_INVALID", category: "PLATFORM" };
    const reason = activeSuppressionReason(facts.suppressions, facts.now);
    if (reason) return { allowed: false, code: "SUPPRESSED", detail: reason, category: "PLATFORM" };
    return { allowed: true, basis: "PLATFORM", category: "PLATFORM" };
  }
  const category = facts.purpose && (!request.purposeKey || facts.purpose.key === request.purposeKey) ? facts.purpose.category : null;
  if (!facts.recipientValid) return { allowed: false, code: "RECIPIENT_INVALID", category };
  const reason = activeSuppressionReason(facts.suppressions, facts.now);
  if (reason) return { allowed: false, code: "SUPPRESSED", detail: reason, category };
  if (facts.doNotEmail) return { allowed: false, code: "DO_NOT_EMAIL", category };
  return { allowed: true, basis: "OPT_OUT_BASIS", category };
}

/**
 * The legacy (B10) send path's check until each workspace moves to SES (WP-N), email only: the same two
 * refusals as the new path (an active tenant suppression, the Do not Email fact). An invalid address is
 * left to the legacy path's own address handling.
 */
export function legacySendBlockedByPreferences(facts: Pick<EligibilityFacts, "recipientValid" | "suppressions" | "now" | "doNotEmail">): RefusalCode | null {
  if (!facts.recipientValid) return null;
  if (activeSuppressionReason(facts.suppressions, facts.now)) return "SUPPRESSED";
  return facts.doNotEmail ? "DO_NOT_EMAIL" : null;
}
