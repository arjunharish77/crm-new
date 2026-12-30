import { describe, expect, it } from "vitest";
import {
  addDays, chargeParts, chargeState, chargeTodoText, cleanVoucherCode, dayIn, decimalToMinor, discountInputSchema, discountRefusal, discountValue, documentNumber, feeInputSchema, feeWhen, financialYear, formatMoney, gstinCheck, gstReady, isDay, isGstin, matchesSubjects,
  mayDecideRefund, minorToDecimal, moneyFits, moneyOf, mulDiv, outstanding, payerSchema, paymentSettingsSchema, refundNeedsSecond, splitByWeight, splitTax, statusAfterPayment, taxOfPayment, type ChargeFacts, type DiscountRule,
} from "@/lib/portals/payments";

const fee = { portalId: null, kind: "APPLICATION", name: "Application fee", amountMinor: 100_000, dueWhen: "BEFORE_SUBMIT" };
const problems = (raw: unknown, schema: { safeParse: (value: unknown) => any } = feeInputSchema) => { const parsed = schema.safeParse(raw); return parsed.success ? [] : parsed.error.issues.map((issue: any) => issue.path[0]); };
const gstin = (state: string) => { const first = `${state}AAAAA0000A1Z`; return first + gstinCheck(first); };

describe("money", () => {
  it("goes to a gateway's decimal and back exactly", () => {
    for (const minor of [1, 9, 10, 99, 100, 101, 1999, 100_000, 12_345_678_901]) { expect(decimalToMinor(minorToDecimal(minor))).toBe(minor); expect(decimalToMinor(Number(minorToDecimal(minor)))).toBe(minor); }
    expect(minorToDecimal(100_050)).toBe("1000.50");
    // The classic: 1.1 * 100 isn't 110 in floating point.
    expect(decimalToMinor(1.1)).toBe(110);
    expect(decimalToMinor(19.99)).toBe(1999);
    expect(decimalToMinor("1,00,000")).toBe(10_000_000);
    expect(decimalToMinor("250.000")).toBe(25_000);
  });
  it("refuses what isn't an amount instead of rounding it", () => {
    for (const value of ["", "12.345", "abc", "-5", "1e3", null, undefined, Number.NaN, Infinity, 12.345, {}]) expect(decimalToMinor(value)).toBeNull();
  });
  it("shows rupees the Indian way", () => { expect(formatMoney(12_345_600)).toBe("₹1,23,456"); expect(formatMoney(150)).toBe("₹1.50"); expect(formatMoney(100, "???")).toBe("??? 1.00"); });
  it("rounds halves up and doesn't lose large numbers", () => { expect(mulDiv(5, 1, 2)).toBe(3); expect(mulDiv(100_000_000_000, 10_000, 10_000)).toBe(100_000_000_000); expect(() => mulDiv(1, 1, 0)).toThrow(); });
  it("splits a sum so that the parts always add up to it and none is more than its weight", () => {
    for (const [total, weights] of [[100, [1, 1, 1]], [1, [5, 5, 5]], [99_999, [30_000, 30_001, 39_998]], [7, [7]], [50, [100, 0, 100]]] as Array<[number, number[]]>) {
      const parts = splitByWeight(total, weights);
      expect(parts.reduce((sum, part) => sum + part, 0)).toBe(total);
      if (total <= weights.reduce((sum, weight) => sum + weight, 0)) parts.forEach((part, index) => expect(part).toBeLessThanOrEqual(weights[index]));
    }
    expect(splitByWeight(5, [0, 0])).toEqual([5, 0]);
  });
});

describe("GST", () => {
  it("adds tax to a price without it, and finds it in a price with it", () => {
    expect(moneyOf({ amountMinor: 100_000, discountMinor: 0, gstOn: true, gstRateBp: 1800, priceIncludesTax: false })).toEqual({ taxableMinor: 100_000, taxMinor: 18_000, payableMinor: 118_000 });
    expect(moneyOf({ amountMinor: 118_000, discountMinor: 0, gstOn: true, gstRateBp: 1800, priceIncludesTax: true })).toEqual({ taxableMinor: 100_000, taxMinor: 18_000, payableMinor: 118_000 });
    expect(moneyOf({ amountMinor: 100_000, discountMinor: 10_000, gstOn: true, gstRateBp: 1800, priceIncludesTax: false }).payableMinor).toBe(106_200);
    expect(moneyOf({ amountMinor: 100_000, discountMinor: 0, gstOn: false, gstRateBp: 1800, priceIncludesTax: false })).toEqual({ taxableMinor: 100_000, taxMinor: 0, payableMinor: 100_000 });
    expect(moneyOf({ amountMinor: 500, discountMinor: 500, gstOn: true, gstRateBp: 1800, priceIncludesTax: false }).payableMinor).toBe(0);
  });
  it("gives two equal halves, the same total as IGST, within a paisa of the exact tax", () => {
    for (let price = 1; price < 3000; price += 7) for (const rate of [500, 1200, 1800, 2800]) for (const priceIncludesTax of [true, false]) {
      const money = moneyOf({ amountMinor: price, discountMinor: 0, gstOn: true, gstRateBp: rate, priceIncludesTax }), same = splitTax(money.taxMinor, "29", "29"), other = splitTax(money.taxMinor, "29", "27");
      expect(same.cgstMinor).toBe(same.sgstMinor); expect(same.igstMinor).toBe(0); expect(other).toEqual({ cgstMinor: 0, sgstMinor: 0, igstMinor: money.taxMinor });
      expect(money.taxableMinor + money.taxMinor).toBe(money.payableMinor);
      const exact = priceIncludesTax ? (price * rate) / (10_000 + rate) : (price * rate) / 10_000;
      expect(Math.abs(money.taxMinor - exact)).toBeLessThanOrEqual(1);
    }
  });
  it("treats a payer without a state as from the workspace's own", () => { expect(splitTax(18, "29", null)).toEqual({ cgstMinor: 9, sgstMinor: 9, igstMinor: 0 }); });
  it("shares the tax out over part payments and refunds without losing any", () => {
    const charge = { taxMinor: 18_002, payableMinor: 118_013 };
    let before = 0, tax = 0;
    for (const amount of [1, 40_000, 33_333, 44_679]) { tax += taxOfPayment(charge, before, amount); before += amount; }
    expect(before).toBe(118_013); expect(tax).toBe(18_002);
    expect(taxOfPayment({ taxMinor: 0, payableMinor: 0 }, 0, 5)).toBe(0);
  });
  it("knows a real GSTIN by its last character", () => {
    expect(isGstin(gstin("29"))).toBe(true);
    const wrong = gstin("29").slice(0, 14) + (gstin("29")[14] === "A" ? "B" : "A");
    expect(isGstin(wrong)).toBe(false); expect(isGstin(gstin("99"))).toBe(false); expect(isGstin("29")).toBe(false);
  });
});

describe("days and numbers", () => {
  it("counts the financial year from April", () => { expect(financialYear("2027-03-31")).toBe("26-27"); expect(financialYear("2027-04-01")).toBe("27-28"); expect(financialYear("2099-12-01")).toBe("99-00"); });
  it("makes numbers a tax invoice may have", () => { expect(documentNumber("INV", "26-27", 7)).toBe("INV/26-27/00007"); expect(documentNumber("INV", "26-27", 99_999).length).toBeLessThanOrEqual(16); expect(documentNumber("RCT", "26-27", 1, true)).toBe("TEST/RCT/26-27/00001"); });
  it("knows days", () => { expect(isDay("2028-02-29")).toBe(true); expect(isDay("2027-02-29")).toBe(false); expect(isDay("2027-2-1")).toBe(false); expect(addDays("2026-12-30", 3)).toBe("2027-01-02"); expect(dayIn("Asia/Kolkata", new Date("2026-12-30T19:00:00Z"))).toBe("2026-12-31"); });
});

describe("what a fee asks for", () => {
  const rule = { name: "Course fee", amountMinor: 90_000, dueDays: 5, gstOn: false, gstRateBp: 0, priceIncludesTax: false };
  it("is one charge, or one for every instalment", () => {
    expect(chargeParts({ ...rule, instalments: [] })).toEqual([expect.objectContaining({ part: 0, name: "Course fee", payableMinor: 90_000, dueDays: 5 })]);
    const parts = chargeParts({ ...rule, instalments: [{ name: "First", amountMinor: 30_000, dueDays: 0 }, { name: "Second", amountMinor: 60_000, dueDays: 30 }] }, 10_000);
    expect(parts.map((part) => [part.part, part.name, part.dueDays])).toEqual([[1, "Course fee: First", 0], [2, "Course fee: Second", 30]]);
    expect(parts[0].discountMinor + parts[1].discountMinor).toBe(10_000); expect(parts[0].payableMinor + parts[1].payableMinor).toBe(80_000);
  });
  it("is for chosen subjects, or for all", () => {
    expect(matchesSubjects({}, {})).toBe(true); expect(matchesSubjects({ programId: ["a", "b"] }, { programId: "b" })).toBe(true); expect(matchesSubjects({ programId: ["a"] }, { programId: "b" })).toBe(false); expect(matchesSubjects({ programId: ["a"] }, {})).toBe(false); expect(matchesSubjects({ anything: ["x"] }, { anything: "x" })).toBe(true);
  });
  it("is checked before it is saved", () => {
    expect(problems(fee)).toEqual([]);
    expect(problems({ ...fee, amountMinor: 0 })).toEqual(["amountMinor"]); expect(problems({ ...fee, amountMinor: 10.5 })).toEqual(["amountMinor"]);
    expect(problems({ ...fee, dueWhen: "AT_STAGE" })).toEqual(["dueStageId"]); expect(problems({ ...fee, dueWhen: "AFTER_SUBMIT", neededToSubmit: true })).toEqual(["neededToSubmit"]);
    expect(problems({ ...fee, instalments: [{ name: "One", amountMinor: 1, dueDays: 0 }, { name: "Two", amountMinor: 2, dueDays: 0 }] })).toEqual(["instalments"]);
    expect(problems({ ...fee, gstOn: true })).toEqual(["gstRateBp", "sac"]); expect(problems({ ...fee, gstOn: true, gstRateBp: 1800, sac: "999293", currency: "USD" })).toEqual(["currency"]);
    expect(problems({ ...fee, isPaid: true })).not.toEqual([]);
    expect(feeInputSchema.parse({ ...fee, subjects: { programId: [], intakeId: ["x"] } }).subjects).toEqual({ intakeId: ["x"] });
  });
  it("says when it is due", () => { expect(feeWhen({ dueWhen: "AFTER_SUBMIT", dueDays: 1, instalments: [] })).toBe("After you send it in, within 1 day"); expect(feeWhen({ dueWhen: "BEFORE_SUBMIT", dueDays: 0, instalments: [1, 2] })).toBe("Before you send it in, in 2 parts"); });
});

describe("discounts and vouchers", () => {
  const rule: DiscountRule = { percentBp: 1000, amountMinor: null, currency: "INR", maxAmountMinor: null, validFrom: null, validTo: null, maxUses: null, maxUsesPerPerson: null, feeIds: [], subjects: {}, portalId: null, isActive: true };
  const on = { day: "2026-12-30", feeId: "f", portalId: "p", currency: "INR", subject: { programId: "a" }, uses: 0, usesByPerson: 0 };
  it("never takes off more than there is", () => {
    expect(discountValue(rule, 100_000)).toBe(10_000); expect(discountValue({ ...rule, maxAmountMinor: 5000 }, 100_000)).toBe(5000); expect(discountValue({ ...rule, percentBp: null, amountMinor: 70_000 }, 50_000)).toBe(50_000);
    expect(discountValue({ ...rule, percentBp: null, amountMinor: 70_000 }, 50_000, 45_000)).toBe(5000); expect(discountValue(rule, 50_000, 50_000)).toBe(0);
  });
  it("holds to its dates, fees, portal, currency and number of uses", () => {
    expect(discountRefusal(rule, on)).toBeNull();
    const cases: Array<[Partial<DiscountRule>, Partial<typeof on>, string | null]> = [
      [{ isActive: false }, {}, "OFF"], [{ validFrom: "2026-12-31" }, {}, "NOT_YET"], [{ validTo: "2026-12-29" }, {}, "OVER"], [{ validFrom: "2026-12-30", validTo: "2026-12-30" }, {}, null], [{ feeIds: ["g"] }, {}, "OTHER_FEE"], [{ portalId: "q" }, {}, "OTHER_FEE"],
      [{ subjects: { programId: ["b"] } }, {}, "OTHER_FEE"], [{ percentBp: null, amountMinor: 5 }, { currency: "USD" }, "OTHER_CURRENCY"], [{ maxUses: 3 }, { uses: 3 }, "USED_UP"], [{ maxUses: 3 }, { uses: 2 }, null], [{ maxUsesPerPerson: 1 }, { usesByPerson: 1 }, "USED_BY_YOU"],
    ];
    for (const [change, where, expected] of cases) expect(discountRefusal({ ...rule, ...change }, { ...on, ...where })).toBe(expected);
  });
  it("is checked before it is saved", () => {
    const voucher = { portalId: null, kind: "VOUCHER", name: "Early", code: " early 10 ", percentBp: 1000, amountMinor: null };
    expect(discountInputSchema.parse(voucher).code).toBe("EARLY10"); expect(cleanVoucherCode(" a b ")).toBe("AB");
    expect(problems({ ...voucher, code: null }, discountInputSchema)).toEqual(["code"]); expect(problems({ ...voucher, amountMinor: 5 }, discountInputSchema)).toEqual(["percentBp"]); expect(problems({ ...voucher, kind: "DISCOUNT" }, discountInputSchema)).toEqual(["code"]);
    expect(problems({ ...voucher, validFrom: "2027-01-02", validTo: "2027-01-01" }, discountInputSchema)).toEqual(["validTo"]); expect(problems({ ...voucher, percentBp: 10_001 }, discountInputSchema)).toEqual(["percentBp"]);
  });
});

describe("states", () => {
  const charge: ChargeFacts = { status: "DUE", payableMinor: 100, paidMinor: 0, refundedMinor: 0, waivedMinor: 0, dueOn: "2026-12-30" };
  it("is late the day after, not on the day", () => { expect(chargeState(charge, "2026-12-30")).toBe("DUE"); expect(chargeState(charge, "2026-12-31")).toBe("LATE"); expect(chargeState({ ...charge, status: "PAID" }, "2027-01-31")).toBe("PAID"); expect(chargeState(charge, "2026-12-31", true)).toBe("CHECKING"); });
  it("knows what is open", () => { expect(outstanding({ ...charge, paidMinor: 40, waivedMinor: 10, status: "PARTLY_PAID" })).toBe(50); expect(outstanding({ ...charge, status: "WAIVED" })).toBe(0); expect(statusAfterPayment(charge, 99)).toBe("PARTLY_PAID"); expect(statusAfterPayment({ ...charge, waivedMinor: 1 }, 99)).toBe("PAID"); });
  it("says what to do", () => expect(chargeTodoText({ name: "Fee", state: "LATE", payableMinor: 150_000, paidMinor: 50_000, currency: "INR" })).toBe("Pay ₹1,000: Fee (late)"));
  it("counts only the exact amount in the right currency, while it is owed", () => {
    const payment = { amountMinor: 100, currency: "INR" }, inr = { amountMinor: 100, currency: "INR" };
    expect(moneyFits(payment, charge, inr)).toEqual({ counts: true }); expect(moneyFits(payment, charge, { amountMinor: 100, currency: "inr" })).toEqual({ counts: true });
    const refused: Array<[ChargeFacts, { amountMinor: number | null; currency: string | null }, string]> = [
      [charge, { amountMinor: 99, currency: "INR" }, "AMOUNT"], [charge, { amountMinor: 10_000, currency: "INR" }, "AMOUNT"], [charge, { amountMinor: null, currency: "INR" }, "AMOUNT"], [charge, { amountMinor: 100, currency: "USD" }, "CURRENCY"], [charge, { amountMinor: 100, currency: null }, "CURRENCY"],
      [{ ...charge, status: "PAID", paidMinor: 100 }, inr, "TWICE"], [{ ...charge, status: "REFUNDED" }, inr, "TWICE"], [{ ...charge, status: "WAIVED" }, inr, "NOT_DUE"], [{ ...charge, status: "CANCELLED" }, inr, "NOT_DUE"], [{ ...charge, status: "PARTLY_PAID", paidMinor: 50 }, inr, "TWICE"],
    ];
    for (const [state, arrived, problem] of refused) expect(moneyFits(payment, state, arrived)).toEqual({ counts: false, problem });
  });
});

describe("refunds", () => {
  const second = { refundRule: "SECOND" as const, refundLimitMinor: 0 }, admins = { ...second, refundRule: "ADMINS" as const }, limit = { refundRule: "LIMIT" as const, refundLimitMinor: 500 };
  it("follow the workspace's rule", () => {
    expect(refundNeedsSecond(second, { totalMinor: 1, currency: "INR", askerIsAdmin: true })).toBe(true); expect(refundNeedsSecond(admins, { totalMinor: 1, currency: "INR", askerIsAdmin: true })).toBe(false); expect(refundNeedsSecond(admins, { totalMinor: 1, currency: "INR", askerIsAdmin: false })).toBe(true);
    expect(refundNeedsSecond(limit, { totalMinor: 500, currency: "INR", askerIsAdmin: false })).toBe(false); expect(refundNeedsSecond(limit, { totalMinor: 501, currency: "INR", askerIsAdmin: true })).toBe(true); expect(refundNeedsSecond(limit, { totalMinor: 1, currency: "USD", askerIsAdmin: true })).toBe(true);
  });
  it("are never decided by the person who asked, nor by somebody who isn't an admin", () => {
    const refund = { askedBy: "a", needsSecond: true };
    expect(mayDecideRefund(refund, { id: "a", isAdmin: true })).toBe(false); expect(mayDecideRefund(refund, { id: "b", isAdmin: false })).toBe(false); expect(mayDecideRefund(refund, { id: "b", isAdmin: true })).toBe(true);
  });
});

describe("settings", () => {
  const settings = { refundRule: "SECOND", receiptPrefix: "rct", invoicePrefix: "INV", creditPrefix: "CRN", refundPrefix: "RFN" };
  it("are checked", () => {
    expect(paymentSettingsSchema.parse(settings)).toMatchObject({ receiptPrefix: "RCT", gstin: null, address: { line1: null } });
    expect(problems({ ...settings, creditPrefix: "INV" }, paymentSettingsSchema)).toEqual(["invoicePrefix"]); expect(problems({ ...settings, gstin: gstin("29"), stateCode: "27" }, paymentSettingsSchema)).toEqual(["stateCode"]); expect(problems({ ...settings, refundRule: "LIMIT" }, paymentSettingsSchema)).toEqual(["refundLimitMinor"]);
    expect(problems({ ...settings, receiptPrefix: "LONG" }, paymentSettingsSchema)).toEqual(["receiptPrefix"]);
    const whole = paymentSettingsSchema.parse({ ...settings, legalName: "Example Private Limited", gstin: gstin("29"), stateCode: "29", address: { line1: "1 Example Road" } });
    expect(gstReady(whole)).toBe(true); expect(gstReady({ ...whole, gstin: null })).toBe(false);
  });
  it("take the payer's state from their GSTIN", () => { expect(payerSchema.parse({ gstin: gstin("27").toLowerCase(), state: "29" })).toMatchObject({ state: "27" }); expect(payerSchema.safeParse({ state: "ZZ" }).success).toBe(false); });
});
