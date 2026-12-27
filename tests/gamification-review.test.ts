import { beforeEach, describe, expect, it, vi } from "vitest";

// Points above "Manager review above" wait for a yes. The real tables, two people pressing at once and
// the reporting line are in scripts/gamification-smoke.ts; here is what the code decides by itself.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(async () => 1) }));
vi.mock("@/lib/db/query", () => db);
const mocks = vi.hoisted(() => ({
  createAuditLog: vi.fn(async () => null),
  createUserNotification: vi.fn(async () => undefined),
  reportsTo: vi.fn(async () => false),
  moduleOn: vi.fn(async () => true),
}));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: mocks.createAuditLog, automationConditionMatches: () => true }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: mocks.createUserNotification }));
vi.mock("@/lib/server/reporting-line", () => ({ reportsTo: mocks.reportsTo }));
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: mocks.moduleOn, assertTenantModule: vi.fn() }));
const tx = vi.hoisted(() => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_user: unknown, run: (client: unknown) => unknown) => run(tx) }));

const badges = vi.hoisted(() => ({ evaluateBadgesForEvent: vi.fn(async (..._args: unknown[]) => []) }));
vi.mock("@/lib/server/badges", () => badges);

import { awardPointsForEvent } from "@/lib/server/gamification";
import { decidePointsReview, listPointsReviewsForApprover } from "@/lib/server/gamification-reviews";
import { rejectReasonRequest } from "@/lib/approval-inbox-ui";

const actor = { id: "admin-1", tenantId: "t1" };
const admin = { id: "admin-1", tenantId: "t1", isTenantAdmin: true };
const manager = { id: "mgr-1", tenantId: "t1", hasReports: true };
const review = { id: "review-1", tenantId: "t1", userId: "rep-1", gamificationRuleId: "rule-1", ruleName: "Paid fee", points: 2000, sourceEntityType: "OPPORTUNITY", sourceEntityId: "opp-1", triggerEvent: "STAGE_CHANGED", status: "PENDING", note: null };
const sqlOf = (mock: typeof db.query) => mock.mock.calls.map((call) => String(call[0]));

let state: { queued: boolean; duplicate: boolean; decidedMeanwhile: boolean; managerId: string | null };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.moduleOn.mockResolvedValue(true);
  mocks.reportsTo.mockResolvedValue(false);
  state = { queued: true, duplicate: false, decidedMeanwhile: false, managerId: "mgr-1" };
  db.query.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes('from "GamificationRule"')) return [
      { id: "rule-1", name: "Paid fee", audienceScope: "ALL", conditions: {}, pointsAwarded: 2000 },
      { id: "rule-2", name: "Stage moved", audienceScope: "ALL", conditions: {}, pointsAwarded: 10 },
    ];
    if (sql.includes('join "Role"')) return [{ id: "admin-1" }, { id: "admin-2" }];
    return [];
  });
  db.queryOne.mockReset().mockImplementation(async (sql: string, params: any[] = []) => {
    if (sql.includes('from "GamificationSettings"')) return { antiGamingRules: { maxPointsPerUserPerDay: 100, duplicateEventWindowMinutes: 30, requireManagerReviewAbovePoints: 1000 } };
    if (sql.includes('insert into "GamificationPointsReview"')) return state.queued ? { ...review, id: params[6], userId: params[1] } : null;
    if (sql.includes('update "GamificationPointsReview"')) return state.decidedMeanwhile ? null : { ...review, status: params[0], note: params[1], reviewedBy: params[2] };
    if (sql.includes('from "GamificationPointsReview"') && sql.includes('"gamificationRuleId" = $3')) return state.duplicate ? { id: "earlier" } : null;
    if (sql.includes('from "GamificationPointsReview"')) return review;
    if (sql.includes('insert into "GamificationPointsLedger"')) return { id: params[0], points: params[4], userId: params[2] };
    if (sql.includes('"managerId"')) return { name: "Demo Counsellor 1", managerId: state.managerId };
    return null;
  });
});

const award = () => awardPointsForEvent(actor, "OPPORTUNITY", { id: "opp-1", ownerId: "rep-1" }, "STAGE_CHANGED");

describe("points above the review limit", () => {
  it("wait for a yes; the other rules of the same event give their points at once", async () => {
    const entries = await award();
    expect(entries.map((entry: any) => entry.points)).toEqual([10]);
    const insert = db.queryOne.mock.calls.find(([sql]) => String(sql).includes('insert into "GamificationPointsReview"'))!;
    expect(insert[0]).toContain("on conflict do nothing");
    expect(insert[1]).toEqual(expect.arrayContaining(["t1", "rep-1", "rule-1", "Paid fee", 2000, "OPPORTUNITY", "opp-1", "STAGE_CHANGED"]));
    expect(mocks.createUserNotification.mock.calls.map(([input]: any) => [input.userId, input.data.event])).toEqual([["mgr-1", "POINTS_REVIEW"]]);
  });

  it("without a manager who can decide, the admins are told, never the person themselves", async () => {
    state.managerId = null;
    await awardPointsForEvent(actor, "OPPORTUNITY", { id: "opp-1", ownerId: "admin-2" }, "STAGE_CHANGED");
    expect(mocks.createUserNotification.mock.calls.map(([input]: any) => input.userId)).toEqual(["admin-1"]);
  });

  it("the same event reported again asks nobody twice", async () => {
    state.queued = false;
    await award();
    expect(mocks.createUserNotification).not.toHaveBeenCalled();
    state.queued = true;
    state.duplicate = true;
    await award();
    expect(mocks.createUserNotification).not.toHaveBeenCalled();
  });

  it("a fault while asking never fails the save, nor the other points", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answer = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes('insert into "GamificationPointsReview"')) throw new Error("boom");
      return answer(sql, params);
    });
    expect((await award()).map((entry: any) => entry.points)).toEqual([10]);
  });
});

describe("deciding", () => {
  it("a yes writes the full points and the audit lines in one transaction, under the review's own id", async () => {
    await decidePointsReview(admin, "review-1", "APPROVE", null);
    const ledger = db.queryOne.mock.calls.find(([sql]) => String(sql).includes('insert into "GamificationPointsLedger"'))!;
    expect(ledger[1]).toEqual(expect.arrayContaining(["review-1", "rep-1", "rule-1", 2000, "EARNED", "OPPORTUNITY", "opp-1", "STAGE_CHANGED"]));
    expect(ledger[2]).toBe(tx);
    for (const call of mocks.createAuditLog.mock.calls as any[]) expect(call[7]).toBe(tx);
    expect(mocks.createAuditLog.mock.calls.map((call: any) => call[2])).toEqual(["GAMIFICATION_POINTS_LEDGER", "GAMIFICATION_POINTS_REVIEW"]);
    expect(mocks.createUserNotification.mock.calls.map(([input]: any) => [input.userId, input.data.event])).toEqual([["rep-1", "POINTS_REVIEW_DECIDED"]]);
  });

  it("a yes also works out the badges of that event, in the same transaction; a no doesn't, and a fault there keeps the points", async () => {
    await decidePointsReview(admin, "review-1", "APPROVE", null);
    expect(badges.evaluateBadgesForEvent.mock.calls).toEqual([[admin, "rep-1", false, "STAGE_CHANGED", expect.any(Date), { client: tx }]]);
    badges.evaluateBadgesForEvent.mockClear();
    await decidePointsReview(admin, "review-1", "REJECT", "No");
    expect(badges.evaluateBadgesForEvent).not.toHaveBeenCalled();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    badges.evaluateBadgesForEvent.mockRejectedValueOnce(new Error("boom"));
    await expect(decidePointsReview(admin, "review-1", "APPROVE", null)).resolves.toMatchObject({ status: "APPROVED" });
  });

  it("a no keeps the note and gives nothing", async () => {
    await decidePointsReview(admin, "review-1", "REJECT", "  Counted before  ");
    expect(sqlOf(db.queryOne).some((sql) => sql.includes('insert into "GamificationPointsLedger"'))).toBe(false);
    expect((mocks.createUserNotification.mock.calls[0] as any)[0].message).toContain("Counted before");
    await expect(decidePointsReview(admin, "review-1", "REJECT", "x".repeat(501))).rejects.toThrow("POINTS_REVIEW_NOTE_TOO_LONG");
  });

  it("whoever comes second is told, and nothing is given twice", async () => {
    state.decidedMeanwhile = true;
    await expect(decidePointsReview(admin, "review-1", "APPROVE", null)).rejects.toThrow("POINTS_REVIEW_ALREADY_DECIDED");
    expect(sqlOf(db.queryOne).some((sql) => sql.includes('insert into "GamificationPointsLedger"'))).toBe(false);
    expect(mocks.createUserNotification).not.toHaveBeenCalled();
  });

  it("only an admin or somebody above the person; never the person; never with the module off", async () => {
    await expect(decidePointsReview(manager, "review-1", "APPROVE", null)).rejects.toThrow("FORBIDDEN");
    mocks.reportsTo.mockResolvedValue(true);
    await expect(decidePointsReview(manager, "review-1", "APPROVE", null)).resolves.toMatchObject({ status: "APPROVED" });
    await expect(decidePointsReview({ ...admin, id: "rep-1" }, "review-1", "APPROVE", null)).rejects.toThrow("POINTS_REVIEW_OWN");
    mocks.moduleOn.mockResolvedValue(false);
    await expect(decidePointsReview({ ...admin, isPlatformAdmin: true }, "review-1", "APPROVE", null)).rejects.toThrow("FEATURE_DISABLED");
    expect(await listPointsReviewsForApprover(admin)).toEqual([]);
  });

  it("the list is cut to the reporting line for anyone who isn't an admin", async () => {
    await listPointsReviewsForApprover(manager);
    expect(sqlOf(db.query).at(-1)).toContain("reporting_line");
    await listPointsReviewsForApprover(admin);
    expect(sqlOf(db.query).at(-1)).not.toContain("reporting_line");
    db.query.mockClear();
    expect(await listPointsReviewsForApprover({ id: "rep-1", tenantId: "t1" })).toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("the reject window says who reads the reason, and stops at what can be kept", () => {
    const ask = rejectReasonRequest({ entityType: "POINTS_REVIEW", title: "2,000 points", summary: "" });
    expect(ask.label).toBe("Reason (optional, shown to the person)");
    expect(ask.validate?.("x".repeat(501))).toContain("500");
    expect(ask.validate?.("fine")).toBeNull();
    expect(rejectReasonRequest({ title: "A", summary: "" }).label).toBe("Reason (optional, shown to the requester)");
  });
});
