import { describe, expect, it } from "vitest";
import {
  ACCOUNT_AUTH_RESERVE_FRACTION,
  ACCOUNT_TRANSACTIONAL_HEADROOM_FRACTION,
  DISPATCH_CHUNK_MAX,
  FAILING_STREAK_LIMIT,
  STALL_AFTER_MS,
  TENANT_QUEUED_CAP_DEFAULT,
  accountCampaignHeadroom,
  boundedChunkSize,
  boundedTenantQueuedCap,
  campaignActionForRunOutcome,
  chunkKeyBase,
  classifyIntentRefusal,
  decideRunOutcome,
  fairOrder,
  isStalled,
  recipientKey,
  sizeChunk,
  zeroChunkAction,
  type RunTally,
} from "@/lib/communication-campaigns/execution";
import { SEND_INTENT_BULK_MAX, SEND_INTENT_STATUS } from "@/lib/server/comm-send-intent";

// Communications P3 WP-3F: the pure decisions of campaign execution (chunk sizing and caps, backpressure,
// account headroom, refusal classes, per-recipient idempotency keys, run outcomes, fairness, stalls).
// The database paths are proved natively by scripts/comm-campaign-execution-e2e.ts.

const sizing = { chunkMax: 100, budgetRemaining: null, recipientCapRemaining: null, tenantQueued: 0, tenantQueuedCap: 2000, warmupRemaining: null, accountHeadroom: 1_000_000 };

describe("chunk size, caps and backpressure", () => {
  it("a chunk is one send-intent call: at most WP-J's bulk maximum", () => {
    expect(DISPATCH_CHUNK_MAX).toBe(SEND_INTENT_BULK_MAX);
    expect(boundedChunkSize(500)).toBe(100);
    expect(boundedChunkSize(0)).toBe(100);
    expect(boundedChunkSize("x")).toBe(100);
    expect(boundedChunkSize(25)).toBe(25);
    expect(sizeChunk(sizing)).toEqual({ size: 100, limitedBy: "CHUNK_MAX" });
  });

  it("the smallest limit wins and is named", () => {
    expect(sizeChunk({ ...sizing, budgetRemaining: 20 })).toEqual({ size: 20, limitedBy: "BUDGET_EXHAUSTED" });
    expect(sizeChunk({ ...sizing, recipientCapRemaining: 7 })).toEqual({ size: 7, limitedBy: "RECIPIENT_CAP_REACHED" });
    expect(sizeChunk({ ...sizing, tenantQueued: 1990 })).toEqual({ size: 10, limitedBy: "TENANT_BACKPRESSURE" });
    expect(sizeChunk({ ...sizing, warmupRemaining: 30 })).toEqual({ size: 30, limitedBy: "DAILY_CAP_EXCEEDED" });
    expect(sizeChunk({ ...sizing, accountHeadroom: 3 })).toEqual({ size: 3, limitedBy: "ACCOUNT_HEADROOM" });
    expect(sizeChunk({ ...sizing, budgetRemaining: -5 })).toEqual({ size: 0, limitedBy: "BUDGET_EXHAUSTED" });
    expect(sizeChunk({ ...sizing, tenantQueued: 2500 })).toEqual({ size: 0, limitedBy: "TENANT_BACKPRESSURE" });
  });

  it("a zero chunk stops for budget, holds for the approved recipient cap, and waits for everything else", () => {
    expect(zeroChunkAction("BUDGET_EXHAUSTED")).toBe("STOP");
    expect(zeroChunkAction("RECIPIENT_CAP_REACHED")).toBe("HOLD");
    for (const limit of ["TENANT_BACKPRESSURE", "DAILY_CAP_EXCEEDED", "ACCOUNT_HEADROOM", "CHUNK_MAX"] as const) expect(zeroChunkAction(limit)).toBe("WAIT");
  });

  it("the per-tenant queued-intent bound is a setting between 500 and 5,000 (P3_PLAN §6.5)", () => {
    expect(boundedTenantQueuedCap(undefined)).toBe(TENANT_QUEUED_CAP_DEFAULT);
    expect(boundedTenantQueuedCap(10)).toBe(500);
    expect(boundedTenantQueuedCap(99_999)).toBe(5000);
    expect(boundedTenantQueuedCap(1500)).toBe(1500);
  });

  it("account headroom: the shared quota minus the auth reserve, transactional headroom, accepted and queued", () => {
    expect(ACCOUNT_AUTH_RESERVE_FRACTION + ACCOUNT_TRANSACTIONAL_HEADROOM_FRACTION).toBeCloseTo(0.25);
    expect(accountCampaignHeadroom({ dailyQuota: 50_000, accepted24h: 0, queued: 0 })).toBe(37_500);
    expect(accountCampaignHeadroom({ dailyQuota: 50_000, accepted24h: 30_000, queued: 7_000 })).toBe(500);
    expect(accountCampaignHeadroom({ dailyQuota: 50_000, accepted24h: 40_000, queued: 0 })).toBe(0);
    expect(accountCampaignHeadroom({ dailyQuota: 0, accepted24h: 0, queued: 0 })).toBe(0);
  });
});

describe("send-intent refusals", () => {
  it("every WP-J code has a class", () => {
    const expected: Record<string, string> = {
      IDEMPOTENCY_KEY_REUSED: "RECONCILE",
      SUPPRESSED: "RECIPIENT", CONSENT_REQUIRED: "RECIPIENT", OPTED_OUT: "RECIPIENT", NO_ELIGIBLE_RECIPIENTS: "RECIPIENT", RECIPIENT_INVALID: "RECIPIENT",
      RECORD_NOT_FOUND: "SPLIT", TEMPLATE_VARIABLE_INVALID: "SPLIT",
      COMMUNICATIONS_PAUSED: "WAIT", FEATURE_DISABLED: "WAIT", REPUTATION_PAUSED: "WAIT", DOMAIN_REPUTATION_RESTRICTED: "WAIT", DAILY_CAP_EXCEEDED: "WAIT", SNAPSHOT_STORAGE_FAILED: "WAIT",
      INSUFFICIENT_CREDITS: "STOP_CREDITS", QUOTA_EXCEEDED: "STOP_CREDITS", POSTPAID_CAP_REACHED: "STOP_CREDITS", PRICE_NOT_CONFIGURED: "STOP_CREDITS",
      TEMPLATE_NOT_SENDABLE: "CAMPAIGN_FAULT", APPROVAL_REQUIRED: "CAMPAIGN_FAULT", SENDER_INACTIVE: "CAMPAIGN_FAULT", DOMAIN_UNVERIFIED: "CAMPAIGN_FAULT",
      CONFIGURATION_SET_NOT_READY: "CAMPAIGN_FAULT", POSTAL_ADDRESS_REQUIRED: "CAMPAIGN_FAULT", INVALID_REQUEST: "CAMPAIGN_FAULT",
    };
    for (const [code, cls] of Object.entries(expected)) {
      expect(classifyIntentRefusal(code), code).toBe(cls);
      expect(Object.keys(SEND_INTENT_STATUS), `${code} is a WP-J code`).toContain(code);
    }
    // Every WP-J code lands somewhere (unknown codes are treated as a campaign fault: fail closed).
    for (const code of Object.keys(SEND_INTENT_STATUS)) expect(["RECONCILE", "RECIPIENT", "SPLIT", "WAIT", "STOP_CREDITS", "CAMPAIGN_FAULT"]).toContain(classifyIntentRefusal(code));
    expect(classifyIntentRefusal("SOMETHING_NEW")).toBe("CAMPAIGN_FAULT");
  });

  it("DO_NOT_EMAIL (owner decision 14 Dec 2026) excludes the recipient, never the chunk", () => {
    expect(classifyIntentRefusal("DO_NOT_EMAIL")).toBe("RECIPIENT");
  });
});

describe("idempotency per (run, recipient)", () => {
  it("each recipient of a chunk has exactly one outbox key, the same whether sent in bulk or one at a time", () => {
    const base = chunkKeyBase("6b0d6f2c-1f6b-4d6f-9a2e-4b0f0f0f0f0f", 7);
    expect(base).toBe("cr:6b0d6f2c-1f6b-4d6f-9a2e-4b0f0f0f0f0f:7");
    expect(base).toMatch(/^[A-Za-z0-9._:-]{8,180}$/);
    // WP-J stores `<key>:<index>` for a bulk request and the key itself for a one-recipient request.
    expect(recipientKey(base, 3, 100)).toBe(`${base}:3`);
    expect(recipientKey(base, 0, 1)).toBe(base);
    const keys = Array.from({ length: 100 }, (_, i) => recipientKey(base, i, 100));
    expect(new Set(keys).size).toBe(100);
    expect(keys.every(k => /^[A-Za-z0-9._:-]{8,200}$/.test(k))).toBe(true);
    // A chunk is never re-numbered: another chunk of the run never reuses a key.
    expect(recipientKey(chunkKeyBase("r", 1), 10, 100)).not.toBe(recipientKey(chunkKeyBase("r", 11), 0, 100));
  });
});

describe("run outcome (spec §14)", () => {
  const tally = (over: Partial<RunTally>): RunTally => ({ dispatched: 10, accepted: 10, unknown: 0, failed: 0, notDispatched: 0, stopReason: null, fault: false, ...over });
  it("COMPLETED when every eligible recipient was dispatched and accepted (ineligible ones don't count)", () => {
    expect(decideRunOutcome(tally({}))).toEqual({ status: "COMPLETED", reason: null });
    expect(decideRunOutcome(tally({ accepted: 8, unknown: 2 }))).toEqual({ status: "COMPLETED", reason: null });
  });
  it("PARTIAL for budget, credits, provider failures or recipients never dispatched", () => {
    expect(decideRunOutcome(tally({ stopReason: "BUDGET_EXHAUSTED", notDispatched: 80 }))).toEqual({ status: "PARTIAL", reason: "BUDGET_EXHAUSTED" });
    expect(decideRunOutcome(tally({ stopReason: "INSUFFICIENT_CREDITS" }))).toEqual({ status: "PARTIAL", reason: "INSUFFICIENT_CREDITS" });
    expect(decideRunOutcome(tally({ accepted: 9, failed: 1 }))).toEqual({ status: "PARTIAL", reason: "PROVIDER_FAILED" });
    expect(decideRunOutcome(tally({ notDispatched: 3 }))).toEqual({ status: "PARTIAL", reason: "NOT_DISPATCHED" });
    expect(decideRunOutcome(tally({ stopReason: "TEMPLATE_NOT_SENDABLE", fault: true }))).toEqual({ status: "PARTIAL", reason: "TEMPLATE_NOT_SENDABLE" });
  });
  it("FAILED when a campaign-level fault or a failing streak stopped it without any acceptance, or nothing could be dispatched", () => {
    expect(decideRunOutcome(tally({ dispatched: 0, accepted: 0, stopReason: "SENDER_INACTIVE", fault: true, notDispatched: 10 }))).toEqual({ status: "FAILED", reason: "SENDER_INACTIVE" });
    expect(decideRunOutcome(tally({ accepted: 0, stopReason: "FAILING_STREAK", fault: true }))).toEqual({ status: "FAILED", reason: "FAILING_STREAK" });
    expect(decideRunOutcome(tally({ dispatched: 0, accepted: 0, stopReason: "PRICE_NOT_CONFIGURED", notDispatched: 10 }))).toEqual({ status: "FAILED", reason: "PRICE_NOT_CONFIGURED" });
    expect(decideRunOutcome(tally({ accepted: 0, failed: 10 }))).toEqual({ status: "FAILED", reason: "PROVIDER_FAILED" });
    expect(FAILING_STREAK_LIMIT).toBe(5);
  });
  it("the campaign follows its last run; recurring campaigns with occurrences left go back to SCHEDULED", () => {
    expect(campaignActionForRunOutcome("COMPLETED", false)).toBe("run_completed");
    expect(campaignActionForRunOutcome("PARTIAL", false)).toBe("run_partial");
    expect(campaignActionForRunOutcome("FAILED", false)).toBe("run_failed");
    expect(campaignActionForRunOutcome("FAILED", true)).toBe("occurrences_remain");
  });
});

describe("fairness and stalls", () => {
  it("round-robin: one chunk per tenant per turn, each tenant's runs in rotation, tenants in order of first appearance", () => {
    const candidates = [
      { tenantId: "A", runId: "a1" }, { tenantId: "A", runId: "a2" }, { tenantId: "B", runId: "b1" }, { tenantId: "C", runId: "c1" },
    ];
    expect(fairOrder(candidates, 3).map(c => c.runId)).toEqual(["a1", "b1", "c1", "a2", "b1", "c1", "a1", "b1", "c1"]);
    // A tenant with many runs never gets more than one chunk per turn.
    const many = [...Array.from({ length: 50 }, (_, i) => ({ tenantId: "BIG", runId: `big${i}` })), { tenantId: "SMALL", runId: "s1" }];
    const turns = fairOrder(many, 4).map(c => c.tenantId);
    expect(turns).toEqual(["BIG", "SMALL", "BIG", "SMALL", "BIG", "SMALL", "BIG", "SMALL"]);
  });

  it("a dispatching run is stalled after 15 minutes without progress, alerted once per stall", () => {
    const now = new Date("2026-12-14T10:00:00Z");
    const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000);
    expect(STALL_AFTER_MS).toBe(15 * 60_000);
    expect(isStalled({ lastProgressAt: at(16), stalledAlertAt: null, now })).toBe(true);
    expect(isStalled({ lastProgressAt: at(14), stalledAlertAt: null, now })).toBe(false);
    expect(isStalled({ lastProgressAt: at(30), stalledAlertAt: at(5), now })).toBe(false);
    expect(isStalled({ lastProgressAt: at(20), stalledAlertAt: at(40), now })).toBe(true);
    expect(isStalled({ lastProgressAt: null, stalledAlertAt: null, now })).toBe(false);
  });
});
