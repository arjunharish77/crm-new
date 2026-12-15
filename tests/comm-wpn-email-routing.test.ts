import { describe, expect, it } from "vitest";
import {
  CANARY_MAX_PROBLEM_RATE,
  DEFAULT_EMAIL_ROUTING,
  LEGACY_ROLLBACK_MS,
  campaignEmailEngineFor,
  canaryBucket,
  canarySelects,
  decideLegacyEmailRoute,
  evaluateCanaryHealth,
  evaluateReadiness,
  intentClassification,
  legacyEmailConnectorBlocked,
  legacyEntryRouteFor,
  normalizeEmailRoutingState,
  planEmailRoutingTransition,
  type EmailRouting,
  type ReadinessFacts,
} from "@/lib/communication-routing/email-routing";
import { emailRoutingFromRow } from "@/lib/server/comm-email-routing-read";

// Communications P2 WP-N: the pure rules of the per-workspace email route (Q14).
const NOW = new Date("2026-12-14T10:00:00Z");
const route = (over: Partial<EmailRouting> = {}): EmailRouting => ({ ...DEFAULT_EMAIL_ROUTING, canaryUserIds: [], canarySources: [], ...over });
const READY = { ready: true, blockers: [], warnings: [] };
const NOT_READY = { ready: false, blockers: ["DOMAIN_UNVERIFIED" as const], warnings: [] };
const HEALTHY = evaluateCanaryHealth({ total: 20, accepted: 20, failed: 0, bounced: 0, complained: 0, needsManualDecision: 0 });
const canary = { percent: 10, userIds: [], sources: [] };

describe("transitions and their preconditions", () => {
  it("LEGACY -> SES_CANARY needs readiness and a non-empty canary", () => {
    expect(planEmailRoutingTransition(route(), { action: "START_CANARY", canary }, NOW, NOT_READY, null)).toEqual({ ok: false, code: "NOT_READY", blockers: ["DOMAIN_UNVERIFIED"] });
    expect(planEmailRoutingTransition(route(), { action: "START_CANARY", canary }, NOW, null, null)).toMatchObject({ ok: false, code: "NOT_READY" });
    expect(planEmailRoutingTransition(route(), { action: "START_CANARY", canary: { percent: 0, userIds: [], sources: [] } }, NOW, READY, null)).toEqual({ ok: false, code: "CANARY_EMPTY" });
    const plan = planEmailRoutingTransition(route(), { action: "START_CANARY", canary: { percent: 150, userIds: ["u1", "u1", " "], sources: ["MANUAL", "BOGUS" as never] } }, NOW, READY, null);
    expect(plan).toMatchObject({ ok: true, next: { state: "SES_CANARY", canaryPercent: 100, canaryUserIds: ["u1"], canarySources: ["MANUAL"], canaryStartedAt: NOW, version: 1 } });
  });

  it("START_CANARY only from LEGACY; UPDATE_CANARY only in SES_CANARY (keeps the start time)", () => {
    for (const state of ["SES_CANARY", "SES", "BLOCKED"] as const) {
      expect(planEmailRoutingTransition(route({ state }), { action: "START_CANARY", canary }, NOW, READY, null)).toEqual({ ok: false, code: "TRANSITION_NOT_ALLOWED" });
    }
    expect(planEmailRoutingTransition(route(), { action: "UPDATE_CANARY", canary }, NOW, READY, null)).toEqual({ ok: false, code: "TRANSITION_NOT_ALLOWED" });
    const started = new Date("2026-12-01T00:00:00Z");
    const plan = planEmailRoutingTransition(route({ state: "SES_CANARY", canaryStartedAt: started, version: 3 }), { action: "UPDATE_CANARY", canary: { percent: 50, userIds: [], sources: [] } }, NOW, READY, null);
    expect(plan).toMatchObject({ ok: true, changed: false, next: { state: "SES_CANARY", canaryPercent: 50, canaryStartedAt: started, version: 4 } });
  });

  it("SES_CANARY -> SES needs readiness and a healthy canary; sets the 14-day rollback window", () => {
    const current = route({ state: "SES_CANARY", canaryStartedAt: NOW, version: 1 });
    expect(planEmailRoutingTransition(current, { action: "MOVE_TO_SES" }, NOW, NOT_READY, HEALTHY)).toMatchObject({ ok: false, code: "NOT_READY" });
    expect(planEmailRoutingTransition(current, { action: "MOVE_TO_SES" }, NOW, READY, null)).toEqual({ ok: false, code: "CANARY_UNHEALTHY", health: "CANARY_NO_ACCEPTED_MESSAGES" });
    const sick = evaluateCanaryHealth({ total: 10, accepted: 9, failed: 1, bounced: 0, complained: 0, needsManualDecision: 0 });
    expect(planEmailRoutingTransition(current, { action: "MOVE_TO_SES" }, NOW, READY, sick)).toEqual({ ok: false, code: "CANARY_UNHEALTHY", health: "CANARY_PROBLEM_RATE_HIGH" });
    const plan = planEmailRoutingTransition(current, { action: "MOVE_TO_SES" }, NOW, READY, HEALTHY);
    expect(plan).toMatchObject({ ok: true, next: { state: "SES", sesSince: NOW, version: 2 } });
    if (plan.ok) expect(plan.next.legacyRollbackUntil!.getTime() - NOW.getTime()).toBe(LEGACY_ROLLBACK_MS);
    expect(LEGACY_ROLLBACK_MS).toBe(14 * 24 * 3600 * 1000);
    expect(planEmailRoutingTransition(route(), { action: "MOVE_TO_SES" }, NOW, READY, HEALTHY)).toEqual({ ok: false, code: "TRANSITION_NOT_ALLOWED" });
  });

  it("emergency rollback: any time from the canary, within 14 days from SES, never from BLOCKED; no readiness needed", () => {
    expect(planEmailRoutingTransition(route({ state: "SES_CANARY", canaryStartedAt: NOW, version: 1 }), { action: "ROLLBACK" }, NOW, null, null)).toMatchObject({ ok: true, next: { state: "LEGACY", version: 2 } });
    const until = new Date(NOW.getTime() + 1000);
    const ses = route({ state: "SES", sesSince: new Date(until.getTime() - LEGACY_ROLLBACK_MS), legacyRollbackUntil: until, version: 2 });
    expect(planEmailRoutingTransition(ses, { action: "ROLLBACK" }, NOW, null, null)).toMatchObject({ ok: true, next: { state: "LEGACY", sesSince: null, legacyRollbackUntil: null, version: 3 } });
    expect(planEmailRoutingTransition(ses, { action: "ROLLBACK" }, until, null, null)).toEqual({ ok: false, code: "ROLLBACK_WINDOW_CLOSED" });
    expect(planEmailRoutingTransition(route({ state: "BLOCKED" }), { action: "ROLLBACK" }, NOW, null, null)).toEqual({ ok: false, code: "ROLLBACK_WINDOW_CLOSED" });
    expect(planEmailRoutingTransition(route(), { action: "ROLLBACK" }, NOW, null, null)).toEqual({ ok: false, code: "TRANSITION_NOT_ALLOWED" });
  });

  it("BLOCK only from SES, only at or after the end of the window; BLOCKED is final", () => {
    const until = new Date(NOW.getTime() + 1000);
    const ses = route({ state: "SES", sesSince: new Date(until.getTime() - LEGACY_ROLLBACK_MS), legacyRollbackUntil: until, version: 2 });
    expect(planEmailRoutingTransition(ses, { action: "BLOCK" }, NOW, null, null)).toEqual({ ok: false, code: "ROLLBACK_WINDOW_OPEN" });
    expect(planEmailRoutingTransition(ses, { action: "BLOCK" }, until, null, null)).toMatchObject({ ok: true, next: { state: "BLOCKED", blockedAt: until, version: 3 } });
    for (const state of ["LEGACY", "SES_CANARY", "BLOCKED"] as const) expect(planEmailRoutingTransition(route({ state }), { action: "BLOCK" }, until, null, null)).toEqual({ ok: false, code: "TRANSITION_NOT_ALLOWED" });
  });
});

describe("readiness", () => {
  const facts = (over: Partial<ReadinessFacts> = {}): ReadinessFacts => ({
    verifiedDomainCount: 1, configurationSets: { TX: "READY", MKT: "READY" }, senders: { TRANSACTIONAL: null, BUSINESS_COMMUNICATION: null, MARKETING: null },
    credits: { account: true, price: true, availableCredits: 10, postpaidHeadroom: false }, features: { email: true, workflow: true }, ...over,
  });
  it("all four preconditions (domain, configuration sets, sender, credits/price) plus the features", () => {
    expect(evaluateReadiness(facts())).toEqual({ ready: true, blockers: [], warnings: [] });
    expect(evaluateReadiness(facts({ verifiedDomainCount: 0 })).blockers).toEqual(["DOMAIN_UNVERIFIED"]);
    expect(evaluateReadiness(facts({ configurationSets: { TX: "READY", MKT: "PENDING" } })).blockers).toEqual(["CONFIGURATION_SET_NOT_READY"]);
    expect(evaluateReadiness(facts({ configurationSets: { TX: null, MKT: "READY" } })).blockers).toEqual(["CONFIGURATION_SET_NOT_READY"]);
    expect(evaluateReadiness(facts({ senders: { TRANSACTIONAL: "SENDER_REQUIRED", BUSINESS_COMMUNICATION: null, MARKETING: null } })).blockers).toEqual(["SENDER_NOT_READY"]);
    expect(evaluateReadiness(facts({ senders: { TRANSACTIONAL: null, BUSINESS_COMMUNICATION: "SENDER_REQUIRED", MARKETING: "SENDER_REQUIRED" } }))).toEqual({ ready: true, blockers: [], warnings: ["SENDER_NOT_READY_BUSINESS_COMMUNICATION", "SENDER_NOT_READY_MARKETING"] });
    expect(evaluateReadiness(facts({ credits: { account: false, price: false, availableCredits: 0, postpaidHeadroom: false } })).blockers).toEqual(["CREDIT_ACCOUNT_MISSING"]);
    expect(evaluateReadiness(facts({ credits: { account: true, price: false, availableCredits: 10, postpaidHeadroom: false } })).blockers).toEqual(["PRICE_NOT_CONFIGURED"]);
    expect(evaluateReadiness(facts({ credits: { account: true, price: true, availableCredits: 0, postpaidHeadroom: false } })).blockers).toEqual(["NO_CREDITS_AVAILABLE"]);
    expect(evaluateReadiness(facts({ credits: { account: true, price: true, availableCredits: 0, postpaidHeadroom: true } })).ready).toBe(true);
    expect(evaluateReadiness(facts({ features: { email: false, workflow: false } })).blockers).toEqual(["FEATURE_DISABLED_EMAIL", "FEATURE_DISABLED_WORKFLOW"]);
  });
  it("canary health: at least one accepted, no open manual decisions, problem rate within the limit", () => {
    expect(evaluateCanaryHealth({ total: 0, accepted: 0, failed: 0, bounced: 0, complained: 0, needsManualDecision: 0 }).code).toBe("CANARY_NO_ACCEPTED_MESSAGES");
    expect(evaluateCanaryHealth({ total: 5, accepted: 5, failed: 0, bounced: 0, complained: 0, needsManualDecision: 1 }).code).toBe("CANARY_MANUAL_DECISIONS_OPEN");
    expect(evaluateCanaryHealth({ total: 100, accepted: 95, failed: 2, bounced: 2, complained: 1, needsManualDecision: 0 })).toMatchObject({ healthy: true, problemRate: CANARY_MAX_PROBLEM_RATE });
    expect(evaluateCanaryHealth({ total: 100, accepted: 94, failed: 3, bounced: 2, complained: 1, needsManualDecision: 0 }).code).toBe("CANARY_PROBLEM_RATE_HIGH");
  });
});

describe("canary selection and the route per state", () => {
  const ctx = { tenantId: "t1", recipient: "a@x.test", userId: "u1", source: "MANUAL" as const };
  it("LEGACY never routes; SES and BLOCKED always route", () => {
    expect(decideLegacyEmailRoute(route(), ctx)).toEqual({ route: "LEGACY", reason: "STATE_LEGACY" });
    expect(decideLegacyEmailRoute(route({ state: "SES" }), ctx)).toEqual({ route: "COMM_SERVICE", reason: "STATE_SES" });
    expect(decideLegacyEmailRoute(route({ state: "BLOCKED" }), { ...ctx, source: null })).toEqual({ route: "COMM_SERVICE", reason: "STATE_BLOCKED" });
  });
  it("allowlisted users and sources are always in; campaigns (no canary source) never", () => {
    const c = route({ state: "SES_CANARY", canaryPercent: 0, canaryUserIds: ["u1"], canarySources: ["CASE_AUTO_ACK"] });
    expect(decideLegacyEmailRoute(c, ctx).route).toBe("COMM_SERVICE");
    expect(decideLegacyEmailRoute(c, { ...ctx, userId: "u2" }).route).toBe("LEGACY");
    expect(decideLegacyEmailRoute(c, { ...ctx, userId: null, source: "CASE_AUTO_ACK" }).route).toBe("COMM_SERVICE");
    expect(decideLegacyEmailRoute(route({ state: "SES_CANARY", canaryPercent: 100 }), { ...ctx, source: null })).toEqual({ route: "LEGACY", reason: "CANARY_NOT_SELECTED" });
  });
  it("the fraction is a stable per-recipient bucket and roughly matches the percentage", () => {
    expect(canaryBucket("t1", "A@x.test ")).toBe(canaryBucket("t1", "a@x.test"));
    expect(canarySelects({ canaryPercent: 100, canaryUserIds: [], canarySources: [] }, ctx)).toBe(true);
    expect(canarySelects({ canaryPercent: 0, canaryUserIds: [], canarySources: [] }, ctx)).toBe(false);
    let selected = 0;
    for (let i = 0; i < 4000; i += 1) if (canarySelects({ canaryPercent: 25, canaryUserIds: [], canarySources: [] }, { ...ctx, userId: null, recipient: `r${i}@x.test` })) selected += 1;
    expect(selected / 4000).toBeGreaterThan(0.21);
    expect(selected / 4000).toBeLessThan(0.29);
  });
});

describe("legacy entry points -> intent", () => {
  const r = route({ marketingPurposeKey: "admissions_offers" });
  it.each([
    ["MANUAL", "INDIVIDUAL", "USER", "BUSINESS_COMMUNICATION", "business_updates"],
    ["AI_ASSISTANT", "INDIVIDUAL", "USER", "BUSINESS_COMMUNICATION", "business_updates"],
    ["CASE_MACRO", "INDIVIDUAL", "USER", "TRANSACTIONAL", "transactional"],
    ["AUTOMATION", "WORKFLOW", "SYSTEM", "MARKETING", "admissions_offers"],
    ["CASE_AUTO_ACK", "WORKFLOW", "SYSTEM", "TRANSACTIONAL", "transactional"],
    ["CASE_AUTOMATION_RESPONSE", "WORKFLOW", "SYSTEM", "TRANSACTIONAL", "transactional"],
    ["CASE_SURVEY", "WORKFLOW", "SYSTEM", "TRANSACTIONAL", "transactional"],
    ["REPORT_SCHEDULE", "WORKFLOW", "SYSTEM", "TRANSACTIONAL", "transactional"],
    ["REPORT_EMAIL_DELIVERY", "WORKFLOW", "SYSTEM", "TRANSACTIONAL", "transactional"],
    ["MARKETING_CAMPAIGN", "CAMPAIGN", "SYSTEM", "MARKETING", "admissions_offers"],
    [null, "WORKFLOW", "SYSTEM", "BUSINESS_COMMUNICATION", "business_updates"],
    ["SOMETHING_NEW", "WORKFLOW", "SYSTEM", "BUSINESS_COMMUNICATION", "business_updates"],
  ])("%s -> %s as %s, %s / %s", (source, entryPoint, actor, category, purposeKey) => {
    const entry = legacyEntryRouteFor(source);
    expect({ entryPoint: entry.entryPoint, actor: entry.actor }).toEqual({ entryPoint, actor });
    expect(intentClassification(entry, r)).toEqual({ category, purposeKey });
  });
  it("a producer's declared category/purpose is used; an invalid one is ignored", () => {
    const entry = legacyEntryRouteFor("AUTOMATION");
    expect(intentClassification(entry, r, { category: "TRANSACTIONAL" })).toEqual({ category: "TRANSACTIONAL", purposeKey: "transactional" });
    expect(intentClassification(entry, r, { category: "MARKETING", purposeKey: "events" })).toEqual({ category: "MARKETING", purposeKey: "events" });
    expect(intentClassification(entry, r, { category: "AUTHENTICATION", purposeKey: "Bad Key" })).toEqual({ category: "MARKETING", purposeKey: "admissions_offers" });
  });
});

describe("state helpers", () => {
  it("campaign engine follows the route (P3 hook); only BLOCKED retires the legacy email connector", () => {
    expect(["LEGACY", "SES_CANARY", "SES", "BLOCKED"].map(s => campaignEmailEngineFor(s as never))).toEqual(["LEGACY", "LEGACY", "COMM_V1", "COMM_V1"]);
    expect(["LEGACY", "SES_CANARY", "SES", "BLOCKED"].map(s => legacyEmailConnectorBlocked(s as never))).toEqual([false, false, false, true]);
  });
  it("missing row = LEGACY; an unknown stored state fails closed (throws)", () => {
    expect(emailRoutingFromRow(undefined).state).toBe("LEGACY");
    expect(normalizeEmailRoutingState(null)).toBe("LEGACY");
    expect(() => normalizeEmailRoutingState("SES_MAYBE")).toThrow("EMAIL_ROUTING_STATE_INVALID");
    expect(emailRoutingFromRow({ state: "SES", canarySources: ["MANUAL", "X"], legacyRollbackUntil: "2026-12-28T00:00:00Z", version: 4 })).toMatchObject({ state: "SES", canarySources: ["MANUAL"], version: 4 });
  });
});
