// Communications P2 WP-L: the vocabulary of a client-domain email's timeline (spec §10). Client-safe:
// no server imports. Used by the projection (src/lib/server/comm-timeline.ts), the record feed and
// the history modal.
//
// Two sources:
//   LIFECYCLE  a status the message reached in the CRM (one row per status): QUEUED, SENT (accepted by
//              the provider), FAILED, SUPPRESSED, CANCELLED, EXPIRED, UNKNOWN_ACCEPTANCE.
//   PROVIDER   a projected provider event (one row per provider event, so genuine repeats are kept):
//              SES SEND, DELIVERY, BOUNCE, COMPLAINT, REJECT, DELIVERY_DELAY, RENDERING_FAILURE, and
//              OPEN / CLICK once tracking exists (P2 sets have no tracking, so none arrive yet).
// "Delivered" means the recipient's server accepted the message, not that it reached the inbox. Opens
// and clicks are observed signals (scanners and privacy proxies make them too), never proof a person
// read the message, and never notified as a human action.

export const LIFECYCLE_EVENT_TYPES = ["QUEUED", "SENT", "FAILED", "SUPPRESSED", "CANCELLED", "EXPIRED", "UNKNOWN_ACCEPTANCE"] as const;
export const PROVIDER_EVENT_TYPES = ["SEND", "DELIVERY", "BOUNCE", "COMPLAINT", "REJECT", "DELIVERY_DELAY", "RENDERING_FAILURE", "OPEN", "CLICK"] as const;
export type LifecycleEventType = (typeof LIFECYCLE_EVENT_TYPES)[number];
export type ProviderTimelineEventType = (typeof PROVIDER_EVENT_TYPES)[number];
export type TimelineEventType = LifecycleEventType | ProviderTimelineEventType;
export type TimelineEventSource = "LIFECYCLE" | "PROVIDER";

/** Outbox statuses that get a LIFECYCLE row (SENDING is transient and gets none). */
export function lifecycleEventForStatus(status: string | null | undefined): LifecycleEventType | null {
  const value = String(status ?? "");
  return (LIFECYCLE_EVENT_TYPES as readonly string[]).includes(value) ? (value as LifecycleEventType) : null;
}

/**
 * Events that may move a message card up the timeline and become its "Latest activity" (spec §10:
 * "activity_sort_at = max(original_activity_at, latest_eligible_event_at)"). SEND and the lifecycle
 * QUEUED/SENT are the send itself, and a delay is not news, so they never reorder the timeline.
 */
export const SORT_ELIGIBLE_EVENT_TYPES = ["DELIVERY", "BOUNCE", "COMPLAINT", "REJECT", "RENDERING_FAILURE", "OPEN", "CLICK", "FAILED"] as const;
export type SortEligibleEventType = (typeof SORT_ELIGIBLE_EVENT_TYPES)[number];
export function isSortEligible(type: string): type is SortEligibleEventType {
  return (SORT_ELIGIBLE_EVENT_TYPES as readonly string[]).includes(type);
}

// Tie-break for two eligible events at the same instant (stable, never by ingestion order).
const ELIGIBLE_RANK: Record<SortEligibleEventType, number> = { DELIVERY: 1, OPEN: 2, CLICK: 3, RENDERING_FAILURE: 4, REJECT: 5, FAILED: 6, BOUNCE: 7, COMPLAINT: 8 };
export function eligibleRank(type: string): number {
  return isSortEligible(type) ? ELIGIBLE_RANK[type] : 0;
}

/** True when `candidate` should replace `current` as the latest eligible event (monotonic). Pure. */
export function isLaterEvent(candidate: { type: string; at: Date | string }, current: { type: string | null; at: Date | string | null } | null): boolean {
  if (!isSortEligible(candidate.type)) return false;
  if (!current || !current.at || !current.type) return true;
  const a = new Date(candidate.at).getTime();
  const b = new Date(current.at).getTime();
  if (a !== b) return a > b;
  return eligibleRank(candidate.type) > eligibleRank(current.type);
}

/** The sort key: never earlier than the activity itself, never moved backwards. Pure. */
export function nextSortAt(createdAt: Date | string, currentSortAt: Date | string | null, latestEligibleAt: Date | string | null): Date {
  const times = [createdAt, currentSortAt, latestEligibleAt].filter((value): value is Date | string => value !== null && value !== undefined).map((value) => new Date(value).getTime());
  return new Date(Math.max(...times));
}

/**
 * The activity outcome (the existing "delivery" status vocabulary, src/lib/display/status.ts) from
 * the message's own state. Delivery is shown as delivered even after a later open or click ("do not
 * replace delivered with clicked"); a complaint after delivery shows as the complaint.
 */
export function messageActivityOutcome(row: { status: string; deliveryState?: string | null }): string {
  switch (row.status) {
    case "QUEUED":
    case "SENDING":
      return "QUEUED";
    case "UNKNOWN_ACCEPTANCE":
      return "SENDING";
    case "FAILED":
      return "FAILED";
    case "SUPPRESSED":
      return "SUPPRESSED";
    case "CANCELLED":
      return "CANCELLED";
    case "EXPIRED":
      return "NOT_SENT";
    case "SENT":
      switch (row.deliveryState) {
        case "DELIVERED": return "DELIVERED";
        case "BOUNCED": return "BOUNCED";
        case "COMPLAINED": return "COMPLAINED";
        case "REJECTED": return "REJECTED";
        default: return "SENT";
      }
    default:
      return "QUEUED";
  }
}

const EVENT_LABELS: Record<TimelineEventType, string> = {
  QUEUED: "Queued",
  SENT: "Accepted for delivery",
  FAILED: "Failed",
  SUPPRESSED: "Not sent: address suppressed",
  CANCELLED: "Cancelled before sending",
  EXPIRED: "Expired before sending",
  UNKNOWN_ACCEPTANCE: "Delivery status unknown",
  SEND: "Sent by the provider",
  DELIVERY: "Delivered",
  BOUNCE: "Bounced",
  COMPLAINT: "Marked as spam",
  REJECT: "Rejected by the provider",
  DELIVERY_DELAY: "Delivery delayed",
  RENDERING_FAILURE: "Couldn't be rendered",
  OPEN: "Opened (observed)",
  CLICK: "Link clicked (observed)",
};

/** A short label for an event; bounces say whether they were permanent. */
export function timelineEventLabel(type: string, bounceType?: string | null): string {
  if (type === "BOUNCE") {
    if (bounceType === "PERMANENT") return "Bounced (permanent)";
    if (bounceType === "TRANSIENT") return "Bounced (temporary)";
  }
  return EVENT_LABELS[type as TimelineEventType] ?? type;
}

// Owner, 22 Dec 2026: a record's message history (the timeline card and the history window) shows only
// Queued, Delivered, Opened, Link clicked and the outcomes that went wrong, in plain words without
// brackets. The send's inner steps (sent by the provider, accepted for delivery, delivery delayed) and
// opens/clicks that look automatic are not shown there; the platform email console keeps every row.
const RECORD_HISTORY_LABELS: Partial<Record<TimelineEventType, string>> = {
  QUEUED: "Queued",
  DELIVERY: "Delivered",
  OPEN: "Opened",
  CLICK: "Link clicked",
  BOUNCE: "Bounced",
  COMPLAINT: "Marked as spam",
  REJECT: "Rejected",
  RENDERING_FAILURE: "Couldn't be sent",
  FAILED: "Failed",
  SUPPRESSED: "Not sent: address suppressed",
  CANCELLED: "Cancelled before sending",
  EXPIRED: "Expired before sending",
  UNKNOWN_ACCEPTANCE: "Delivery status unknown",
};

/** The record history's label for an event, or null when the record history doesn't show it. */
export function recordHistoryLabel(type: string, automated?: boolean | null): string | null {
  if (automated && (type === "OPEN" || type === "CLICK")) return null;
  return RECORD_HISTORY_LABELS[type as TimelineEventType] ?? null;
}

/** The latest-activity word ("Latest activity: Click at 12:30 AM" → "Clicked"). */
export function latestActivityWord(type: string): string {
  switch (type) {
    case "DELIVERY": return "Delivered";
    case "BOUNCE": return "Bounced";
    case "COMPLAINT": return "Marked as spam";
    case "REJECT": return "Rejected";
    case "RENDERING_FAILURE": return "Rendering failed";
    case "OPEN": return "Opened";
    case "CLICK": return "Clicked";
    case "FAILED": return "Failed";
    default: return timelineEventLabel(type);
  }
}

// Stable reasons a message did not go out (WP-A/WP-G/WP-H/WP-I/WP-J codes), in plain words.
const REASONS: Record<string, string> = {
  CONSENT_REQUIRED: "The recipient's consent or preferences no longer allow this email",
  DO_NOT_EMAIL: "The recipient is marked Do not Email",
  OPTED_OUT: "The recipient opted out",
  SUPPRESSED: "The address is on the suppression list",
  FEATURE_DISABLED: "Email sending is turned off for this workspace",
  COMMUNICATIONS_PAUSED: "Sending is paused",
  TRIAL_EXPIRED: "The trial has ended",
  TENANT_INACTIVE: "The workspace is not active",
  DOMAIN_UNVERIFIED: "The sending domain is not verified",
  SENDER_REQUIRED: "No sender is allowed for this email",
  FORBIDDEN: "The sender is no longer allowed",
  APPROVAL_REQUIRED: "The template needs approval",
  TEMPLATE_NOT_SENDABLE: "The template can't be sent",
  EXPIRED: "It wasn't sent in time",
  UNKNOWN_ACCEPTANCE_EXPIRED: "The provider never confirmed it",
  MANUAL_TREATED_AS_FAILED: "Marked as failed by an administrator",
  MANUAL_TREATED_AS_SENT: "Marked as sent by an administrator",
  INSUFFICIENT_CREDITS: "Not enough email credits",
  QUOTA_EXCEEDED: "The monthly email allowance is used up",
};

export function timelineReason(code: string | null | undefined): string | null {
  if (!code) return null;
  return REASONS[code] ?? null;
}

/** The entry point a message came from, for the card ("Sent by"). */
export function entryPointLabel(entryPoint: string | null | undefined): string | null {
  switch (entryPoint) {
    case "INDIVIDUAL": return "A person";
    case "BULK": return "Bulk send";
    case "WORKFLOW": return "Workflow";
    case "API": return "API";
    case "CAMPAIGN": return "Campaign";
    default: return null;
  }
}

/** One nested history entry as the feed and the modal return it. */
export type TimelineEvent = {
  id: string;
  source: TimelineEventSource;
  type: TimelineEventType;
  label: string;
  at: string;
  reason: string | null;
  simulator: boolean;
};
