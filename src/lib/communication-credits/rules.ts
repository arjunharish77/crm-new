import { zonedWallClockParts, zonedWallClockToUTC } from "@/lib/server/date-format";

// Communications P2 WP-I: the pure rules of the credit ledger (no database). Owner decisions
// 2026-12-13: Q9 (1 credit = 1 recipient accepted by SES; reserve at intent, capture at acceptance,
// release on known pre-acceptance failure, hold on unknown acceptance), Q10 (included quota per month
// in the tenant's time zone with no carryover, then prepaid oldest expiry first, then postpaid only if
// enabled and always capped; no negative balance), Q11 (the included quota replaces
// maxMonthlyMessages on the new path), Q12 (no BYO SES). Every decision the transactional operations
// in src/lib/server/comm-credits.ts take is made here, so it is unit-tested without PostgreSQL.

/** Business categories (spec §9) a tenant send is billed under. Test sends are billable too (Q9). */
export const BILLABLE_CATEGORIES = ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"] as const;
export type BillableCategory = (typeof BILLABLE_CATEGORIES)[number];
/** Platform authentication/system mail: metered, never billed, never reserved (Q9). */
export const METERED_CATEGORIES = ["AUTHENTICATION", "SYSTEM"] as const;

/** Stable refusal codes returned by reserveCredits (never thrown; nothing is reserved). */
export const CREDIT_REFUSAL_CODES = ["INSUFFICIENT_CREDITS", "POSTPAID_CAP_REACHED", "QUOTA_EXCEEDED", "PRICE_NOT_CONFIGURED"] as const;
export type CreditRefusalCode = (typeof CREDIT_REFUSAL_CODES)[number];

/** Stable error codes thrown (CreditLedgerError) for misuse or an impossible transition. */
export const CREDIT_ERROR_CODES = [
  "INVALID_ARGUMENT", "NOT_BILLABLE_CATEGORY", "TRANSACTION_REQUIRED", "RESERVATION_NOT_FOUND", "RESERVATION_CONFLICT",
  "CAPTURE_CONFLICT", "RESERVATION_FINAL", "RESERVATION_HELD", "RESERVATION_NOT_HELD", "HOLD_CONFLICT", "CONCURRENT_MODIFICATION",
  // Super Admin operations.
  "FORBIDDEN", "TENANT_NOT_FOUND", "BUCKET_NOT_FOUND", "ADJUSTMENT_EXCEEDS_AVAILABLE", "CURRENCY_MISMATCH", "ACCOUNT_CURRENCY_LOCKED",
  "REASON_REQUIRED", "ACCOUNT_NOT_FOUND",
] as const;
export type CreditErrorCode = (typeof CREDIT_ERROR_CODES)[number];

export class CreditLedgerError extends Error {
  constructor(public readonly code: CreditErrorCode, public readonly detail?: string) {
    super(code);
    this.name = "CreditLedgerError";
  }
}

export const MAX_RECIPIENTS_PER_RESERVATION = 1_000_000;
export const MAX_CREDITS = 1_000_000_000;
export const MAX_AMOUNT_MINOR = 1_000_000_000_000;

export type BucketKind = "INCLUDED" | "PREPAID" | "POSTPAID";
export type ReservationState = "RESERVED" | "HELD" | "CAPTURED" | "RELEASED";

export type BucketState = {
  id: string;
  kind: BucketKind;
  periodKey: string | null;
  validFrom: Date;
  expiresAt: Date | null;
  createdAt: Date;
  granted: number;
  reserved: number;
  captured: number;
  expired: number;
};

export type AccountState = {
  currency: string;
  includedQuotaPerPeriod: number;
  postpaidEnabled: boolean;
  postpaidCapCredits: number;
};

export function availableCredits(bucket: Pick<BucketState, "granted" | "reserved" | "captured" | "expired">) {
  return Math.max(0, bucket.granted - bucket.reserved - bucket.captured - bucket.expired);
}

// ------------------------------------------------------------------------------- periods

export type CreditPeriod = { key: string; start: Date; end: Date };

/**
 * The included-quota period containing `now`: the calendar month in the tenant's time zone (Q10).
 * Computed on read: the first reserve of a new month opens its buckets, so the reset happens exactly
 * at local midnight on the 1st with no job (a late or missed job can never delay or skip it).
 */
export function creditPeriodFor(now: Date, timeZone: string): CreditPeriod {
  const { year, month } = zonedWallClockParts(now, timeZone);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return {
    key: `${year}-${String(month).padStart(2, "0")}`,
    start: zonedWallClockToUTC(year, month, 1, 0, 0, timeZone),
    end: zonedWallClockToUTC(nextYear, nextMonth, 1, 0, 0, timeZone),
  };
}

// ------------------------------------------------------------------------------- reserve

export type PlannedAllocation = { bucketId: string; kind: BucketKind; credits: number; position: number };
export type ReservationPlan =
  | { ok: true; allocations: PlannedAllocation[] }
  | { ok: false; code: CreditRefusalCode; available: number };

/** Prepaid buckets usable at `now`, in the Q10 order: oldest expiry first, no-expiry last, then oldest grant. */
export function usablePrepaid(buckets: BucketState[], now: Date) {
  return buckets
    .filter(bucket => bucket.kind === "PREPAID" && bucket.validFrom.getTime() <= now.getTime()
      && (bucket.expiresAt === null || bucket.expiresAt.getTime() > now.getTime()) && availableCredits(bucket) > 0)
    .sort((a, b) => {
      const ea = a.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
      const eb = b.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
      if (ea !== eb) return ea < eb ? -1 : 1;
      if (a.createdAt.getTime() !== b.createdAt.getTime()) return a.createdAt.getTime() - b.createdAt.getTime();
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/** Every bucket a reserve may draw from, in consumption order (Q10). */
export function consumptionOrder(account: AccountState, buckets: BucketState[], periodKey: string, now: Date): BucketState[] {
  const included = buckets.filter(bucket => bucket.kind === "INCLUDED" && bucket.periodKey === periodKey);
  const postpaid = account.postpaidEnabled ? buckets.filter(bucket => bucket.kind === "POSTPAID" && bucket.periodKey === periodKey) : [];
  return [...included, ...usablePrepaid(buckets, now), ...postpaid];
}

/**
 * All or nothing: either every recipient is covered, in the Q10 order, or nothing is reserved and a
 * stable code says why. `hasPrepaidHistory`: the workspace has ever had a prepaid grant.
 */
export function planReservation(input: {
  account: AccountState;
  buckets: BucketState[];
  periodKey: string;
  now: Date;
  credits: number;
  hasPrepaidHistory: boolean;
}): ReservationPlan {
  const ordered = consumptionOrder(input.account, input.buckets, input.periodKey, input.now);
  const allocations: PlannedAllocation[] = [];
  let remaining = input.credits;
  for (const bucket of ordered) {
    if (remaining === 0) break;
    const take = Math.min(availableCredits(bucket), remaining);
    if (take <= 0) continue;
    allocations.push({ bucketId: bucket.id, kind: bucket.kind, credits: take, position: allocations.length });
    remaining -= take;
  }
  if (remaining === 0) return { ok: true, allocations };
  const available = input.credits - remaining;
  return { ok: false, code: refusalCode(input.account, input.hasPrepaidHistory), available };
}

/** Which limit stopped the send: the postpaid cap, else the prepaid balance, else the included quota. */
export function refusalCode(account: AccountState, hasPrepaidHistory: boolean): CreditRefusalCode {
  if (account.postpaidEnabled) return "POSTPAID_CAP_REACHED";
  if (hasPrepaidHistory) return "INSUFFICIENT_CREDITS";
  if (account.includedQuotaPerPeriod > 0) return "QUOTA_EXCEEDED";
  return "INSUFFICIENT_CREDITS";
}

// ------------------------------------------------------------------------------- capture / release

export type AllocationState = { bucketId: string; position: number; credits: number; captured: number; released: number };
export type AllocationSettlement = { bucketId: string; capture: number; release: number };

/** Accepted recipients are captured in the same Q10 order the credits were reserved in; the rest are released. */
export function planCapture(allocations: AllocationState[], acceptedCount: number): AllocationSettlement[] {
  let toCapture = acceptedCount;
  return [...allocations].sort((a, b) => a.position - b.position).map(allocation => {
    const open = allocation.credits - allocation.captured - allocation.released;
    const capture = Math.min(open, toCapture);
    toCapture -= capture;
    return { bucketId: allocation.bucketId, capture, release: open - capture };
  });
}

export type ReservationSnapshot = { state: ReservationState; requested: number; captured: number; released: number; category: string; isTest: boolean };
export type Decision = { kind: "apply" } | { kind: "replay" } | { kind: "error"; code: CreditErrorCode };

/** A repeated reserve for the same intent: the same request replays; anything else conflicts. */
export function decideReserveReplay(existing: ReservationSnapshot, input: { credits: number; category: string; isTest: boolean }): Decision {
  if (existing.requested === input.credits && existing.category === input.category && existing.isTest === input.isTest) return { kind: "replay" };
  return { kind: "error", code: "RESERVATION_CONFLICT" };
}

/** Capture once at acceptance (from RESERVED, or HELD when acceptance is later proven). */
export function decideCapture(reservation: ReservationSnapshot, acceptedCount: number): Decision {
  if (!Number.isSafeInteger(acceptedCount) || acceptedCount < 0 || acceptedCount > reservation.requested) return { kind: "error", code: "INVALID_ARGUMENT" };
  if (reservation.state === "RESERVED" || reservation.state === "HELD") return { kind: "apply" };
  if (reservation.state === "CAPTURED" && reservation.captured === acceptedCount) return { kind: "replay" };
  if (reservation.state === "RELEASED" && acceptedCount === 0) return { kind: "replay" };
  return { kind: "error", code: "CAPTURE_CONFLICT" };
}

/** Release on known pre-acceptance failure or cancellation. A hold is resolved, never released blindly. */
export function decideRelease(reservation: ReservationSnapshot): Decision {
  if (reservation.state === "RESERVED") return { kind: "apply" };
  if (reservation.state === "RELEASED") return { kind: "replay" };
  if (reservation.state === "HELD") return { kind: "error", code: "RESERVATION_HELD" };
  return { kind: "error", code: "RESERVATION_FINAL" }; // no refund after acceptance (Q10)
}

/** Hold on unknown acceptance: credits stay reserved until the outcome is known. */
export function decideHold(reservation: ReservationSnapshot): Decision {
  if (reservation.state === "RESERVED") return { kind: "apply" };
  if (reservation.state === "HELD") return { kind: "replay" };
  return { kind: "error", code: "RESERVATION_FINAL" };
}

/** Resolve a hold: accepted → capture (all recipients unless told otherwise), failed → release. */
export function decideResolveHold(reservation: ReservationSnapshot, outcome: "accepted" | "failed", acceptedCount: number): Decision {
  if (outcome === "accepted" && (!Number.isSafeInteger(acceptedCount) || acceptedCount < 1 || acceptedCount > reservation.requested)) {
    return { kind: "error", code: "INVALID_ARGUMENT" };
  }
  if (reservation.state === "HELD") return { kind: "apply" };
  if (outcome === "accepted" && reservation.state === "CAPTURED") return reservation.captured === acceptedCount ? { kind: "replay" } : { kind: "error", code: "HOLD_CONFLICT" };
  if (outcome === "failed" && reservation.state === "RELEASED") return { kind: "replay" };
  if (reservation.state === "RESERVED") return { kind: "error", code: "RESERVATION_NOT_HELD" };
  return { kind: "error", code: "HOLD_CONFLICT" };
}

// ------------------------------------------------------------------------------- expiry and adjustment

/** Credits a past-expiry prepaid bucket still holds unused (reserved credits stay until settled). */
export function expirableCredits(bucket: BucketState, now: Date) {
  if (bucket.kind !== "PREPAID" || bucket.expiresAt === null || bucket.expiresAt.getTime() > now.getTime()) return 0;
  return availableCredits(bucket);
}

/** A manual adjustment never takes a bucket below what is reserved, captured or expired. */
export function checkAdjustment(bucket: BucketState, delta: number): CreditErrorCode | null {
  if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > MAX_CREDITS) return "INVALID_ARGUMENT";
  if (delta < 0 && -delta > availableCredits(bucket)) return "ADJUSTMENT_EXCEEDS_AVAILABLE";
  return null;
}

/** New size of a period bucket after the Super Admin changes the quota or cap: never below what is used. */
export function resizedPeriodBucket(bucket: Pick<BucketState, "granted" | "reserved" | "captured" | "expired">, target: number) {
  return Math.max(target, bucket.reserved + bucket.captured + bucket.expired);
}

// ------------------------------------------------------------------------------- money (integer minor units)

/** Charge for `credits` at a price of `unitPriceMinor` per `unitCredits`, rounded half up, in BigInt. */
export function chargeMinor(credits: number | bigint, unitPriceMinor: number | bigint, unitCredits: number | bigint): bigint {
  const numerator = BigInt(credits) * BigInt(unitPriceMinor);
  const denominator = BigInt(unitCredits);
  if (denominator <= BigInt(0)) throw new CreditLedgerError("INVALID_ARGUMENT", "unitCredits");
  return (numerator * BigInt(2) + denominator) / (denominator * BigInt(2));
}

export type StatementInput = {
  prepaidGrants: Array<{ amountMinor: bigint | number | null }>;
  postpaidCaptures: Array<{ credits: bigint | number; unitPriceMinor: bigint | number; unitCredits: bigint | number }>;
  settlements: Array<{ amountMinor: bigint | number }>;
};

/** Manual-settlement statement: what packs cost plus postpaid use (rounded once per price version), less settlements. */
export function creditStatement(input: StatementInput) {
  const prepaid = input.prepaidGrants.reduce((sum, grant) => sum + BigInt(grant.amountMinor ?? 0), BigInt(0));
  const postpaid = input.postpaidCaptures.reduce((sum, row) => sum + chargeMinor(row.credits, row.unitPriceMinor, row.unitCredits), BigInt(0));
  const settled = input.settlements.reduce((sum, row) => sum + BigInt(row.amountMinor), BigInt(0));
  return {
    prepaidReceivableMinor: prepaid.toString(),
    postpaidChargesMinor: postpaid.toString(),
    settledMinor: settled.toString(),
    outstandingMinor: (prepaid + postpaid - settled).toString(),
  };
}

// ------------------------------------------------------------------------------- input validation

export function wholeNumber(value: unknown, min: number, max: number): number | null {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < min || number > max) return null;
  return number;
}

export function cleanReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= 3 && trimmed.length <= 1000 ? trimmed : null;
}

export function cleanCurrency(value: unknown): string | null {
  return typeof value === "string" && /^[A-Z]{3}$/.test(value.trim().toUpperCase()) ? value.trim().toUpperCase() : null;
}

export const INTENT_REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
