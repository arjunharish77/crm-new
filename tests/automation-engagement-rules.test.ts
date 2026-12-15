import { describe, expect, it } from "vitest";
import {
  OPEN_ESTIMATE_CAVEAT,
  acceptanceUncertain,
  engagementMatchesWait,
  fallbackDecisionForEvent,
  fallbackDelayMinutes,
  fallbackIdempotencyKey,
  nextCursor,
  routedDeliveryDeferral,
  routedSendIdempotencyKey,
  sendStepTemplateId,
  templateStepProblem,
  triggerAcceptsEngagement,
  triggerTypeForMessageEvent,
  waitBranchEdges,
  waitOutcome,
  waitStepConfig,
  type FallbackEvidence,
} from "@/lib/automation-engagement";

import { splitTestIndex, splitTestKey, splitTestRoll } from "@/lib/automation-split-test";

// Communications P3 WP-3N: the pure rules of the workflow integration (engagement triggers, wait steps,
// routed throttle / quiet hours, confirmed-failure fallback, idempotency keys, template steps, cursor).

const clean: FallbackEvidence = { status: "FAILED", needsManualDecision: false, errorCode: null, unknownAcceptanceSeen: false, creditHeld: false };

describe("engagement trigger mapping", () => {
  it("maps provider history rows to trigger types; lifecycle rows start nothing", () => {
    expect(triggerTypeForMessageEvent({ source: "PROVIDER", eventType: "DELIVERY" })).toBe("COMMUNICATION_DELIVERED");
    expect(triggerTypeForMessageEvent({ source: "PROVIDER", eventType: "OPEN" })).toBe("COMMUNICATION_OPENED");
    expect(triggerTypeForMessageEvent({ source: "PROVIDER", eventType: "CLICK" })).toBe("COMMUNICATION_CLICKED");
    expect(triggerTypeForMessageEvent({ source: "PROVIDER", eventType: "BOUNCE", bounceType: "TRANSIENT" })).toBe("COMMUNICATION_BOUNCED");
    expect(triggerTypeForMessageEvent({ source: "PROVIDER", eventType: "COMPLAINT" })).toBe("COMMUNICATION_COMPLAINED");
    expect(triggerTypeForMessageEvent({ source: "PROVIDER", eventType: "REJECT" })).toBeNull();
    expect(triggerTypeForMessageEvent({ source: "LIFECYCLE", eventType: "FAILED" })).toBeNull();
  });

  it("open/click triggers ignore suspected-automated events unless the trigger includes them; other triggers are unaffected", () => {
    expect(triggerAcceptsEngagement({}, { triggerType: "COMMUNICATION_CLICKED", suspectedAutomated: true })).toBe(false);
    expect(triggerAcceptsEngagement({ includeSuspectedAutomated: true }, { triggerType: "COMMUNICATION_CLICKED", suspectedAutomated: true })).toBe(true);
    expect(triggerAcceptsEngagement({}, { triggerType: "COMMUNICATION_OPENED", suspectedAutomated: false })).toBe(true);
    expect(triggerAcceptsEngagement({}, { triggerType: "COMMUNICATION_BOUNCED", suspectedAutomated: true })).toBe(true);
  });

  it("the open caveat says opens are estimates", () => {
    expect(OPEN_ESTIMATE_CAVEAT).toMatch(/^Opens are estimates/);
  });
});

describe("wait for engagement", () => {
  const since = new Date("2026-12-14T10:00:00Z");
  const click = { triggerType: "COMMUNICATION_CLICKED" as const, sendNodeId: "send-1", linkLabel: "Book a visit", suspectedAutomated: false, occurredAt: new Date("2026-12-14T11:00:00Z") };

  it("defaults: clicks only, any send step, no label, suspected excluded, 3 days", () => {
    expect(waitStepConfig({})).toEqual({ events: ["CLICKED"], sendNodeId: null, linkLabel: null, includeSuspectedAutomated: false, timeoutMinutes: 3 * 24 * 60 });
    expect(waitStepConfig({ events: ["opened", "CLICKED", "x"], timeoutDuration: 2, timeoutUnit: "hours" })).toMatchObject({ events: ["OPENED", "CLICKED"], timeoutMinutes: 120 });
    expect(waitStepConfig({ timeoutDuration: 9999, timeoutUnit: "days" }).timeoutMinutes).toBe(30 * 24 * 60);
  });

  it("matches the event kind, the send step, the link label (case-insensitive) and the suspected flag", () => {
    const config = waitStepConfig({ events: ["CLICKED"], sendNodeId: "send-1", linkLabel: "book a VISIT" });
    expect(engagementMatchesWait(config, click, since)).toBe(true);
    expect(engagementMatchesWait(config, { ...click, linkLabel: "Unsubscribe" }, since)).toBe(false);
    expect(engagementMatchesWait(config, { ...click, sendNodeId: "send-2" }, since)).toBe(false);
    expect(engagementMatchesWait(config, { ...click, suspectedAutomated: true }, since)).toBe(false);
    expect(engagementMatchesWait({ ...config, includeSuspectedAutomated: true }, { ...click, suspectedAutomated: true }, since)).toBe(true);
    expect(engagementMatchesWait(config, { ...click, triggerType: "COMMUNICATION_OPENED" }, since)).toBe(false);
    expect(engagementMatchesWait(waitStepConfig({ events: ["OPENED"] }), { ...click, triggerType: "COMMUNICATION_OPENED", linkLabel: null }, since)).toBe(true);
    expect(engagementMatchesWait(config, { ...click, occurredAt: new Date("2026-12-12T10:00:00Z") }, since)).toBe(false);
  });

  it("outcome: start, engaged when woken, timed out at the deadline, still waiting before it", () => {
    const now = new Date("2026-12-14T10:00:00Z");
    const config = waitStepConfig({ timeoutDuration: 1, timeoutUnit: "hours" });
    expect(waitOutcome({}, "w", config, now)).toEqual({ kind: "START", deadline: new Date("2026-12-14T11:00:00Z") });
    const waiting = { __engagementWaits: { w: { since: now.toISOString(), deadline: "2026-12-14T11:00:00.000Z" } } };
    expect(waitOutcome(waiting, "w", config, new Date("2026-12-14T10:30:00Z")).kind).toBe("STILL_WAITING");
    expect(waitOutcome(waiting, "w", config, new Date("2026-12-14T11:00:00Z")).kind).toBe("TIMED_OUT");
    expect(waitOutcome({ ...waiting, __engagement: { w: { eventType: "CLICKED" } } }, "w", config, new Date("2026-12-14T10:30:00Z")).kind).toBe("ENGAGED");
    // Another step's engagement doesn't satisfy this one.
    expect(waitOutcome({ ...waiting, __engagement: { other: { eventType: "CLICKED" } } }, "w", config, new Date("2026-12-14T10:30:00Z")).kind).toBe("STILL_WAITING");
  });

  it("branches by edge label", () => {
    const edges = [{ label: "Engaged", target: "a" }, { label: "No engagement", target: "b" }];
    expect(waitBranchEdges(edges, true).map((edge) => edge.target)).toEqual(["a"]);
    expect(waitBranchEdges(edges, false).map((edge) => edge.target)).toEqual(["b"]);
    expect(waitBranchEdges([{ label: "Yes", target: "y" }, { label: "No", target: "n" }], false).map((edge) => edge.target)).toEqual(["n"]);
    expect(waitBranchEdges([{ target: "x" }], true).map((edge) => edge.target)).toEqual(["x"]);
    expect(waitBranchEdges([{ target: "x" }], false)).toEqual([]);
  });
});

describe("routed throttle and quiet hours (same rule as the legacy B10 claim)", () => {
  const now = new Date("2026-12-14T12:00:00Z");
  const quietUntil = new Date("2026-12-15T03:30:00Z");
  const inQuiet = () => quietUntil;
  const outsideQuiet = () => null;

  it("nothing configured: no deferral", () => {
    expect(routedDeliveryDeferral({ controls: null, now, timeZone: "Asia/Kolkata", sentInLastMinute: 99, quietExit: inQuiet })).toBeNull();
    expect(routedDeliveryDeferral({ controls: { throttleKey: "k" }, now, timeZone: "Asia/Kolkata", sentInLastMinute: 99, quietExit: inQuiet })).toBeNull();
  });

  it("quiet hours defer until they end; disabled quiet hours don't", () => {
    expect(routedDeliveryDeferral({ controls: { quietHours: { start: "21:00", end: "09:00" } }, now, timeZone: "Asia/Kolkata", sentInLastMinute: 0, quietExit: inQuiet }))
      .toEqual({ reason: "QUIET_HOURS", until: quietUntil });
    expect(routedDeliveryDeferral({ controls: { quietHours: { enabled: false }, throttlePerMinute: 5, throttleKey: "k" }, now, timeZone: "Asia/Kolkata", sentInLastMinute: 0, quietExit: inQuiet })).toBeNull();
  });

  it("a throttle-only step keeps the default quiet hours, as the legacy path does", () => {
    let seen: Record<string, unknown> | null = null;
    const deferral = routedDeliveryDeferral({ controls: { throttlePerMinute: 5, throttleKey: "k" }, now, timeZone: "Asia/Kolkata", sentInLastMinute: 0, quietExit: (_n, quiet) => { seen = quiet; return quietUntil; } });
    expect(deferral?.reason).toBe("QUIET_HOURS");
    expect(seen).toEqual({});
  });

  it("the throttle defers a minute once this step's sends in the last minute reach the limit", () => {
    const controls = { throttlePerMinute: 3, throttleKey: "t:LEAD:Welcome" };
    expect(routedDeliveryDeferral({ controls, now, timeZone: "UTC", sentInLastMinute: 2, quietExit: outsideQuiet })).toBeNull();
    expect(routedDeliveryDeferral({ controls, now, timeZone: "UTC", sentInLastMinute: 3, quietExit: outsideQuiet })).toEqual({ reason: "THROTTLE", until: new Date(now.getTime() + 60_000) });
  });
});

describe("delayed fallback: confirmed failures only, never after an uncertain acceptance (spec §14)", () => {
  it("provider evidence of non-delivery is a confirmed failure", () => {
    expect(fallbackDecisionForEvent({ source: "PROVIDER", eventType: "BOUNCE", bounceType: "PERMANENT" }, clean)).toEqual({ kind: "CONFIRMED_FAILURE", reason: "HARD_BOUNCE" });
    expect(fallbackDecisionForEvent({ source: "PROVIDER", eventType: "REJECT" }, clean).kind).toBe("CONFIRMED_FAILURE");
    expect(fallbackDecisionForEvent({ source: "PROVIDER", eventType: "RENDERING_FAILURE" }, clean).kind).toBe("CONFIRMED_FAILURE");
    // A hard bounce stays confirmed even after an unknown acceptance (it proves acceptance then non-delivery).
    expect(fallbackDecisionForEvent({ source: "PROVIDER", eventType: "BOUNCE", bounceType: "PERMANENT" }, { ...clean, unknownAcceptanceSeen: true }).kind).toBe("CONFIRMED_FAILURE");
  });

  it("soft bounces, delivery, complaints, opens, suppressed and cancelled are not failures", () => {
    for (const event of [
      { source: "PROVIDER" as const, eventType: "BOUNCE", bounceType: "TRANSIENT" },
      { source: "PROVIDER" as const, eventType: "DELIVERY" },
      { source: "PROVIDER" as const, eventType: "COMPLAINT" },
      { source: "PROVIDER" as const, eventType: "OPEN" },
      { source: "LIFECYCLE" as const, eventType: "SUPPRESSED" },
      { source: "LIFECYCLE" as const, eventType: "CANCELLED" },
      { source: "LIFECYCLE" as const, eventType: "UNKNOWN_ACCEPTANCE" },
    ]) expect(fallbackDecisionForEvent(event, clean)).toEqual({ kind: "NOT_A_FAILURE" });
  });

  it("FAILED / EXPIRED with nothing showing a possible acceptance is confirmed", () => {
    expect(fallbackDecisionForEvent({ source: "LIFECYCLE", eventType: "FAILED", detailCode: "PROVIDER_REJECTED" }, clean)).toEqual({ kind: "CONFIRMED_FAILURE", reason: "SEND_FAILED" });
    expect(fallbackDecisionForEvent({ source: "LIFECYCLE", eventType: "EXPIRED" }, { ...clean, status: "EXPIRED" })).toEqual({ kind: "CONFIRMED_FAILURE", reason: "EXPIRED_UNSENT" });
  });

  it("no fallback after UNKNOWN_ACCEPTANCE, whatever recorded it", () => {
    const uncertain: FallbackEvidence[] = [
      { ...clean, status: "UNKNOWN_ACCEPTANCE" },
      { ...clean, needsManualDecision: true },
      { ...clean, unknownAcceptanceSeen: true },
      { ...clean, creditHeld: true },
      { ...clean, errorCode: "MANUAL_TREATED_AS_FAILED" },
      { ...clean, status: "EXPIRED", errorCode: "UNKNOWN_ACCEPTANCE_OPEN" },
    ];
    for (const evidence of uncertain) {
      expect(acceptanceUncertain(evidence)).toBe(true);
      expect(fallbackDecisionForEvent({ source: "LIFECYCLE", eventType: "FAILED" }, evidence)).toEqual({ kind: "UNCERTAIN", reason: "UNCERTAIN_ACCEPTANCE" });
      expect(fallbackDecisionForEvent({ source: "LIFECYCLE", eventType: "EXPIRED" }, evidence).kind).toBe("UNCERTAIN");
    }
    // The detail code on the history row counts too.
    expect(fallbackDecisionForEvent({ source: "LIFECYCLE", eventType: "FAILED", detailCode: "MANUAL_TREATED_AS_FAILED" }, clean).kind).toBe("UNCERTAIN");
  });

  it("delay is clamped to 0-7 days", () => {
    expect([fallbackDelayMinutes(undefined), fallbackDelayMinutes(-5), fallbackDelayMinutes("30"), fallbackDelayMinutes(10 ** 9)]).toEqual([0, 0, 30, 7 * 24 * 60]);
  });
});

describe("idempotency keys", () => {
  const base = { tenantId: "t", automationId: "a", nodeId: "send-1", idempotencyBase: "queue:q1", entityType: "LEAD", entityId: "l1" };
  it("are stable per (segment, step, record), differ otherwise, and fit WP-J's pattern", () => {
    expect(routedSendIdempotencyKey(base)).toBe(routedSendIdempotencyKey({ ...base }));
    expect(routedSendIdempotencyKey(base)).not.toBe(routedSendIdempotencyKey({ ...base, idempotencyBase: "queue:q2" }));
    expect(routedSendIdempotencyKey(base)).not.toBe(routedSendIdempotencyKey({ ...base, entityId: "l2" }));
    expect(routedSendIdempotencyKey(base)).toMatch(/^[A-Za-z0-9._:-]{8,180}$/);
    expect(fallbackIdempotencyKey("t", "m1")).toBe(fallbackIdempotencyKey("t", "m1"));
    expect(fallbackIdempotencyKey("t", "m1")).not.toBe(fallbackIdempotencyKey("t", "m2"));
    expect(fallbackIdempotencyKey("t", "m1")).toMatch(/^[A-Za-z0-9._:-]{8,180}$/);
  });
});

describe("template steps", () => {
  const approved = { channel: "EMAIL", approvalStatus: "APPROVED", isActive: true, purpose: "MARKETING" };
  it("a template step is an email step in TEMPLATE mode with a safe id", () => {
    expect(sendStepTemplateId({ channel: "EMAIL", contentMode: "TEMPLATE", templateId: "tpl-1" })).toBe("tpl-1");
    expect(sendStepTemplateId({ templateId: "tpl-1" })).toBe("tpl-1");
    expect(sendStepTemplateId({ contentMode: "TEXT", templateId: "tpl-1" })).toBeNull();
    expect(sendStepTemplateId({ channel: "SMS", contentMode: "TEMPLATE", templateId: "tpl-1" })).toBeNull();
    expect(sendStepTemplateId({ contentMode: "TEMPLATE", templateId: "bad id; drop" })).toBeNull();
  });
  it("needs an approved, active email version whose purpose is the step's category", () => {
    expect(templateStepProblem({}, approved)).toBeNull();
    expect(templateStepProblem({ emailCategory: "MARKETING" }, approved)).toBeNull();
    expect(templateStepProblem({}, null)).toBe("TEMPLATE_NOT_FOUND");
    expect(templateStepProblem({}, { ...approved, channel: "SMS" })).toBe("TEMPLATE_NOT_EMAIL");
    expect(templateStepProblem({}, { ...approved, approvalStatus: "PENDING_APPROVAL" })).toBe("TEMPLATE_NOT_APPROVED");
    expect(templateStepProblem({}, { ...approved, isActive: false })).toBe("TEMPLATE_ARCHIVED");
    expect(templateStepProblem({}, { ...approved, purpose: null })).toBe("TEMPLATE_PURPOSE_MISSING");
    expect(templateStepProblem({ emailCategory: "TRANSACTIONAL" }, approved)).toBe("CATEGORY_MISMATCH");
    expect(templateStepProblem({ emailCategory: "AUTHENTICATION" }, approved)).toBe("CATEGORY_INVALID");
  });
});

describe("durable cursor", () => {
  const current = { cursorAt: new Date("2026-12-14T10:00:00Z"), cursorId: "" };
  const upper = new Date("2026-12-14T10:05:00Z");
  it("a partial batch moves to the read's upper bound; a full batch to its last row; never backwards", () => {
    expect(nextCursor([{ at: new Date("2026-12-14T10:01:00Z"), id: "e1" }], 10, upper, current)).toEqual({ cursorAt: upper, cursorId: "" });
    expect(nextCursor([{ at: new Date("2026-12-14T10:01:00Z"), id: "e1" }, { at: new Date("2026-12-14T10:02:00Z"), id: "e2" }], 2, upper, current)).toEqual({ cursorAt: new Date("2026-12-14T10:02:00Z"), cursorId: "e2" });
    expect(nextCursor([], 10, new Date("2026-12-14T09:00:00Z"), current)).toEqual(current);
  });
});

describe("split_test stays deterministic (WP-3I) for the routed path", () => {
  it("the same (automation, record, step) always rolls the same; another record or step rolls independently", () => {
    const key = splitTestKey({ automationId: "a1", entityType: "LEAD", entityId: "lead-7", nodeId: "split-1" });
    const rolls = Array.from({ length: 5 }, () => splitTestRoll(key));
    expect(new Set(rolls).size).toBe(1);
    expect(splitTestIndex(key, 2)).toBe(splitTestIndex(key, 2));
    const spread = new Set(Array.from({ length: 200 }, (_, i) => splitTestIndex(splitTestKey({ automationId: "a1", entityType: "LEAD", entityId: `lead-${i}`, nodeId: "split-1" }), 2)));
    expect(spread).toEqual(new Set([0, 1]));
  });
});
