// Communications P1 WP-4: the explicit message state model (P1_PLAN §10 E4/E5; spec §4, §10, T07/T08).
// Pure functions only (no database, no I/O), shared by the CRM operations (P1-2.4/2.5), the
// reconciliation jobs (P1-2.6) and the provider-event projection (P1-3.5).
//
// Two separate axes, never merged:
//   1. Lifecycle status (who owns the message, was the provider call accepted):
//      QUEUED -> SENDING -> SENT | FAILED | QUEUED (proven transient, pre-acceptance) | UNKNOWN_ACCEPTANCE | EXPIRED
//      Provider ACCEPTANCE is SENT + acceptedAt. It is not delivery.
//      UNKNOWN_ACCEPTANCE (the request may have been transmitted) never goes back to QUEUED/SENDING:
//      it is resolved only by provider evidence (an event for that message), a manual decision, or expiry.
//   2. Delivery state (what the recipient side did, from provider events):
//      NONE < DELAYED < REJECTED < BOUNCED < DELIVERED < COMPLAINED
//      The projection is the maximum by that rank (a join): commutative, associative and idempotent,
//      so duplicates and out-of-order arrival give the same result. A later BOUNCE never erases
//      DELIVERED (spec §4 "never ... erase delivered status"); a complaint implies delivery.
//
// Simulator events (recipient domain simulator.amazonses.com) may move the test message's own state
// but never cause suppression, history, analytics or billing effects (spec §7/§10, T06, D09).
// Every list here must equal the CHECK lists in migrations 0171/0172 (tests/comm-message-state.test.ts
// compares them).

export const COMM_PROVIDER_EVENT_TYPES = ["SEND", "DELIVERY", "BOUNCE", "COMPLAINT", "REJECT", "DELIVERY_DELAY", "RENDERING_FAILURE"] as const;
export type CommProviderEventType = (typeof COMM_PROVIDER_EVENT_TYPES)[number];

export const COMM_BOUNCE_TYPES = ["PERMANENT", "TRANSIENT", "UNDETERMINED"] as const;
export type CommBounceType = (typeof COMM_BOUNCE_TYPES)[number];

/** Ascending rank: the projection never moves to a lower entry. */
export const COMM_DELIVERY_STATES = ["NONE", "DELAYED", "REJECTED", "BOUNCED", "DELIVERED", "COMPLAINED"] as const;
export type CommDeliveryState = (typeof COMM_DELIVERY_STATES)[number];

export const COMM_MESSAGE_STATUSES = ["QUEUED", "SENDING", "SENT", "FAILED", "SUPPRESSED", "CANCELLED", "UNKNOWN_ACCEPTANCE", "EXPIRED"] as const;
export type CommMessageStatus = (typeof COMM_MESSAGE_STATUSES)[number];

export const COMM_ATTEMPT_OUTCOMES = ["ACCEPTED", "REJECTED", "TRANSIENT", "UNKNOWN_ACCEPTANCE"] as const;
export type CommAttemptOutcome = (typeof COMM_ATTEMPT_OUTCOMES)[number];

export const COMM_SIMULATOR_DOMAIN = "simulator.amazonses.com";

const TERMINAL: ReadonlySet<CommMessageStatus> = new Set(["SENT", "FAILED", "SUPPRESSED", "CANCELLED", "EXPIRED"]);

// Every lifecycle edge the CRM may take. Anything not listed is refused.
const TRANSITIONS: Readonly<Record<CommMessageStatus, readonly CommMessageStatus[]>> = {
  QUEUED: ["SENDING", "SUPPRESSED", "CANCELLED", "EXPIRED", "FAILED"],
  // FAILED: proven permanent rejection; QUEUED: proven transient failure before acceptance was possible.
  SENDING: ["SENT", "FAILED", "QUEUED", "UNKNOWN_ACCEPTANCE", "EXPIRED"],
  // Provider evidence or a manual "it was sent" -> SENT; manual "it was not sent" -> FAILED; expiry.
  UNKNOWN_ACCEPTANCE: ["SENT", "FAILED", "EXPIRED"],
  SENT: [],
  FAILED: [],
  SUPPRESSED: [],
  CANCELLED: [],
  EXPIRED: [],
};

export function isTerminalStatus(status: CommMessageStatus): boolean {
  return TERMINAL.has(status);
}

export function canTransition(from: CommMessageStatus, to: CommMessageStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Provider acceptance (the API took the message). Says nothing about delivery. */
export function isAccepted(status: CommMessageStatus): boolean {
  return status === "SENT";
}

/** The recipient's server accepted it (not "read", not "in the inbox"). */
export function isDelivered(state: CommDeliveryState): boolean {
  return state === "DELIVERED" || state === "COMPLAINED";
}

export function deliveryRank(state: CommDeliveryState): number {
  return COMM_DELIVERY_STATES.indexOf(state);
}

export function joinDeliveryState(a: CommDeliveryState, b: CommDeliveryState): CommDeliveryState {
  return deliveryRank(a) >= deliveryRank(b) ? a : b;
}

export function deliveryStateForEvent(type: CommProviderEventType): CommDeliveryState {
  switch (type) {
    case "SEND":
      return "NONE";
    case "DELIVERY_DELAY":
      return "DELAYED";
    // Both mean SES accepted the API call but did not send the message on.
    case "REJECT":
    case "RENDERING_FAILURE":
      return "REJECTED";
    case "BOUNCE":
      return "BOUNCED";
    case "DELIVERY":
      return "DELIVERED";
    case "COMPLAINT":
      return "COMPLAINED";
  }
}

export function isSimulatorRecipientDomain(domain: string): boolean {
  return domain.trim().toLowerCase() === COMM_SIMULATOR_DOMAIN;
}

export function isSimulatorAddress(address: string): boolean {
  const at = address.lastIndexOf("@");
  return at > 0 && isSimulatorRecipientDomain(address.slice(at + 1));
}

// ---------------------------------------------------------------------------------------------
// Attempt outcomes (the service's comm.attempt_result, applied by the CRM under the claim fence)
// ---------------------------------------------------------------------------------------------
export type CommOutcomeInput = {
  status: CommMessageStatus;
  outcome: CommAttemptOutcome;
  /** Attempts made so far, including this one. */
  attempts: number;
  maxAttempts: number;
  /** When a TRANSIENT retry would run (backoff already applied by the caller). */
  retryAt: Date;
  expiresAt: Date | null;
};

export type CommOutcomeResult =
  | { kind: "REFUSED"; reason: "NOT_SENDING" }
  | { kind: "APPLIED"; status: CommMessageStatus; accepted: boolean; retryAt: Date | null };

export function applyAttemptOutcome(input: CommOutcomeInput): CommOutcomeResult {
  if (input.status !== "SENDING") return { kind: "REFUSED", reason: "NOT_SENDING" };
  switch (input.outcome) {
    case "ACCEPTED":
      return { kind: "APPLIED", status: "SENT", accepted: true, retryAt: null };
    case "REJECTED":
      return { kind: "APPLIED", status: "FAILED", accepted: false, retryAt: null };
    case "UNKNOWN_ACCEPTANCE":
      // Never a blind resend: held until evidence, a manual decision or expiry.
      return { kind: "APPLIED", status: "UNKNOWN_ACCEPTANCE", accepted: false, retryAt: null };
    case "TRANSIENT": {
      if (input.expiresAt && input.retryAt.getTime() >= input.expiresAt.getTime()) {
        return { kind: "APPLIED", status: "EXPIRED", accepted: false, retryAt: null };
      }
      if (input.attempts >= input.maxAttempts) return { kind: "APPLIED", status: "FAILED", accepted: false, retryAt: null };
      return { kind: "APPLIED", status: "QUEUED", accepted: false, retryAt: input.retryAt };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Provider events (comm.provider_event_inbox rows, projected by the CRM)
// ---------------------------------------------------------------------------------------------
export type CommProjectionState = {
  status: CommMessageStatus;
  deliveryState: CommDeliveryState;
  acceptedAt: Date | null;
  latestEventAt: Date | null;
  latestEventType: CommProviderEventType | null;
};

export type CommNormalizedEvent = {
  eventType: CommProviderEventType;
  bounceType: CommBounceType | null;
  occurredAt: Date;
  isSimulator: boolean;
};

export type CommEventEffects = {
  /** Platform/tenant suppression to record (never for simulator traffic). */
  suppression: "HARD_BOUNCE" | "COMPLAINT" | null;
  /** May appear in the communication history/timeline. */
  history: boolean;
  /** May count in metrics and reports. */
  analytics: boolean;
  /** A billable acceptance became known through this event (tenant rows from P2). */
  billing: boolean;
};

export const COMM_NO_EFFECTS: Readonly<CommEventEffects> = Object.freeze({ suppression: null, history: false, analytics: false, billing: false });

export type CommEventProjectionResult =
  | { kind: "DUPLICATE"; state: CommProjectionState; effects: CommEventEffects }
  | { kind: "CONFLICT"; reason: "STATUS_NOT_ACCEPTABLE"; state: CommProjectionState; effects: CommEventEffects }
  | { kind: "APPLIED"; state: CommProjectionState; changed: boolean; acceptedNow: boolean; effects: CommEventEffects };

// Tie-break for two events with the same timestamp, so "latest event" doesn't depend on arrival order.
const EVENT_ORDER: readonly CommProviderEventType[] = ["SEND", "DELIVERY_DELAY", "RENDERING_FAILURE", "REJECT", "BOUNCE", "DELIVERY", "COMPLAINT"];

function isLater(at: Date, type: CommProviderEventType, thanAt: Date | null, thanType: CommProviderEventType | null): boolean {
  if (!thanAt || !thanType) return true;
  if (at.getTime() !== thanAt.getTime()) return at.getTime() > thanAt.getTime();
  return EVENT_ORDER.indexOf(type) > EVENT_ORDER.indexOf(thanType);
}

export function assertValidEvent(event: CommNormalizedEvent): void {
  if (!COMM_PROVIDER_EVENT_TYPES.includes(event.eventType)) throw new Error("COMM_EVENT_INVALID");
  if (!(event.occurredAt instanceof Date) || Number.isNaN(event.occurredAt.getTime())) throw new Error("COMM_EVENT_INVALID");
  if ((event.eventType === "BOUNCE") !== (event.bounceType !== null)) throw new Error("COMM_EVENT_INVALID");
  if (event.bounceType !== null && !COMM_BOUNCE_TYPES.includes(event.bounceType)) throw new Error("COMM_EVENT_INVALID");
  if (typeof event.isSimulator !== "boolean") throw new Error("COMM_EVENT_INVALID");
}

export function suppressionForEvent(event: CommNormalizedEvent): CommEventEffects["suppression"] {
  if (event.isSimulator) return null;
  if (event.eventType === "BOUNCE" && event.bounceType === "PERMANENT") return "HARD_BOUNCE";
  if (event.eventType === "COMPLAINT") return "COMPLAINT";
  return null;
}

/**
 * Projects one provider event onto a message. `alreadyProjected` is true when this exact event
 * (its inbox row / canonical fingerprint) was projected before: the result is then DUPLICATE with no
 * effects, so effects that are not idempotent (history, metrics) happen once. The state part is a
 * join and would be unchanged anyway.
 *
 * Every SES event for a message proves the provider accepted the API call (even REJECT and
 * RENDERING_FAILURE come after acceptance), so SENDING / UNKNOWN_ACCEPTANCE become SENT. acceptedAt
 * is captured once and never moved. An event for a message the CRM never handed to the provider
 * (QUEUED) or already closed otherwise (FAILED, SUPPRESSED, CANCELLED, EXPIRED) is a CONFLICT: the
 * caller quarantines it for a manual decision and changes nothing.
 */
export function projectProviderEvent(current: CommProjectionState, event: CommNormalizedEvent, options: { alreadyProjected: boolean }): CommEventProjectionResult {
  assertValidEvent(event);
  if (options.alreadyProjected) return { kind: "DUPLICATE", state: current, effects: { ...COMM_NO_EFFECTS } };

  let status = current.status;
  let acceptedAt = current.acceptedAt;
  let acceptedNow = false;
  if (status === "SENDING" || status === "UNKNOWN_ACCEPTANCE") {
    status = "SENT";
    acceptedNow = acceptedAt === null;
    acceptedAt = acceptedAt ?? event.occurredAt;
  } else if (status !== "SENT") {
    return { kind: "CONFLICT", reason: "STATUS_NOT_ACCEPTABLE", state: current, effects: { ...COMM_NO_EFFECTS } };
  }

  const later = isLater(event.occurredAt, event.eventType, current.latestEventAt, current.latestEventType);
  const next: CommProjectionState = {
    status,
    deliveryState: joinDeliveryState(current.deliveryState, deliveryStateForEvent(event.eventType)),
    acceptedAt,
    latestEventAt: later ? event.occurredAt : current.latestEventAt,
    latestEventType: later ? event.eventType : current.latestEventType,
  };
  const changed =
    next.status !== current.status ||
    next.deliveryState !== current.deliveryState ||
    next.acceptedAt?.getTime() !== current.acceptedAt?.getTime() ||
    next.latestEventAt?.getTime() !== current.latestEventAt?.getTime() ||
    next.latestEventType !== current.latestEventType;
  const effects: CommEventEffects = event.isSimulator
    ? { ...COMM_NO_EFFECTS }
    : { suppression: suppressionForEvent(event), history: true, analytics: true, billing: acceptedNow };
  return { kind: "APPLIED", state: next, changed, acceptedNow, effects };
}
