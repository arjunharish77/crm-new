import { describe, expect, it } from "vitest";
import {
  availableCredits, chargeMinor, checkAdjustment, cleanCurrency, cleanReason, consumptionOrder, creditPeriodFor, creditStatement, decideCapture, decideHold,
  decideRelease, decideReserveReplay, decideResolveHold, expirableCredits, planCapture, planReservation, refusalCode, resizedPeriodBucket, usablePrepaid, wholeNumber,
  type AccountState, type BucketState, type ReservationSnapshot,
} from "@/lib/communication-credits/rules";

// Communications P2 WP-I: the pure ledger rules (owner decisions Q9-Q11). The PostgreSQL behaviour
// (locks, RLS, append-only, concurrency) is proven by scripts/comm-credit-ledger-smoke.ts on PG16.

const NOW = new Date("2026-12-13T10:00:00Z");
const day = (offset: number) => new Date(NOW.getTime() + offset * 86_400_000);
const account = (patch: Partial<AccountState> = {}): AccountState => ({ currency: "INR", includedQuotaPerPeriod: 0, postpaidEnabled: false, postpaidCapCredits: 0, ...patch });
const bucket = (patch: Partial<BucketState> & Pick<BucketState, "id" | "kind">): BucketState => ({
  periodKey: null, validFrom: day(-30), expiresAt: null, createdAt: day(-30), granted: 0, reserved: 0, captured: 0, expired: 0, ...patch,
});
const snapshot = (patch: Partial<ReservationSnapshot> = {}): ReservationSnapshot => ({ state: "RESERVED", requested: 3, captured: 0, released: 0, category: "MARKETING", isTest: false, ...patch });

describe("bucket order (Q10)", () => {
  const buckets = [
    bucket({ id: "post", kind: "POSTPAID", periodKey: "2026-12", granted: 100 }),
    bucket({ id: "pre-noexp-old", kind: "PREPAID", granted: 10, createdAt: day(-20) }),
    bucket({ id: "pre-late", kind: "PREPAID", granted: 10, expiresAt: day(60) }),
    bucket({ id: "pre-soon", kind: "PREPAID", granted: 10, expiresAt: day(5) }),
    bucket({ id: "pre-noexp-new", kind: "PREPAID", granted: 10, createdAt: day(-1) }),
    bucket({ id: "pre-expired", kind: "PREPAID", granted: 10, expiresAt: day(-1) }),
    bucket({ id: "pre-future", kind: "PREPAID", granted: 10, validFrom: day(2) }),
    bucket({ id: "pre-empty", kind: "PREPAID", granted: 10, captured: 10 }),
    bucket({ id: "inc", kind: "INCLUDED", periodKey: "2026-12", granted: 5 }),
    bucket({ id: "inc-old", kind: "INCLUDED", periodKey: "2026-11", granted: 50 }),
  ];

  it("uses included first, then prepaid by soonest expiry (no expiry last, oldest grant first), then postpaid only if enabled", () => {
    expect(consumptionOrder(account({ postpaidEnabled: true }), buckets, "2026-12", NOW).map(b => b.id))
      .toEqual(["inc", "pre-soon", "pre-late", "pre-noexp-old", "pre-noexp-new", "post"]);
    expect(consumptionOrder(account(), buckets, "2026-12", NOW).map(b => b.id)).not.toContain("post");
  });

  it("never uses last period's included quota (no carryover), expired, not-yet-valid or empty grants", () => {
    const ids = consumptionOrder(account({ postpaidEnabled: true }), buckets, "2026-12", NOW).map(b => b.id);
    for (const id of ["inc-old", "pre-expired", "pre-future", "pre-empty"]) expect(ids).not.toContain(id);
    expect(usablePrepaid(buckets, NOW).map(b => b.id)).toEqual(["pre-soon", "pre-late", "pre-noexp-old", "pre-noexp-new"]);
  });

  it("splits one reservation across buckets in order, all or nothing", () => {
    const plan = planReservation({ account: account({ postpaidEnabled: true }), buckets, periodKey: "2026-12", now: NOW, credits: 27, hasPrepaidHistory: true });
    expect(plan).toEqual({ ok: true, allocations: [
      { bucketId: "inc", kind: "INCLUDED", credits: 5, position: 0 },
      { bucketId: "pre-soon", kind: "PREPAID", credits: 10, position: 1 },
      { bucketId: "pre-late", kind: "PREPAID", credits: 10, position: 2 },
      { bucketId: "pre-noexp-old", kind: "PREPAID", credits: 2, position: 3 },
    ] });
    const tooMany = planReservation({ account: account(), buckets, periodKey: "2026-12", now: NOW, credits: 46, hasPrepaidHistory: true });
    expect(tooMany).toEqual({ ok: false, code: "INSUFFICIENT_CREDITS", available: 45 });
  });

  it("uses the postpaid cap last and refuses beyond it", () => {
    const small = [bucket({ id: "inc", kind: "INCLUDED", periodKey: "2026-12", granted: 2 }), bucket({ id: "post", kind: "POSTPAID", periodKey: "2026-12", granted: 3, reserved: 1 })];
    expect(planReservation({ account: account({ postpaidEnabled: true }), buckets: small, periodKey: "2026-12", now: NOW, credits: 4, hasPrepaidHistory: false }))
      .toEqual({ ok: true, allocations: [{ bucketId: "inc", kind: "INCLUDED", credits: 2, position: 0 }, { bucketId: "post", kind: "POSTPAID", credits: 2, position: 1 }] });
    expect(planReservation({ account: account({ postpaidEnabled: true }), buckets: small, periodKey: "2026-12", now: NOW, credits: 5, hasPrepaidHistory: false }))
      .toEqual({ ok: false, code: "POSTPAID_CAP_REACHED", available: 4 });
  });
});

describe("refusal codes", () => {
  it("names the limit that stopped the send", () => {
    expect(refusalCode(account({ postpaidEnabled: true }), true)).toBe("POSTPAID_CAP_REACHED");
    expect(refusalCode(account(), true)).toBe("INSUFFICIENT_CREDITS");
    expect(refusalCode(account({ includedQuotaPerPeriod: 100 }), false)).toBe("QUOTA_EXCEEDED");
    expect(refusalCode(account(), false)).toBe("INSUFFICIENT_CREDITS");
  });
  it("refuses with nothing reserved when there are no buckets", () => {
    expect(planReservation({ account: account({ includedQuotaPerPeriod: 10 }), buckets: [], periodKey: "2026-12", now: NOW, credits: 1, hasPrepaidHistory: false }))
      .toEqual({ ok: false, code: "QUOTA_EXCEEDED", available: 0 });
  });
});

describe("periods in the tenant time zone (Q10)", () => {
  it("resets at local midnight on the 1st", () => {
    // 2026-11-30 19:00 UTC is 2026-12-01 00:30 in Asia/Kolkata (UTC+5:30).
    const kolkata = creditPeriodFor(new Date("2026-11-30T19:00:00Z"), "Asia/Kolkata");
    expect(kolkata.key).toBe("2026-12");
    expect(kolkata.start.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(kolkata.end.toISOString()).toBe("2026-12-31T18:30:00.000Z");
    expect(creditPeriodFor(new Date("2026-11-30T19:00:00Z"), "America/New_York").key).toBe("2026-11");
    expect(creditPeriodFor(new Date("2026-12-31T20:00:00Z"), "Asia/Kolkata").key).toBe("2027-01");
  });
});

describe("capture, release, hold and resolve", () => {
  const allocations = [
    { bucketId: "b", position: 1, credits: 2, captured: 0, released: 0 },
    { bucketId: "a", position: 0, credits: 3, captured: 0, released: 0 },
  ];
  it("captures accepted recipients in reservation order and releases the rest", () => {
    expect(planCapture(allocations, 4)).toEqual([{ bucketId: "a", capture: 3, release: 0 }, { bucketId: "b", capture: 1, release: 1 }]);
    expect(planCapture(allocations, 0)).toEqual([{ bucketId: "a", capture: 0, release: 3 }, { bucketId: "b", capture: 0, release: 2 }]);
  });

  it("reserve replays the same request and refuses a different one", () => {
    expect(decideReserveReplay(snapshot(), { credits: 3, category: "MARKETING", isTest: false })).toEqual({ kind: "replay" });
    expect(decideReserveReplay(snapshot(), { credits: 4, category: "MARKETING", isTest: false })).toEqual({ kind: "error", code: "RESERVATION_CONFLICT" });
    expect(decideReserveReplay(snapshot(), { credits: 3, category: "TRANSACTIONAL", isTest: false })).toEqual({ kind: "error", code: "RESERVATION_CONFLICT" });
  });

  it("captures once (RESERVED or HELD), replays the same count, refuses another", () => {
    expect(decideCapture(snapshot(), 2)).toEqual({ kind: "apply" });
    expect(decideCapture(snapshot({ state: "HELD" }), 3)).toEqual({ kind: "apply" });
    expect(decideCapture(snapshot({ state: "CAPTURED", captured: 2, released: 1 }), 2)).toEqual({ kind: "replay" });
    expect(decideCapture(snapshot({ state: "CAPTURED", captured: 2, released: 1 }), 3)).toEqual({ kind: "error", code: "CAPTURE_CONFLICT" });
    expect(decideCapture(snapshot({ state: "RELEASED", released: 3 }), 0)).toEqual({ kind: "replay" });
    expect(decideCapture(snapshot({ state: "RELEASED", released: 3 }), 1)).toEqual({ kind: "error", code: "CAPTURE_CONFLICT" });
    expect(decideCapture(snapshot(), 4)).toEqual({ kind: "error", code: "INVALID_ARGUMENT" });
    expect(decideCapture(snapshot(), -1)).toEqual({ kind: "error", code: "INVALID_ARGUMENT" });
    expect(decideCapture(snapshot(), 1.5)).toEqual({ kind: "error", code: "INVALID_ARGUMENT" });
  });

  it("releases before acceptance only; no refund after capture; a hold must be resolved", () => {
    expect(decideRelease(snapshot())).toEqual({ kind: "apply" });
    expect(decideRelease(snapshot({ state: "RELEASED", released: 3 }))).toEqual({ kind: "replay" });
    expect(decideRelease(snapshot({ state: "HELD" }))).toEqual({ kind: "error", code: "RESERVATION_HELD" });
    expect(decideRelease(snapshot({ state: "CAPTURED", captured: 3 }))).toEqual({ kind: "error", code: "RESERVATION_FINAL" });
  });

  it("holds once on unknown acceptance", () => {
    expect(decideHold(snapshot())).toEqual({ kind: "apply" });
    expect(decideHold(snapshot({ state: "HELD" }))).toEqual({ kind: "replay" });
    expect(decideHold(snapshot({ state: "CAPTURED", captured: 3 }))).toEqual({ kind: "error", code: "RESERVATION_FINAL" });
    expect(decideHold(snapshot({ state: "RELEASED", released: 3 }))).toEqual({ kind: "error", code: "RESERVATION_FINAL" });
  });

  it("resolves a hold to accepted or failed, idempotently", () => {
    const held = snapshot({ state: "HELD" });
    expect(decideResolveHold(held, "accepted", 3)).toEqual({ kind: "apply" });
    expect(decideResolveHold(held, "failed", 0)).toEqual({ kind: "apply" });
    expect(decideResolveHold(held, "accepted", 0)).toEqual({ kind: "error", code: "INVALID_ARGUMENT" });
    expect(decideResolveHold(snapshot({ state: "CAPTURED", captured: 3 }), "accepted", 3)).toEqual({ kind: "replay" });
    expect(decideResolveHold(snapshot({ state: "CAPTURED", captured: 3 }), "accepted", 2)).toEqual({ kind: "error", code: "HOLD_CONFLICT" });
    expect(decideResolveHold(snapshot({ state: "RELEASED", released: 3 }), "failed", 0)).toEqual({ kind: "replay" });
    expect(decideResolveHold(snapshot({ state: "RELEASED", released: 3 }), "accepted", 3)).toEqual({ kind: "error", code: "HOLD_CONFLICT" });
    expect(decideResolveHold(snapshot(), "failed", 0)).toEqual({ kind: "error", code: "RESERVATION_NOT_HELD" });
  });
});

describe("expiry, adjustment and resizing", () => {
  it("expires only unused credits of a past-expiry prepaid grant (reserved credits stay)", () => {
    expect(expirableCredits(bucket({ id: "x", kind: "PREPAID", granted: 10, reserved: 2, captured: 3, expiresAt: day(-1) }), NOW)).toBe(5);
    expect(expirableCredits(bucket({ id: "x", kind: "PREPAID", granted: 10, expiresAt: day(1) }), NOW)).toBe(0);
    expect(expirableCredits(bucket({ id: "x", kind: "PREPAID", granted: 10 }), NOW)).toBe(0);
    expect(expirableCredits(bucket({ id: "x", kind: "INCLUDED", periodKey: "2026-11", granted: 10 }), NOW)).toBe(0);
  });

  it("never deducts below what is reserved, captured or expired", () => {
    const grant = bucket({ id: "x", kind: "PREPAID", granted: 10, reserved: 2, captured: 3, expired: 1 });
    expect(availableCredits(grant)).toBe(4);
    expect(checkAdjustment(grant, -4)).toBeNull();
    expect(checkAdjustment(grant, -5)).toBe("ADJUSTMENT_EXCEEDS_AVAILABLE");
    expect(checkAdjustment(grant, 7)).toBeNull();
    expect(checkAdjustment(grant, 0)).toBe("INVALID_ARGUMENT");
    expect(checkAdjustment(grant, 0.5)).toBe("INVALID_ARGUMENT");
  });

  it("resizes this month's buckets to the new quota or cap, never below use", () => {
    expect(resizedPeriodBucket({ granted: 100, reserved: 10, captured: 30, expired: 0 }, 20)).toBe(40);
    expect(resizedPeriodBucket({ granted: 100, reserved: 10, captured: 30, expired: 0 }, 500)).toBe(500);
  });
});

describe("money in integer minor units", () => {
  it("rounds half up once, with BigInt", () => {
    expect(chargeMinor(1, 3500, 1000)).toBe(BigInt(4)); // 3.5 paise -> 4
    expect(chargeMinor(3, 3500, 1000)).toBe(BigInt(11)); // 10.5 -> 11
    expect(chargeMinor(1000, 3500, 1000)).toBe(BigInt(3500));
    expect(chargeMinor(BigInt("9007199254740993"), 7, 1)).toBe(BigInt("63050394783186951"));
  });

  it("builds a manual-settlement statement", () => {
    expect(creditStatement({
      prepaidGrants: [{ amountMinor: 25000 }, { amountMinor: null }],
      postpaidCaptures: [{ credits: 1001, unitPriceMinor: 3500, unitCredits: 1000 }, { credits: 10, unitPriceMinor: 5, unitCredits: 1 }],
      settlements: [{ amountMinor: 20000 }],
    })).toEqual({ prepaidReceivableMinor: "25000", postpaidChargesMinor: "3554", settledMinor: "20000", outstandingMinor: "8554" });
  });
});

describe("input validation", () => {
  it("accepts whole numbers in range only", () => {
    expect(wholeNumber("12", 1, 100)).toBe(12);
    expect(wholeNumber(0, 1, 100)).toBeNull();
    expect(wholeNumber("1.5", 0, 100)).toBeNull();
    expect(wholeNumber("", 0, 100)).toBeNull();
    expect(cleanCurrency("inr")).toBe("INR");
    expect(cleanCurrency("RUPEE")).toBeNull();
    expect(cleanReason("  ok ")).toBeNull();
    expect(cleanReason("Pack paid by bank transfer")).toBe("Pack paid by bank transfer");
  });
});
