import { detectDrift, type ProvisioningObservation, type ProvisioningOutcome, type ProvisioningJobKind } from "@comm/contracts/provisioning";
import { DRIFTED_CHECK_INTERVAL_MS, nextTimedOutCheck, nextVerificationCheck, VERIFIED_DRIFT_INTERVAL_MS, verificationTimedOut } from "./schedule";
import type { DomainState } from "./records";

// P2 domain setup (p2-1 tasks 1.3 and 1.6): how one provisioner report changes a domain. Pure; the
// CRM operation (src/lib/server/comm-domain-provisioning.ts) applies the result under the job lock.
//
// Monotonic: an observation older than the last one applied changes nothing (the job still
// finishes). SES status is authoritative. A domain only reaches VERIFIED when DKIM and MAIL FROM are
// SUCCESS, SES says "verified for sending", our tags are intact and the tenant association is
// confirmed by a list. VERIFIED never enables sending (no ACTIVE state in the slice).
//
// DKIM verification restart (owner approval 14 Dec 2026, G-W6): a VERIFICATION_TIMED_OUT domain keeps
// a read-only check every 6 h for 7 days (schedule.ts nextTimedOutCheck). When a CHECK restarted DKIM
// (`dkimRestart.performed`: the report's RESTART_DKIM step is UPDATED), or a Tenant Admin's restart
// request finds SES already checking again (PENDING / NOT_STARTED), the domain gets a fresh window:
// verificationStartedAt = now, checkCount = 0, state AWAITING_DNS (or VERIFIED if SES already
// confirms everything), and the 2/5/10/15/30-minute schedule starts again.

export type DomainSnapshot = {
  state: DomainState;
  mailFromDomain: string;
  verificationStartedAt: Date | null;
  verifiedAt: Date | null;
  lastObservedAt: Date | null;
  checkCount: number;
};

export type DomainPatch = {
  state: DomainState;
  identityArn?: string | null;
  dkimStatus?: string | null;
  dkimTokens?: string[];
  dkimSigningHostedZone?: string | null;
  dkimSigningKeyLength?: string | null;
  mailFromStatus?: string | null;
  mailFromBehavior?: string | null;
  associationPresent?: boolean | null;
  verifiedForSending?: boolean;
  driftCodes?: string[];
  lastErrorCode?: string | null;
  lastObservedAt?: Date;
  lastCheckedAt?: Date;
  verificationStartedAt?: Date | null;
  verifiedAt?: Date | null;
  checkCount?: number;
  nextCheckAt: Date | null;
};

export type Projection = { stale: boolean; patch: DomainPatch; scheduleCheckAt: Date | null };

/** A domain whose removal was requested is never checked or changed by a report again. */
const REMOVAL_STATES: ReadonlySet<DomainState> = new Set(["REMOVAL_REQUESTED", "REMOVED"]);

function scheduleFor(state: DomainState, snapshot: { checkCount: number; verificationStartedAt: Date | null }, now: Date): Date | null {
  if (state === "VERIFIED") return new Date(now.getTime() + VERIFIED_DRIFT_INTERVAL_MS);
  if (state === "DRIFTED") return new Date(now.getTime() + DRIFTED_CHECK_INTERVAL_MS);
  if (state === "AWAITING_DNS" && snapshot.verificationStartedAt) {
    return nextVerificationCheck({ checksDone: snapshot.checkCount, verificationStartedAt: snapshot.verificationStartedAt, now });
  }
  if (state === "VERIFICATION_TIMED_OUT") return nextTimedOutCheck({ verificationStartedAt: snapshot.verificationStartedAt, now });
  return null;
}

export function isFullyVerified(observation: ProvisioningObservation, mailFromDomain: string) {
  const identity = observation.identity;
  return !!identity && identity.exists && identity.dkimStatus === "SUCCESS" && identity.mailFromStatus === "SUCCESS"
    && identity.mailFromDomain === mailFromDomain && identity.verifiedForSending && identity.tagsOk
    && observation.association?.present === true;
}

export function projectReport(input: {
  domain: DomainSnapshot;
  kind: ProvisioningJobKind;
  outcome: ProvisioningOutcome;
  errorCode?: string | null;
  observedAt: Date;
  observation: ProvisioningObservation;
  now: Date;
  /** DKIM restart: `performed` = the RESTART_DKIM step was UPDATED; `tenantRequested` = a Tenant Admin's request job. */
  dkimRestart?: { performed: boolean; tenantRequested: boolean } | null;
}): Projection {
  const { domain, now } = input;
  if (REMOVAL_STATES.has(domain.state)) {
    return { stale: false, patch: { state: domain.state, nextCheckAt: null }, scheduleCheckAt: null };
  }
  if (domain.lastObservedAt && input.observedAt.getTime() < domain.lastObservedAt.getTime()) {
    const next = scheduleFor(domain.state, domain, now);
    return { stale: true, patch: { state: domain.state, nextCheckAt: next }, scheduleCheckAt: next };
  }
  const errorCode = input.errorCode ?? null;
  if (input.outcome === "TRANSIENT") {
    return { stale: false, patch: { state: domain.state, lastErrorCode: errorCode, nextCheckAt: null }, scheduleCheckAt: null };
  }
  if (input.outcome === "REVIEW_REQUIRED") {
    return { stale: false, patch: { state: "REVIEW_REQUIRED", lastErrorCode: errorCode ?? "REVIEW_REQUIRED", lastObservedAt: input.observedAt, nextCheckAt: null }, scheduleCheckAt: null };
  }
  if (input.outcome === "FAILED") {
    if (input.kind === "PROVISION") {
      return { stale: false, patch: { state: "FAILED", lastErrorCode: errorCode ?? "PROVISIONING_FAILED", lastObservedAt: input.observedAt, nextCheckAt: null }, scheduleCheckAt: null };
    }
    const next = scheduleFor(domain.state, domain, now);
    return { stale: false, patch: { state: domain.state, lastErrorCode: errorCode ?? "CHECK_FAILED", lastObservedAt: input.observedAt, nextCheckAt: next }, scheduleCheckAt: next };
  }

  // SUCCEEDED: project the observation.
  const observation = input.observation;
  const identity = observation.identity;
  const wasVerified = domain.state === "VERIFIED" || domain.state === "DRIFTED";
  // A restart (performed now, or requested and SES is already checking again) opens a fresh window.
  const restart = input.dkimRestart ?? null;
  const restarted = domain.state === "VERIFICATION_TIMED_OUT" && !!identity?.exists && identity.tagsOk && !!restart
    && (restart.performed || (restart.tenantRequested && (identity.dkimStatus === "PENDING" || identity.dkimStatus === "NOT_STARTED")));
  const checkCount = restarted ? 0 : input.kind === "PROVISION" ? domain.checkCount : domain.checkCount + 1;
  const patch: DomainPatch = {
    state: domain.state,
    lastErrorCode: null,
    lastObservedAt: input.observedAt,
    lastCheckedAt: now,
    checkCount,
    nextCheckAt: null,
  };
  if (identity) {
    patch.identityArn = identity.arn;
    patch.dkimStatus = identity.dkimStatus;
    if (identity.dkimTokens.length) patch.dkimTokens = [...identity.dkimTokens];
    patch.dkimSigningHostedZone = identity.signingHostedZone;
    patch.dkimSigningKeyLength = identity.signingKeyLength;
    patch.mailFromStatus = identity.mailFromStatus;
    patch.mailFromBehavior = identity.behaviorOnMxFailure;
    patch.verifiedForSending = identity.verifiedForSending;
  }
  if (observation.association) patch.associationPresent = observation.association.present;

  const verified = isFullyVerified(observation, domain.mailFromDomain);
  let verificationStartedAt = restarted ? now : domain.verificationStartedAt;
  if (verified) {
    patch.state = "VERIFIED";
    patch.driftCodes = [];
    patch.verifiedAt = domain.verifiedAt ?? now;
    patch.verifiedForSending = true;
  } else if (wasVerified) {
    patch.state = "DRIFTED";
    patch.driftCodes = detectDrift({ mailFromDomain: domain.mailFromDomain }, observation);
    if (!patch.driftCodes.length) patch.driftCodes = ["NOT_VERIFIED_FOR_SENDING"];
  } else if (!identity || !identity.exists) {
    patch.state = "REVIEW_REQUIRED";
    patch.lastErrorCode = "IDENTITY_MISSING";
  } else if (restarted) {
    // SES may still show the old FAILED for a moment right after the restart; the 2-minute check settles it.
    patch.state = "AWAITING_DNS";
    patch.driftCodes = [];
  } else if (identity.dkimStatus === "FAILED" || verificationTimedOut(verificationStartedAt, now)) {
    patch.state = "VERIFICATION_TIMED_OUT";
  } else {
    patch.state = "AWAITING_DNS";
    patch.driftCodes = [];
    if (!verificationStartedAt) verificationStartedAt = now;
  }
  if (patch.state === "VERIFIED") patch.verifiedForSending = true;
  if (verificationStartedAt !== domain.verificationStartedAt) patch.verificationStartedAt = verificationStartedAt;

  let next = scheduleFor(patch.state, { checkCount, verificationStartedAt }, now);
  if (patch.state === "AWAITING_DNS" && next === null) {
    patch.state = "VERIFICATION_TIMED_OUT";
    next = scheduleFor("VERIFICATION_TIMED_OUT", { checkCount, verificationStartedAt }, now);
  }
  patch.nextCheckAt = next;
  return { stale: false, patch, scheduleCheckAt: next };
}
