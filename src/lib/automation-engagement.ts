import { createHash } from "crypto";

// Communications P3 WP-3N (P3_PLAN §6.16, spec §9 and §14): pure rules for the workflow integration.
//   - engagement triggers: which "CommunicationMessageEvent" rows start which automation trigger type;
//   - "wait for engagement" steps: whether an engagement wakes a waiting step, and the step's outcome;
//   - the journey step's throttle / quiet hours on the routed (SES) path: the same rule the legacy B10
//     worker applies at claim (communications.ts marketingDeliveryDeferral), applied before the intent;
//   - the delayed fallback: only after a CONFIRMED failure, never after an uncertain acceptance (spec §14);
//   - stable idempotency keys for the routed send and its fallback.
// No database access here.

export const ENGAGEMENT_TRIGGER_TYPES = [
  "COMMUNICATION_DELIVERED",
  "COMMUNICATION_OPENED",
  "COMMUNICATION_CLICKED",
  "COMMUNICATION_BOUNCED",
  "COMMUNICATION_COMPLAINED",
  "COMMUNICATION_UNSUBSCRIBED",
] as const;
export type EngagementTriggerType = (typeof ENGAGEMENT_TRIGGER_TYPES)[number];

export function isEngagementTriggerType(value: unknown): value is EngagementTriggerType {
  return typeof value === "string" && (ENGAGEMENT_TRIGGER_TYPES as readonly string[]).includes(value);
}

export { OPEN_ESTIMATE_CAVEAT, SUSPECTED_AUTOMATED_NOTE } from "@/lib/automation-engagement-copy";

export type MessageEventFacts = {
  source: "LIFECYCLE" | "PROVIDER";
  eventType: string;
  bounceType?: string | null;
};

/** The trigger type a message history row starts, or null. Lifecycle rows start none (they are statuses). */
export function triggerTypeForMessageEvent(event: MessageEventFacts): EngagementTriggerType | null {
  if (event.source !== "PROVIDER") return null;
  switch (event.eventType) {
    case "DELIVERY": return "COMMUNICATION_DELIVERED";
    case "OPEN": return "COMMUNICATION_OPENED";
    case "CLICK": return "COMMUNICATION_CLICKED";
    case "BOUNCE": return "COMMUNICATION_BOUNCED";
    case "COMPLAINT": return "COMMUNICATION_COMPLAINED";
    default: return null;
  }
}

/** The message history event types the processor reads (engagement plus the failures the fallback needs). */
export const PROCESSOR_PROVIDER_EVENTS = ["DELIVERY", "OPEN", "CLICK", "BOUNCE", "COMPLAINT", "REJECT", "RENDERING_FAILURE"] as const;
export const PROCESSOR_LIFECYCLE_EVENTS = ["FAILED", "EXPIRED"] as const;

/**
 * Open and click triggers ignore events that look automated (WP-3L's suspectedAutomated flag: scanner user
 * agent, prefetch, a burst of links within seconds, ...) unless the trigger includes them. Other trigger
 * types are not affected.
 */
export function triggerAcceptsEngagement(trigger: Record<string, unknown>, engagement: { triggerType: EngagementTriggerType; suspectedAutomated: boolean }): boolean {
  if (engagement.triggerType !== "COMMUNICATION_OPENED" && engagement.triggerType !== "COMMUNICATION_CLICKED") return true;
  return !engagement.suspectedAutomated || trigger.includeSuspectedAutomated === true;
}

// ---------------------------------------------------------------------------------------------
// "Wait for engagement" step
// ---------------------------------------------------------------------------------------------
export const WAIT_FOR_ENGAGEMENT_NODE = "wait_for_engagement";
export type WaitEngagementEvent = "OPENED" | "CLICKED";
export const WAIT_TIMEOUT_MAX_MINUTES = 30 * 24 * 60;

export type WaitStepConfig = {
  events: WaitEngagementEvent[];
  sendNodeId: string | null;
  linkLabel: string | null;
  includeSuspectedAutomated: boolean;
  timeoutMinutes: number;
};

/** The wait step's settings with defaults: clicks only, any email this automation sent, 3 days. */
export function waitStepConfig(nodeData: Record<string, unknown>): WaitStepConfig {
  const raw = Array.isArray(nodeData.events) ? nodeData.events.map((value) => String(value).toUpperCase()) : [];
  const events = raw.filter((value): value is WaitEngagementEvent => value === "OPENED" || value === "CLICKED");
  const unit = String(nodeData.timeoutUnit ?? "days");
  const duration = Number(nodeData.timeoutDuration ?? 3);
  const perUnit = unit === "minutes" ? 1 : unit === "hours" ? 60 : 24 * 60;
  const minutes = Number.isFinite(duration) && duration > 0 ? Math.round(duration * perUnit) : 3 * 24 * 60;
  const label = typeof nodeData.linkLabel === "string" ? nodeData.linkLabel.trim() : "";
  const sendNodeId = typeof nodeData.sendNodeId === "string" && nodeData.sendNodeId.trim() ? nodeData.sendNodeId.trim() : null;
  return {
    events: events.length ? [...new Set(events)] : ["CLICKED"],
    sendNodeId,
    linkLabel: label ? label.slice(0, 100) : null,
    includeSuspectedAutomated: nodeData.includeSuspectedAutomated === true,
    timeoutMinutes: Math.min(WAIT_TIMEOUT_MAX_MINUTES, Math.max(1, minutes)),
  };
}

export type EngagementForWait = {
  triggerType: EngagementTriggerType;
  /** The send step (node id) of the automation that sent the message. */
  sendNodeId: string;
  linkLabel: string | null;
  suspectedAutomated: boolean;
  occurredAt: Date;
};

/** True when this engagement satisfies the waiting step (it started waiting at `since`). */
export function engagementMatchesWait(config: WaitStepConfig, engagement: EngagementForWait, since: Date): boolean {
  const kind: WaitEngagementEvent | null = engagement.triggerType === "COMMUNICATION_OPENED" ? "OPENED" : engagement.triggerType === "COMMUNICATION_CLICKED" ? "CLICKED" : null;
  if (!kind || !config.events.includes(kind)) return false;
  if (engagement.suspectedAutomated && !config.includeSuspectedAutomated) return false;
  if (config.sendNodeId && config.sendNodeId !== engagement.sendNodeId) return false;
  if (kind === "CLICKED" && config.linkLabel && (engagement.linkLabel ?? "").trim().toLowerCase() !== config.linkLabel.toLowerCase()) return false;
  // Engagement with an email sent before the step started waiting counts too (the step usually follows the
  // send), but never an event older than the wait's start minus a day of clock skew between writers.
  return engagement.occurredAt.getTime() >= since.getTime() - 24 * 60 * 60 * 1000;
}

export type WaitState = { since: string; deadline: string };
export type WaitOutcome = { kind: "START"; deadline: Date } | { kind: "ENGAGED" } | { kind: "TIMED_OUT" } | { kind: "STILL_WAITING"; deadline: Date };

/**
 * What a "wait for engagement" step does when the run reaches it: the first time it starts waiting
 * (`record.__engagementWaits[nodeId]` unset); when the processor woke it, `record.__engagement[nodeId]`
 * is set and it takes the engaged branch; at the deadline it takes the other branch; a resume before the
 * deadline without engagement (should not happen) waits again until the deadline.
 */
export function waitOutcome(record: Record<string, unknown>, nodeId: string, config: WaitStepConfig, now: Date): WaitOutcome {
  const engaged = (record.__engagement as Record<string, unknown> | undefined)?.[nodeId];
  if (engaged && typeof engaged === "object") return { kind: "ENGAGED" };
  const state = (record.__engagementWaits as Record<string, WaitState> | undefined)?.[nodeId];
  const deadline = state?.deadline ? new Date(state.deadline) : null;
  if (!deadline || Number.isNaN(deadline.getTime())) return { kind: "START", deadline: new Date(now.getTime() + config.timeoutMinutes * 60_000) };
  if (now.getTime() >= deadline.getTime() - 1000) return { kind: "TIMED_OUT" };
  return { kind: "STILL_WAITING", deadline };
}

const ENGAGED_LABELS = new Set(["engaged", "yes", "true"]);
const NOT_ENGAGED_LABELS = new Set(["no engagement", "not engaged", "timed out", "no", "false", "else"]);

/** The outgoing edges for the wait step's outcome (labels "Engaged" / "No engagement"; yes/no also work). */
export function waitBranchEdges<T extends object>(edges: T[], engaged: boolean): T[] {
  const labelOf = (edge: T) => {
    const value = edge as { label?: unknown; sourceHandle?: unknown };
    return String(value.label ?? value.sourceHandle ?? "").trim().toLowerCase();
  };
  const wanted = engaged ? ENGAGED_LABELS : NOT_ENGAGED_LABELS;
  const labelled = edges.filter((edge) => wanted.has(labelOf(edge)));
  if (labelled.length) return labelled;
  // Unlabelled edges: the engaged outcome follows them; a time-out stops the branch (nothing was asked for).
  const anyLabelled = edges.some((edge) => ENGAGED_LABELS.has(labelOf(edge)) || NOT_ENGAGED_LABELS.has(labelOf(edge)));
  return anyLabelled ? [] : engaged ? edges : [];
}

// ---------------------------------------------------------------------------------------------
// Throttle and quiet hours on the routed path
// ---------------------------------------------------------------------------------------------
export type StepDeliveryControls = { throttlePerMinute?: number | null; quietHours?: Record<string, unknown> | null; throttleKey?: string | null };
export type RoutedDeferral = { reason: "QUIET_HOURS" | "THROTTLE"; until: Date };

/**
 * The legacy B10 rule (communications.ts marketingDeliveryDeferral, embedded payload.deliveryControls),
 * unchanged, for a step whose email goes through the Communications intent instead:
 *   - only when the step has a throttle or quiet hours;
 *   - quiet hours apply unless explicitly disabled (`enabled: false`); missing start/end default to 21:00-09:00
 *     in the workspace time zone (so a step with only a throttle also keeps the default quiet hours, exactly
 *     as on the legacy path) -> wait until they end;
 *   - the throttle counts this step's sends in the last minute (per throttle key) -> wait a minute.
 * `quietExit` is communications.ts nextQuietHoursExit (one implementation of the time-zone rule).
 */
export function routedDeliveryDeferral(input: {
  controls: StepDeliveryControls | null | undefined;
  now: Date;
  timeZone: string;
  sentInLastMinute: number;
  quietExit: (now: Date, quietHours: Record<string, unknown>, timeZone: string) => Date | null;
}): RoutedDeferral | null {
  const controls = input.controls;
  if (!controls || (!controls.throttlePerMinute && !controls.quietHours)) return null;
  const quietHours = controls.quietHours || {};
  if (quietHours.enabled !== false) {
    const until = input.quietExit(input.now, quietHours, input.timeZone);
    if (until) return { reason: "QUIET_HOURS", until };
  }
  if (!controls.throttleKey) return null;
  const limit = Math.max(1, Number(controls.throttlePerMinute || 60));
  if (input.sentInLastMinute >= limit) return { reason: "THROTTLE", until: new Date(input.now.getTime() + 60_000) };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Delayed fallback: confirmed failures only (spec §14)
// ---------------------------------------------------------------------------------------------
export type FallbackEvidence = {
  /** The outbox row's current status and flags. */
  status: string;
  needsManualDecision: boolean;
  errorCode: string | null;
  /** A LIFECYCLE UNKNOWN_ACCEPTANCE row exists for the message. */
  unknownAcceptanceSeen: boolean;
  /** The credit reservation was ever HELD (a HOLD ledger entry: written only on UNKNOWN_ACCEPTANCE). */
  creditHeld: boolean;
};

export type FallbackDecision = { kind: "CONFIRMED_FAILURE"; reason: string } | { kind: "UNCERTAIN"; reason: string } | { kind: "NOT_A_FAILURE" };

const UNCERTAIN_ERROR_CODES = new Set(["MANUAL_TREATED_AS_FAILED", "UNKNOWN_ACCEPTANCE_OPEN", "UNKNOWN_ACCEPTANCE"]);

/** True when anything shows the provider may have accepted the message (P1-4.7, WP-J UNKNOWN_ACCEPTANCE). */
export function acceptanceUncertain(evidence: FallbackEvidence): boolean {
  return evidence.status === "UNKNOWN_ACCEPTANCE"
    || evidence.needsManualDecision
    || evidence.unknownAcceptanceSeen
    || evidence.creditHeld
    || (evidence.errorCode !== null && UNCERTAIN_ERROR_CODES.has(evidence.errorCode));
}

/**
 * Whether a message history row proves the email failed:
 *   - provider evidence (SES saw the message): a PERMANENT bounce, a REJECT or a RENDERING_FAILURE is a
 *     confirmed failure (an acceptance followed by a known non-delivery is not uncertain);
 *   - a CRM status FAILED or EXPIRED is confirmed only when nothing shows a possible acceptance (an
 *     UNKNOWN_ACCEPTANCE that was later failed or expired by an operator stays uncertain: no fallback);
 *   - everything else (delivery, transient bounce, complaint, suppressed, cancelled) is not a failure.
 */
export function fallbackDecisionForEvent(event: MessageEventFacts & { detailCode?: string | null }, evidence: FallbackEvidence): FallbackDecision {
  if (event.source === "PROVIDER") {
    if (event.eventType === "BOUNCE" && event.bounceType === "PERMANENT") return { kind: "CONFIRMED_FAILURE", reason: "HARD_BOUNCE" };
    if (event.eventType === "REJECT") return { kind: "CONFIRMED_FAILURE", reason: "PROVIDER_REJECTED" };
    if (event.eventType === "RENDERING_FAILURE") return { kind: "CONFIRMED_FAILURE", reason: "RENDERING_FAILURE" };
    return { kind: "NOT_A_FAILURE" };
  }
  if (event.eventType !== "FAILED" && event.eventType !== "EXPIRED") return { kind: "NOT_A_FAILURE" };
  const withCode = { ...evidence, errorCode: evidence.errorCode ?? event.detailCode ?? null };
  if (acceptanceUncertain(withCode)) return { kind: "UNCERTAIN", reason: "UNCERTAIN_ACCEPTANCE" };
  return { kind: "CONFIRMED_FAILURE", reason: event.eventType === "FAILED" ? "SEND_FAILED" : "EXPIRED_UNSENT" };
}

export const FALLBACK_DELAY_MAX_MINUTES = 7 * 24 * 60;

export function fallbackDelayMinutes(value: unknown): number {
  const minutes = Math.round(Number(value ?? 0));
  return Number.isFinite(minutes) ? Math.min(FALLBACK_DELAY_MAX_MINUTES, Math.max(0, minutes)) : 0;
}

// ---------------------------------------------------------------------------------------------
// Idempotency keys (WP-J pattern ^[A-Za-z0-9._:-]{8,180}$)
// ---------------------------------------------------------------------------------------------
function digest(parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000"), "utf8").digest("hex").slice(0, 48);
}

/** One routed send per (run segment, step, record): a retried segment answers the message it already queued. */
export function routedSendIdempotencyKey(input: { tenantId: string; automationId: string | null; nodeId: string; idempotencyBase: string; entityType: string; entityId: string }): string {
  return `wf.${digest(["wp3n.send.v1", input.tenantId, input.automationId ?? "", input.nodeId, input.idempotencyBase, input.entityType, input.entityId])}`;
}

/** One fallback per original message. */
export function fallbackIdempotencyKey(tenantId: string, outboxId: string): string {
  return `wffb.${digest(["wp3n.fallback.v1", tenantId, outboxId])}`;
}

/** A send step that sends an approved template version (catalogue) instead of its own text. */
export function sendStepTemplateId(nodeData: Record<string, unknown>): string | null {
  if (String(nodeData.channel ?? "EMAIL").toUpperCase() !== "EMAIL") return null;
  if (String(nodeData.contentMode ?? (nodeData.templateId ? "TEMPLATE" : "TEXT")).toUpperCase() !== "TEMPLATE") return null;
  const id = typeof nodeData.templateId === "string" ? nodeData.templateId.trim() : "";
  return id && /^[A-Za-z0-9._:-]{1,128}$/.test(id) ? id : null;
}

export const TEMPLATE_STEP_CATEGORIES = ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"] as const;
export type TemplateStepCategory = (typeof TEMPLATE_STEP_CATEGORIES)[number];

export type TemplateStepProblem =
  | "TEMPLATE_NOT_FOUND"
  | "TEMPLATE_NOT_EMAIL"
  | "TEMPLATE_NOT_APPROVED"
  | "TEMPLATE_ARCHIVED"
  | "TEMPLATE_PURPOSE_MISSING"
  | "CATEGORY_INVALID"
  | "CATEGORY_MISMATCH";

/** What is wrong with a template step's chosen version and category, or null (pure; the row comes from the DB). */
export function templateStepProblem(
  nodeData: Record<string, unknown>,
  template: { channel: string; approvalStatus: string | null; isActive: boolean | null; purpose: string | null } | null,
): TemplateStepProblem | null {
  if (!template) return "TEMPLATE_NOT_FOUND";
  if (template.channel !== "EMAIL") return "TEMPLATE_NOT_EMAIL";
  if (template.approvalStatus !== "APPROVED") return "TEMPLATE_NOT_APPROVED";
  if (template.isActive === false) return "TEMPLATE_ARCHIVED";
  if (!template.purpose) return "TEMPLATE_PURPOSE_MISSING";
  const category = String(nodeData.emailCategory ?? template.purpose);
  if (!(TEMPLATE_STEP_CATEGORIES as readonly string[]).includes(category)) return "CATEGORY_INVALID";
  if (category !== template.purpose) return "CATEGORY_MISMATCH";
  return null;
}

// ---------------------------------------------------------------------------------------------
// Durable cursor
// ---------------------------------------------------------------------------------------------
/** `exactAt`: the time as the database writes it. A Date drops the microseconds, and rows would be read again. */
export type Cursor = { cursorAt: Date; exactAt?: string; cursorId: string };

/** Where the cursor goes after a read: the last row when the batch was full, else the read's upper bound. */
export function nextCursor(rows: Array<{ at: Date; exactAt?: string; id: string }>, batchSize: number, upper: Date, current: Cursor): Cursor {
  if (rows.length >= batchSize) {
    const last = rows[rows.length - 1];
    return { cursorAt: new Date(last.at), exactAt: last.exactAt, cursorId: last.id };
  }
  return upper.getTime() > current.cursorAt.getTime() ? { cursorAt: upper, cursorId: "" } : current;
}
