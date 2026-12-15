import { describe, expect, it } from "vitest";
import {
  DEFAULT_REPUTATION_SETTINGS,
  accountShareCap,
  advanceWarmup,
  autoTransition,
  decideSendingAllowance,
  effectiveDailyCap,
  evaluateScope,
  evaluateWindow,
  manualTransition,
  normalizeSendingState,
  notificationPlan,
  rateLevel,
  reasonCode,
  reputationModeFromSetting,
  stateRefusal,
  validateReputationSettings,
  warmupAfterTransition,
  warmupCap,
  type AllowanceSnapshot,
  type DayFacts,
  type ReputationWindowRule,
  type SendingState,
} from "@/lib/communication-reputation/rules";
import {
  COMMUNICATION_ENTRY_POINTS,
  decideTenantCommunicationGate,
  type CommunicationGateSnapshot,
  type CommunicationEntryPoint,
} from "@/lib/communication-gates/registry";
import { evaluateCommunicationAction } from "@/lib/server/comm-gates";
import { platformNotificationText, tenantNotificationText, worstStatePerDay, addDays } from "@/lib/server/comm-reputation";

// Communications P3 WP-3K: the pure reputation rules (P3_PLAN §6.11; spec §11 defaults; P3-Q12 and
// P3-Q13) and the no-bypass gate integration (every WP-A entry point refuses a paused workspace at
// intent and at claim).

const T = DEFAULT_REPUTATION_SETTINGS.thresholds;
const W7 = DEFAULT_REPUTATION_SETTINGS.windows.find(w => w.key === "7D") as ReputationWindowRule;
const W24 = DEFAULT_REPUTATION_SETTINGS.windows.find(w => w.key === "24H") as ReputationWindowRule;
const counts = (accepted: number, hardBounces = 0, complaints = 0, rejects = 0) => ({ accepted, hardBounces, complaints, rejects });

describe("spec §11 thresholds (exact values)", () => {
  it("are bounce 2 / 3 / 5 % and complaint 0.03 / 0.05 / 0.1 %, 7 days >= 200 and 24 hours >= 100", () => {
    expect(T.bounce).toEqual({ warnPpm: 20_000, restrictPpm: 30_000, pausePpm: 50_000 });
    expect(T.complaint).toEqual({ warnPpm: 300, restrictPpm: 500, pausePpm: 1_000 });
    expect(W7).toMatchObject({ hours: 168, minAccepted: 200 });
    expect(W24).toMatchObject({ hours: 24, minAccepted: 100 });
    expect(validateReputationSettings(DEFAULT_REPUTATION_SETTINGS)).toBeNull();
  });

  it("bounce: at or above a threshold triggers it, just below does not", () => {
    expect(rateLevel(199, 10_000, T.bounce)).toBe("NORMAL"); // 1.99 %
    expect(rateLevel(200, 10_000, T.bounce)).toBe("WARNED"); // 2 %
    expect(rateLevel(299, 10_000, T.bounce)).toBe("WARNED");
    expect(rateLevel(300, 10_000, T.bounce)).toBe("RESTRICTED"); // 3 %
    expect(rateLevel(499, 10_000, T.bounce)).toBe("RESTRICTED");
    expect(rateLevel(500, 10_000, T.bounce)).toBe("PAUSED"); // 5 %
  });

  it("complaint: 0.03 / 0.05 / 0.1 % in exact integer maths", () => {
    expect(rateLevel(2, 10_000, T.complaint)).toBe("NORMAL"); // 0.02 %
    expect(rateLevel(3, 10_000, T.complaint)).toBe("WARNED"); // 0.03 %
    expect(rateLevel(5, 10_000, T.complaint)).toBe("RESTRICTED"); // 0.05 %
    expect(rateLevel(10, 10_000, T.complaint)).toBe("PAUSED"); // 0.1 %
    expect(rateLevel(0, 0, T.complaint)).toBe("NORMAL");
  });

  it("rejects settings whose thresholds don't rise or are out of range", () => {
    expect(validateReputationSettings({ ...DEFAULT_REPUTATION_SETTINGS, thresholds: { ...T, bounce: { warnPpm: 40_000, restrictPpm: 30_000, pausePpm: 50_000 } } })).toBe("THRESHOLDS_INVALID");
    expect(validateReputationSettings({ ...DEFAULT_REPUTATION_SETTINGS, accountDailyQuota: 0 })).toBe("ACCOUNT_QUOTA_INVALID");
    expect(validateReputationSettings({ ...DEFAULT_REPUTATION_SETTINGS, warmup: { ...DEFAULT_REPUTATION_SETTINGS.warmup, accountSharePpm: 2_000_000 } })).toBe("WARMUP_INVALID");
  });
});

describe("minimum volume", () => {
  it("a window under its minimum never triggers, whatever the rate", () => {
    const tiny = evaluateWindow(W7, counts(199, 199, 199), T);
    expect(tiny).toMatchObject({ sufficient: false, level: "NORMAL", reasons: [] });
    expect(evaluateWindow(W24, counts(99, 50), T)).toMatchObject({ sufficient: false, level: "NORMAL" });
    expect(evaluateWindow(W24, counts(100, 5), T)).toMatchObject({ sufficient: true, level: "PAUSED" });
  });

  it("the scope takes the worst sufficient window, with reason codes", () => {
    const result = evaluateScope([{ rule: W7, counts: counts(1_000, 25, 0) }, { rule: W24, counts: counts(100, 1, 1) }], T);
    expect(result.level).toBe("PAUSED"); // 24h complaint 1 %
    expect(result.reasons.map(reasonCode).sort()).toEqual(["BOUNCE_WARNED_7D", "COMPLAINT_PAUSED_24H"]);
    const burstOnlyTooSmall = evaluateScope([{ rule: W7, counts: counts(1_000, 0) }, { rule: W24, counts: counts(50, 50) }], T);
    expect(burstOnlyTooSmall.level).toBe("NORMAL");
  });
});

describe("state transitions", () => {
  const S = (state: SendingState, observedState: SendingState = state) => ({ state, observedState });

  it("enforce: escalates (may jump), clears WARNED automatically, never lowers RESTRICTED or PAUSED", () => {
    expect(autoTransition(S("NORMAL"), "WARNED", "ENFORCE")).toMatchObject({ next: S("WARNED"), transition: { kind: "AUTO_ESCALATED", from: "NORMAL", to: "WARNED", enforced: true } });
    expect(autoTransition(S("WARNED"), "RESTRICTED", "ENFORCE").next).toEqual(S("RESTRICTED"));
    expect(autoTransition(S("NORMAL"), "PAUSED", "ENFORCE").next).toEqual(S("PAUSED"));
    expect(autoTransition(S("WARNED"), "NORMAL", "ENFORCE")).toMatchObject({ next: S("NORMAL"), transition: { kind: "AUTO_CLEARED" } });
    expect(autoTransition(S("RESTRICTED"), "NORMAL", "ENFORCE")).toEqual({ next: S("RESTRICTED"), transition: null });
    expect(autoTransition(S("PAUSED"), "WARNED", "ENFORCE")).toEqual({ next: S("PAUSED"), transition: null });
    expect(autoTransition(S("PAUSED"), "PAUSED", "ENFORCE").transition).toBeNull();
  });

  it("observe: the enforced state never changes; the would-be state is recorded once", () => {
    const first = autoTransition(S("NORMAL"), "PAUSED", "OBSERVE");
    expect(first).toMatchObject({ next: { state: "NORMAL", observedState: "PAUSED" }, transition: { kind: "OBSERVED_WOULD_ESCALATE", enforced: false, to: "PAUSED" } });
    expect(autoTransition(first.next, "PAUSED", "OBSERVE").transition).toBeNull();
    expect(autoTransition(first.next, "NORMAL", "OBSERVE")).toEqual({ next: { state: "NORMAL", observedState: "PAUSED" }, transition: null });
    const warned = autoTransition(S("NORMAL"), "WARNED", "OBSERVE").next;
    expect(autoTransition(warned, "NORMAL", "OBSERVE")).toMatchObject({ next: S("NORMAL"), transition: { kind: "OBSERVED_WOULD_CLEAR", enforced: false } });
    for (const level of ["NORMAL", "WARNED", "RESTRICTED", "PAUSED"] as const) {
      expect(autoTransition(S("NORMAL"), level, "OBSERVE").next.state).toBe("NORMAL");
    }
  });

  it("observe after a Super Admin pause keeps the pause (observe never relaxes enforced state)", () => {
    expect(autoTransition(S("PAUSED", "PAUSED"), "NORMAL", "OBSERVE")).toEqual({ next: S("PAUSED"), transition: null });
  });

  it("only a Super Admin restores (and acts by hand), with a platform admin id", () => {
    for (const actor of [{ kind: "SYSTEM" as const }, { kind: "USER" as const, userId: "tenant-admin" }, { kind: "API_KEY" as const, userId: "k" }, { kind: "PLATFORM_ADMIN" as const, userId: "" }]) {
      expect(manualTransition(S("PAUSED"), "RESTORE", actor)).toEqual({ ok: false, code: "FORBIDDEN" });
      expect(manualTransition(S("NORMAL"), "PAUSE", actor)).toEqual({ ok: false, code: "FORBIDDEN" });
    }
    const admin = { kind: "PLATFORM_ADMIN" as const, userId: "pa-1" };
    expect(manualTransition(S("PAUSED"), "RESTORE", admin)).toMatchObject({ ok: true, next: S("NORMAL"), transition: { kind: "RESTORED", from: "PAUSED", to: "NORMAL" } });
    expect(manualTransition(S("NORMAL", "PAUSED"), "RESTORE", admin)).toMatchObject({ ok: true, next: S("NORMAL") }); // clears observe-only
    expect(manualTransition(S("NORMAL"), "RESTORE", admin)).toEqual({ ok: false, code: "STATE_UNCHANGED" });
    expect(manualTransition(S("WARNED"), "RESTRICT", admin)).toMatchObject({ ok: true, next: S("RESTRICTED"), transition: { kind: "MANUAL_RESTRICTED" } });
    expect(manualTransition(S("PAUSED"), "RESTRICT", admin)).toEqual({ ok: false, code: "INVALID_TRANSITION" });
    expect(manualTransition(S("PAUSED"), "PAUSE", admin)).toEqual({ ok: false, code: "STATE_UNCHANGED" });
  });

  it("the automatic path has no way to restore: every level from PAUSED stays PAUSED", () => {
    for (const mode of ["OBSERVE", "ENFORCE"] as const) {
      for (const level of ["NORMAL", "WARNED", "RESTRICTED"] as const) expect(autoTransition(S("PAUSED"), level, mode).next.state).toBe("PAUSED");
    }
  });

  it("unknown stored values fail closed; the mode setting enforces only on the exact word", () => {
    expect(normalizeSendingState(null)).toBe("NORMAL");
    expect(normalizeSendingState("SOMETHING")).toBe("PAUSED");
    expect(reputationModeFromSetting(undefined)).toBe("OBSERVE");
    expect(reputationModeFromSetting("true")).toBe("OBSERVE");
    expect(reputationModeFromSetting(" Enforce ")).toBe("ENFORCE");
  });
});

describe("what an enforced state holds", () => {
  it("RESTRICTED holds marketing (and unknown categories); transactional and business continue; PAUSED holds all", () => {
    expect(stateRefusal("RESTRICTED", "MARKETING")).toBe("RESTRICTED");
    expect(stateRefusal("RESTRICTED", undefined)).toBe("RESTRICTED");
    expect(stateRefusal("RESTRICTED", "TRANSACTIONAL")).toBeNull();
    expect(stateRefusal("RESTRICTED", "BUSINESS_COMMUNICATION")).toBeNull();
    for (const category of ["MARKETING", "TRANSACTIONAL", "BUSINESS_COMMUNICATION", null]) expect(stateRefusal("PAUSED", category)).toBe("PAUSED");
    expect(stateRefusal("WARNED", "MARKETING")).toBeNull();
  });
});

describe("warm-up and daily caps (Q13)", () => {
  const settings = DEFAULT_REPUTATION_SETTINGS;
  const day = (d: string, acceptedMarketing: number, worstState: SendingState = "NORMAL"): DayFacts => ({ day: d, acceptedMarketing, worstState });

  it("starts at 500 and doubles every 2 healthy days", () => {
    expect(warmupCap(0, 500)).toBe(500);
    let progress = { stage: 0, streak: 0, lastDay: null as string | null };
    progress = advanceWarmup(progress, [day("2026-12-01", 400)], settings);
    expect(progress).toMatchObject({ stage: 0, streak: 1 });
    progress = advanceWarmup(progress, [day("2026-12-02", 500)], settings);
    expect(progress).toMatchObject({ stage: 1, streak: 0, doubled: 1 });
    expect(warmupCap(progress.stage, 500)).toBe(1_000);
    progress = advanceWarmup(progress, [day("2026-12-03", 10), day("2026-12-04", 10), day("2026-12-05", 10), day("2026-12-06", 10)], settings);
    expect(progress.stage).toBe(3);
    expect(warmupCap(3, 500)).toBe(4_000);
  });

  it("an unhealthy day resets the streak; a day without sending neither counts nor resets; replays change nothing", () => {
    let progress = advanceWarmup({ stage: 0, streak: 0, lastDay: null }, [day("2026-12-01", 10), day("2026-12-02", 10, "WARNED")], settings);
    expect(progress).toMatchObject({ stage: 0, streak: 0 });
    progress = advanceWarmup(progress, [day("2026-12-03", 10), day("2026-12-04", 0), day("2026-12-05", 10)], settings);
    expect(progress).toMatchObject({ stage: 1, streak: 0, lastDay: "2026-12-05" });
    const again = advanceWarmup(progress, [day("2026-12-03", 10), day("2026-12-05", 10)], settings);
    expect(again).toMatchObject({ stage: 1, streak: 0, doubled: 0 });
  });

  it("is never above 30 % of the account's 24-hour quota (and stops doubling there)", () => {
    expect(accountShareCap(50_000, 300_000)).toBe(15_000);
    expect(effectiveDailyCap({ stage: 4, capOverride: null }, settings)).toEqual({ cap: 8_000, warmupCap: 8_000, shareCap: 15_000, source: "WARMUP" });
    expect(effectiveDailyCap({ stage: 5, capOverride: null }, settings)).toEqual({ cap: 15_000, warmupCap: 16_000, shareCap: 15_000, source: "ACCOUNT_SHARE" });
    expect(effectiveDailyCap({ stage: 0, capOverride: 40_000 }, settings).cap).toBe(15_000); // a Super Admin override can't pass the share either
    expect(effectiveDailyCap({ stage: 0, capOverride: 2_000 }, settings)).toMatchObject({ cap: 2_000, source: "OVERRIDE" });
    const days = Array.from({ length: 40 }, (_, i) => day(addDays("2026-11-01", i), 10));
    expect(advanceWarmup({ stage: 0, streak: 0, lastDay: null }, days, settings).stage).toBe(5); // 16,000 >= 15,000: no more doublings
    expect(effectiveDailyCap({ stage: 5, capOverride: null }, { ...settings, accountDailyQuota: 200_000 }).cap).toBe(16_000);
  });

  it("an enforced escalation to RESTRICTED or PAUSED halves the cap and restarts the streak", () => {
    expect(warmupAfterTransition({ stage: 3, streak: 1 }, { kind: "AUTO_ESCALATED", from: "WARNED", to: "RESTRICTED", enforced: true })).toEqual({ stage: 2, streak: 0 });
    expect(warmupAfterTransition({ stage: 0, streak: 1 }, { kind: "MANUAL_PAUSED", from: "NORMAL", to: "PAUSED", enforced: true })).toEqual({ stage: 0, streak: 0 });
    expect(warmupAfterTransition({ stage: 3, streak: 1 }, { kind: "OBSERVED_WOULD_ESCALATE", from: "NORMAL", to: "PAUSED", enforced: false })).toEqual({ stage: 3, streak: 1 });
    expect(warmupAfterTransition({ stage: 3, streak: 1 }, { kind: "AUTO_ESCALATED", from: "NORMAL", to: "WARNED", enforced: true })).toEqual({ stage: 3, streak: 1 });
  });

  it("per-day health comes from the history, real and observed", () => {
    const worst = worstStatePerDay(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"], [
      { kind: "OBSERVED_WOULD_ESCALATE", toState: "WARNED", enforced: false, day: "2026-12-02" },
      { kind: "OBSERVED_WOULD_CLEAR", toState: "NORMAL", enforced: false, day: "2026-12-03" },
    ]);
    expect([...worst.values()]).toEqual(["NORMAL", "WARNED", "WARNED", "NORMAL"]);
    const paused = worstStatePerDay(["2026-12-01", "2026-12-02", "2026-12-03"], [
      { kind: "MANUAL_PAUSED", toState: "PAUSED", enforced: true, day: "2026-11-30" },
      { kind: "RESTORED", toState: "NORMAL", enforced: true, day: "2026-12-02" },
    ]);
    expect([...paused.values()]).toEqual(["PAUSED", "PAUSED", "NORMAL"]);
  });
});

describe("checkSendingAllowance decision (stable refusal codes)", () => {
  const snap = (over: Partial<AllowanceSnapshot> = {}): AllowanceSnapshot => ({
    tenant: { state: "NORMAL", dailyCap: 500, usedLast24h: 0 }, domain: null, strictestDomainState: "NORMAL", ...over,
  });
  it("allows within the cap and returns what remains", () => {
    expect(decideSendingAllowance(snap(), { category: "MARKETING", count: 200, domainNamed: false })).toEqual({ ok: true, state: "NORMAL", remaining: 300, dailyCap: 500 });
    expect(decideSendingAllowance(snap({ tenant: { state: "NORMAL", dailyCap: 500, usedLast24h: 500 } }), { category: "TRANSACTIONAL", count: 1, domainNamed: false })).toEqual({ ok: true, state: "NORMAL", remaining: null, dailyCap: null });
  });
  it("refuses with stable codes", () => {
    expect(decideSendingAllowance(snap({ tenant: { state: "NORMAL", dailyCap: 500, usedLast24h: 450 } }), { category: "MARKETING", count: 51, domainNamed: false }))
      .toMatchObject({ ok: false, code: "DAILY_CAP_EXCEEDED", remaining: 50, dailyCap: 500, until: "ROLLING_24H" });
    expect(decideSendingAllowance(snap({ tenant: { state: "PAUSED", dailyCap: 500, usedLast24h: 0 } }), { category: "TRANSACTIONAL", count: 1, domainNamed: false }))
      .toMatchObject({ ok: false, code: "REPUTATION_PAUSED", until: "RESTORE_BY_SUPER_ADMIN" });
    expect(decideSendingAllowance(snap({ tenant: { state: "RESTRICTED", dailyCap: 500, usedLast24h: 0 } }), { category: "MARKETING", count: 1, domainNamed: false }))
      .toMatchObject({ ok: false, code: "REPUTATION_RESTRICTED" });
    expect(decideSendingAllowance(snap({ tenant: { state: "RESTRICTED", dailyCap: 500, usedLast24h: 0 } }), { category: "TRANSACTIONAL", count: 1, domainNamed: false })).toMatchObject({ ok: true });
    expect(decideSendingAllowance(snap({ domain: { state: "PAUSED", dailyCap: 500, usedLast24h: 0 } }), { category: "TRANSACTIONAL", count: 1, domainNamed: true }))
      .toMatchObject({ ok: false, code: "DOMAIN_REPUTATION_PAUSED" });
    expect(decideSendingAllowance(snap({ strictestDomainState: "RESTRICTED" }), { category: "MARKETING", count: 1, domainNamed: false }))
      .toMatchObject({ ok: false, code: "DOMAIN_REPUTATION_RESTRICTED" });
    expect(decideSendingAllowance(snap({ domain: { state: "NORMAL", dailyCap: 1_000, usedLast24h: 990 } }), { category: "MARKETING", count: 20, domainNamed: true }))
      .toMatchObject({ ok: false, code: "DOMAIN_DAILY_CAP_EXCEEDED", remaining: 10 });
    for (const bad of [{ category: "AUTHENTICATION", count: 1 }, { category: "MARKETING", count: 0 }, { category: "MARKETING", count: 1.5 }, { category: "MARKETING", count: 2_000_000 }]) {
      expect(decideSendingAllowance(snap(), { ...bad, domainNamed: false })).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
    }
  });
});

describe("notifications", () => {
  it("Super Admins hear everything; tenant admins hear enforced changes and only the warning level in observe mode", () => {
    expect(notificationPlan({ kind: "AUTO_ESCALATED", from: "NORMAL", to: "PAUSED", enforced: true })).toEqual({ tenantAdmins: true, superAdmins: true, severity: "CRITICAL" });
    expect(notificationPlan({ kind: "OBSERVED_WOULD_ESCALATE", from: "NORMAL", to: "PAUSED", enforced: false })).toMatchObject({ tenantAdmins: true, superAdmins: true });
    expect(notificationPlan({ kind: "OBSERVED_WOULD_ESCALATE", from: "WARNED", to: "PAUSED", enforced: false })).toMatchObject({ tenantAdmins: false, superAdmins: true });
    expect(notificationPlan({ kind: "OBSERVED_WOULD_CLEAR", from: "WARNED", to: "NORMAL", enforced: false })).toMatchObject({ tenantAdmins: false });
    // Observe-only never tells a tenant it was paused.
    const text = tenantNotificationText("TENANT", { kind: "OBSERVED_WOULD_ESCALATE", from: "NORMAL", to: "PAUSED", enforced: false });
    expect(text.title).toBe("Email bounce or complaint rate is high");
    expect(text.message).not.toMatch(/paused because/);
    expect(tenantNotificationText("TENANT", { kind: "AUTO_ESCALATED", from: "WARNED", to: "RESTRICTED", enforced: true })).toMatchObject({ title: "Marketing email is paused", category: "SECURITY" });
    expect(platformNotificationText("DOMAIN", { kind: "OBSERVED_WOULD_ESCALATE", from: "NORMAL", to: "PAUSED", enforced: false }).title).toMatch(/observe-only/);
  });
});

describe("no bypass: the WP-A gate refuses a paused workspace through every entry point", () => {
  const ON = { status: "ENABLED", trialEndsAt: null };
  const allOn: CommunicationGateSnapshot["entitlements"] = Object.fromEntries(
    ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_WORKFLOW", "COMMUNICATIONS_EMAIL_API", "COMMUNICATIONS_EMAIL_CAMPAIGNS"].map(k => [k, ON]));
  const snapshot = (tenantState: SendingState, domainStates: Record<string, SendingState> = {}): CommunicationGateSnapshot => ({
    emergencyStop: false, tenantStatus: "ACTIVE", entitlements: allOn, domainsEnabled: true, reputation: { tenantState, domainStates },
  });
  const entryPoints = Object.keys(COMMUNICATION_ENTRY_POINTS) as CommunicationEntryPoint[];
  const decide = (snap: CommunicationGateSnapshot, entry: CommunicationEntryPoint, message: { category?: string; domainId?: string } = {}) =>
    decideTenantCommunicationGate(snap, { features: COMMUNICATION_ENTRY_POINTS[entry], ...message });

  it("claim-time gate: PAUSED holds every entry point and every category; RESTRICTED holds marketing and unknown", () => {
    for (const entry of entryPoints) {
      for (const category of [undefined, "MARKETING", "TRANSACTIONAL", "BUSINESS_COMMUNICATION"]) {
        expect(decide(snapshot("PAUSED"), entry, { category })).toEqual({ ok: false, code: "REPUTATION_PAUSED", contractCode: "FEATURE_DISABLED", action: "HOLD" });
      }
      expect(decide(snapshot("RESTRICTED"), entry, { category: "MARKETING" })).toMatchObject({ ok: false, code: "REPUTATION_RESTRICTED", action: "HOLD" });
      expect(decide(snapshot("RESTRICTED"), entry)).toMatchObject({ ok: false, code: "REPUTATION_RESTRICTED" });
      expect(decide(snapshot("RESTRICTED"), entry, { category: "TRANSACTIONAL" })).toEqual({ ok: true });
      expect(decide(snapshot("WARNED"), entry, { category: "MARKETING" })).toEqual({ ok: true });
    }
  });

  it("a paused sending domain holds its own mail; with the domain unknown the strictest domain applies (fail closed)", () => {
    const snap = snapshot("NORMAL", { "dom-bad": "PAUSED" });
    expect(decide(snap, "BULK", { category: "TRANSACTIONAL", domainId: "dom-bad" })).toMatchObject({ ok: false, code: "DOMAIN_REPUTATION_PAUSED" });
    expect(decide(snap, "BULK", { category: "TRANSACTIONAL", domainId: "dom-good" })).toEqual({ ok: true });
    expect(decide(snap, "BULK", { category: "TRANSACTIONAL" })).toMatchObject({ ok: false, code: "DOMAIN_REPUTATION_PAUSED" });
  });

  it("feature-off rows stay CANCELLED (reputation never turns a cancel into a hold); the emergency stop still comes first", () => {
    const off = { ...snapshot("PAUSED"), entitlements: {} };
    expect(decideTenantCommunicationGate(off, { features: COMMUNICATION_ENTRY_POINTS.INDIVIDUAL })).toMatchObject({ code: "FEATURE_DISABLED", action: "CANCELLED" });
    expect(decideTenantCommunicationGate({ ...snapshot("PAUSED"), emergencyStop: true }, { features: COMMUNICATION_ENTRY_POINTS.INDIVIDUAL })).toMatchObject({ code: "COMMUNICATIONS_PAUSED" });
    // No reputation in the snapshot (older callers): unchanged behaviour.
    expect(decideTenantCommunicationGate({ ...snapshot("NORMAL"), reputation: undefined }, { features: COMMUNICATION_ENTRY_POINTS.INDIVIDUAL })).toEqual({ ok: true });
  });

  it("intent-time action check: every sending action is refused while paused; setup actions stay allowed", () => {
    const admin = { kind: "USER" as const, isTenantAdmin: true };
    const apiKey = { kind: "API_KEY" as const, apiAccessEnabled: true };
    for (const action of ["communication.send", "communication.bulk_send", "communication.workflow_send"] as const) {
      expect(evaluateCommunicationAction(action, snapshot("PAUSED"), admin)).toEqual({ allowed: false, code: "REPUTATION_PAUSED" });
      expect(evaluateCommunicationAction(action, snapshot("RESTRICTED"), admin, { category: "MARKETING" })).toEqual({ allowed: false, code: "REPUTATION_RESTRICTED" });
      expect(evaluateCommunicationAction(action, snapshot("RESTRICTED"), admin, { category: "TRANSACTIONAL" })).toEqual({ allowed: true });
    }
    expect(evaluateCommunicationAction("communication.api_send", snapshot("PAUSED"), apiKey)).toEqual({ allowed: false, code: "REPUTATION_PAUSED" });
    expect(evaluateCommunicationAction("communication.sender.manage", snapshot("PAUSED"), admin)).toEqual({ allowed: true });
    expect(evaluateCommunicationAction("communication.template.publish", snapshot("PAUSED"), admin)).toEqual({ allowed: true });
  });
});
