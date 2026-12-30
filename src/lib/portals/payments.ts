import { z } from "zod";
import type { SiteCharge } from "./site-types";

// The rules of portal payments, without a database or a gateway: amounts, discounts, GST, instalments, due days,
// states, numbers and wording. Every amount is a whole number in the smallest unit (paise), so nothing is ever
// rounded twice. Days are "2026-12-30" in the workspace's own time zone.

export const GATEWAYS = ["RAZORPAY", "CASHFREE", "PAYU", "STRIPE", "JUSPAY"] as const;
export type Gateway = (typeof GATEWAYS)[number];
export const isGateway = (value: unknown): value is Gateway => GATEWAYS.includes(value as Gateway);
export const GATEWAY_LABELS: Record<Gateway | "OFFLINE", string> = { RAZORPAY: "Razorpay", CASHFREE: "Cashfree", PAYU: "PayU", STRIPE: "Stripe", JUSPAY: "Juspay", OFFLINE: "Recorded by staff" };
export const OFFLINE_METHODS = ["CASH", "CHEQUE", "BANK_TRANSFER", "OTHER"] as const;
export const METHOD_LABELS: Record<string, string> = {
  CASH: "Cash", CHEQUE: "Cheque", BANK_TRANSFER: "Bank transfer", OTHER: "Other", CARD: "Card", UPI: "UPI", NETBANKING: "Net banking", WALLET: "Wallet", EMI: "EMI", PAY_LATER: "Pay later",
};
export const FEE_KINDS = ["APPLICATION", "REGISTRATION", "TOKEN", "INSTALMENT", "OTHER"] as const;
export const FEE_KIND_LABELS: Record<(typeof FEE_KINDS)[number], string> = { APPLICATION: "Application fee", REGISTRATION: "Registration fee", TOKEN: "Token amount", INSTALMENT: "Fee in instalments", OTHER: "Other" };
export const DUE_WHENS = ["BEFORE_START", "BEFORE_SUBMIT", "AFTER_SUBMIT", "AT_STAGE"] as const;
export type DueWhen = (typeof DUE_WHENS)[number];
/** The one choice made for a fee: when it is due, and for one due while the form is filled in, whether sending in waits for it. */
export const FEE_ORDERS = ["BEFORE_START", "NEEDED", "OPEN", "AFTER_SUBMIT", "AT_STAGE"] as const;
export type FeeOrder = (typeof FEE_ORDERS)[number];
export const FEE_ORDER_LABELS: Record<FeeOrder, string> = {
  BEFORE_START: "Before the form opens", NEEDED: "While they fill in the form, needed to send it in", OPEN: "While they fill in the form, not needed", AFTER_SUBMIT: "After it is sent in", AT_STAGE: "At a stage",
};
export const feeOrder = (fee: { dueWhen: DueWhen; neededToSubmit: boolean }): FeeOrder => (fee.dueWhen === "BEFORE_SUBMIT" ? (fee.neededToSubmit ? "NEEDED" : "OPEN") : fee.dueWhen);
export const ofOrder = (order: FeeOrder): { dueWhen: DueWhen; neededToSubmit: boolean } => (order === "NEEDED" || order === "OPEN" ? { dueWhen: "BEFORE_SUBMIT", neededToSubmit: order === "NEEDED" } : { dueWhen: order, neededToSubmit: order === "BEFORE_START" });
export const DISCOUNT_KINDS = ["DISCOUNT", "SCHOLARSHIP", "VOUCHER"] as const;
export const DISCOUNT_KIND_LABELS: Record<(typeof DISCOUNT_KINDS)[number], string> = { DISCOUNT: "Discount", SCHOLARSHIP: "Scholarship", VOUCHER: "Voucher" };
export type ChargeStatus = "DUE" | "PARTLY_PAID" | "PAID" | "WAIVED" | "CANCELLED" | "REFUNDED";
export type PaymentStatus = "CREATED" | "OPEN" | "CHECKING" | "PAID" | "FAILED" | "EXPIRED" | "CANCELLED" | "REVIEW";
export type RefundStatus = "WAITING" | "DECLINED" | "SENDING" | "PROCESSING" | "DONE" | "FAILED";
export type RefundRule = "SECOND" | "ADMINS" | "LIMIT";
export type Tone = "success" | "warning" | "danger" | "info" | "neutral";

export const CHARGE_STATE_LABELS: Record<SiteCharge["state"], { label: string; tone: Tone }> = {
  DUE: { label: "Open", tone: "info" }, LATE: { label: "Late", tone: "danger" }, PARTLY_PAID: { label: "Partly paid", tone: "warning" }, PAID: { label: "Paid", tone: "success" },
  WAIVED: { label: "Not needed", tone: "neutral" }, CANCELLED: { label: "Cancelled", tone: "neutral" }, REFUNDED: { label: "Refunded", tone: "neutral" }, CHECKING: { label: "Being checked", tone: "warning" },
};
export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, { label: string; tone: Tone }> = {
  CREATED: { label: "Starting", tone: "neutral" }, OPEN: { label: "Not finished", tone: "neutral" }, CHECKING: { label: "Being checked", tone: "warning" }, PAID: { label: "Paid", tone: "success" },
  FAILED: { label: "Failed", tone: "danger" }, EXPIRED: { label: "Expired", tone: "neutral" }, CANCELLED: { label: "Cancelled", tone: "neutral" }, REVIEW: { label: "Needs a look", tone: "danger" },
};
export const PROBLEM_LABELS: Record<string, string> = {
  AMOUNT: "The gateway received another amount than was asked for. It isn't counted for the fee.", CURRENCY: "The money came in another currency. It isn't counted for the fee.",
  TWICE: "This fee was already paid. The person paid twice; give this one back.", NOT_DUE: "This fee was waived or cancelled before the money came. Give it back, or count it.",
  REFUND_ELSEWHERE: "Money was given back at the gateway itself, not from here. Compare it with the gateway's own list.", REFUND_FAILED: "The gateway couldn't give the money back.",
};
export const REFUND_STATUS_LABELS: Record<RefundStatus, { label: string; tone: Tone }> = {
  WAITING: { label: "Waiting for approval", tone: "warning" }, DECLINED: { label: "Declined", tone: "neutral" }, SENDING: { label: "Being sent", tone: "info" }, PROCESSING: { label: "On its way", tone: "info" },
  DONE: { label: "Given back", tone: "success" }, FAILED: { label: "Failed", tone: "danger" },
};
export const REFUND_RULE_LABELS: Record<RefundRule, string> = { SECOND: "A second person always approves", ADMINS: "An admin decides alone", LIMIT: "Up to a limit alone, above it a second person" };

// ---- Money ----------------------------------------------------------------------------------------------------
/** Currencies with two decimals only, so "smallest unit" means the same everywhere. */
export const FEE_CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED", "SGD", "AUD", "CAD", "NZD", "MYR", "ZAR", "LKR", "NPR", "BDT"] as const;
export const MAX_AMOUNT_MINOR = 100_000_000_000;

export function formatMoney(minor: number, currency = "INR"): string {
  const whole = Math.round(minor);
  try {
    return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-GB", { style: "currency", currency, minimumFractionDigits: whole % 100 ? 2 : 0, maximumFractionDigits: 2 }).format(whole / 100);
  } catch {
    return `${currency} ${minorToDecimal(whole)}`;
  }
}
/** 10050 → "100.50", exactly; the form gateways ask for. */
export function minorToDecimal(minor: number): string {
  const whole = Math.abs(Math.round(minor));
  return `${minor < 0 ? "-" : ""}${Math.floor(whole / 100)}.${String(whole % 100).padStart(2, "0")}`;
}
/** "100.50", "1,00,000" or 100.5 → paise. Null for anything that isn't exactly an amount with at most two decimals. */
export function decimalToMinor(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const minor = Math.round(value * 100);
    // A number that isn't a whole count of paise (12.345) is refused, not rounded into something else.
    return Math.abs(value * 100 - minor) < 1e-4 * Math.max(1, Math.abs(value) / 1e6) && Number.isSafeInteger(minor) ? minor : null;
  }
  if (typeof value !== "string") return null;
  const match = /^(\d{1,13})(?:\.(\d{1,2})0*)?$/.exec(value.trim().replace(/,/g, ""));
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}
/** a × b ÷ c to the nearest whole, halves up. */
export function mulDiv(a: number, b: number, c: number): number {
  if (c <= 0) throw new Error("mulDiv needs a positive divisor");
  const divisor = BigInt(c);
  return Number((BigInt(a) * BigInt(b) * BigInt(2) + divisor) / (divisor * BigInt(2)));
}
export const percentOf = (amount: number, bp: number) => mulDiv(amount, bp, 10_000);
/** Shares of a total by weight that always add up to it exactly. */
export function splitByWeight(total: number, weights: number[]): number[] {
  const sum = weights.reduce((all, weight) => all + weight, 0);
  if (sum <= 0) return weights.map((_, index) => (index === 0 ? total : 0));
  let used = 0; let seen = 0;
  return weights.map((weight) => { seen += weight; const upTo = mulDiv(total, seen, sum); const share = upTo - used; used = upTo; return share; });
}

// ---- GST ------------------------------------------------------------------------------------------------------
// The tax of a fee is always an even number of paise. So CGST and SGST are exactly equal halves, and the person pays the
// same whether their state makes it CGST and SGST or IGST (at most one paisa from the unrounded tax).
const evenRound = (a: number, b: number, c: number) => 2 * mulDiv(a, b, 2 * c);

export type Money = { taxableMinor: number; taxMinor: number; payableMinor: number };
export type TaxRule = { gstOn: boolean; gstRateBp: number; priceIncludesTax: boolean };
export function moneyOf(charge: TaxRule & { amountMinor: number; discountMinor: number }): Money {
  const price = Math.max(0, charge.amountMinor - charge.discountMinor);
  if (!charge.gstOn || charge.gstRateBp <= 0 || price === 0) return { taxableMinor: price, taxMinor: 0, payableMinor: price };
  if (charge.priceIncludesTax) {
    const taxMinor = Math.min(price, evenRound(price, charge.gstRateBp, 10_000 + charge.gstRateBp));
    return { taxableMinor: price - taxMinor, taxMinor, payableMinor: price };
  }
  const taxMinor = evenRound(price, charge.gstRateBp, 10_000);
  return { taxableMinor: price, taxMinor, payableMinor: price + taxMinor };
}
/** The tax inside the first `paid` of what is payable. At the full amount it is exactly the whole tax. */
export const taxWithin = (charge: Pick<Money, "taxMinor" | "payableMinor">, paid: number) =>
  charge.payableMinor <= 0 || charge.taxMinor === 0 ? 0 : paid >= charge.payableMinor ? charge.taxMinor : evenRound(charge.taxMinor, paid, charge.payableMinor);
/** The tax of one payment that takes the paid sum from `before` to `before + amount`; the parts add up to the whole. */
export const taxOfPayment = (charge: Pick<Money, "taxMinor" | "payableMinor">, before: number, amount: number) => taxWithin(charge, before + amount) - taxWithin(charge, before);

export const GST_STATES: Record<string, string> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand", "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar",
  "11": "Sikkim", "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya", "18": "Assam", "19": "West Bengal", "20": "Jharkhand",
  "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra", "29": "Karnataka", "30": "Goa",
  "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman and Nicobar Islands", "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other territory", "96": "Outside India",
};
/** CGST and SGST in the same state, IGST across states. Without a state for the payer it is the workspace's own. */
export function splitTax(taxMinor: number, sellerState: string | null, payerState: string | null): { cgstMinor: number; sgstMinor: number; igstMinor: number } {
  if (taxMinor === 0) return { cgstMinor: 0, sgstMinor: 0, igstMinor: 0 };
  if (payerState && sellerState && payerState !== sellerState) return { cgstMinor: 0, sgstMinor: 0, igstMinor: taxMinor };
  const half = Math.floor(taxMinor / 2);
  return { cgstMinor: half, sgstMinor: taxMinor - half, igstMinor: 0 };
}
const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** The form of a GSTIN and its last character, which is worked out from the others. */
export function isGstin(value: string): boolean {
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(value) || !GST_STATES[value.slice(0, 2)]) return false;
  return value[14] === gstinCheck(value.slice(0, 14));
}
export function gstinCheck(first14: string): string {
  let sum = 0;
  for (let index = 0; index < 14; index += 1) {
    const product = GSTIN_CHARS.indexOf(first14[index]) * (index % 2 ? 2 : 1);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36];
}

// ---- Days and numbers -----------------------------------------------------------------------------------------
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const isDay = (value: unknown): value is string => typeof value === "string" && DAY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
export const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
export function dayIn(timeZone: string, at: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}
/** 1 April to 31 March: "2027-03-31" → "26-27". */
export function financialYear(day: string): string {
  const year = Number(day.slice(0, 4)) - (Number(day.slice(5, 7)) >= 4 ? 0 : 1);
  return `${String(year % 100).padStart(2, "0")}-${String((year + 1) % 100).padStart(2, "0")}`;
}
/** "INV/26-27/00001": at most 16 characters, as a tax invoice's number has to be. Test ones say so. */
export const documentNumber = (prefix: string, year: string, number: number, isTest = false) => `${isTest ? "TEST/" : ""}${prefix}/${year}/${String(number).padStart(5, "0")}`;

// ---- What a fee is for ----------------------------------------------------------------------------------------
export type Subjects = Record<string, string[]>;
export type Subject = Record<string, unknown>;
/** Every subject the fee names has to be one of the submission's; a fee that names nothing is for all. */
export function matchesSubjects(subjects: Subjects | null | undefined, subject: Subject | null | undefined): boolean {
  return Object.entries(subjects ?? {}).every(([key, ids]) => !Array.isArray(ids) || ids.length === 0 || ids.includes(String(subject?.[key] ?? "")));
}
export const matchesPortal = (own: string | null, portalId: string) => own === null || own === portalId;

export type Instalment = { name: string; amountMinor: number; dueDays: number };
export type FeeRule = TaxRule & { amountMinor: number; name: string; dueDays: number; instalments: Instalment[] };
export type ChargePart = { part: number; name: string; amountMinor: number; discountMinor: number; dueDays: number } & Money;
/** The charges one fee makes, with a discount on the whole fee shared out over them. */
export function chargeParts(fee: FeeRule, discountMinor = 0): ChargePart[] {
  const parts = fee.instalments.length
    ? fee.instalments.map((entry, index) => ({ part: index + 1, name: `${fee.name}: ${entry.name}`, amountMinor: entry.amountMinor, dueDays: entry.dueDays }))
    : [{ part: 0, name: fee.name, amountMinor: fee.amountMinor, dueDays: fee.dueDays }];
  const total = parts.reduce((sum, part) => sum + part.amountMinor, 0);
  const shares = splitByWeight(Math.min(discountMinor, total), parts.map((part) => part.amountMinor));
  return parts.map((part, index) => ({ ...part, discountMinor: shares[index], ...moneyOf({ ...fee, amountMinor: part.amountMinor, discountMinor: shares[index] }) }));
}

// ---- Discounts and vouchers -----------------------------------------------------------------------------------
export type DiscountRule = { percentBp: number | null; amountMinor: number | null; currency: string; maxAmountMinor: number | null; validFrom: string | null; validTo: string | null; maxUses: number | null; maxUsesPerPerson: number | null; feeIds: string[]; subjects: Subjects; portalId: string | null; isActive: boolean };
/** What it takes off an amount; never more than what is left of it. */
export function discountValue(rule: Pick<DiscountRule, "percentBp" | "amountMinor" | "maxAmountMinor">, listMinor: number, alreadyOff = 0): number {
  const value = rule.percentBp ? Math.min(percentOf(listMinor, rule.percentBp), rule.maxAmountMinor ?? Number.MAX_SAFE_INTEGER) : (rule.amountMinor ?? 0);
  return Math.max(0, Math.min(value, listMinor - alreadyOff));
}
export type DiscountRefusal = "OFF" | "NOT_YET" | "OVER" | "OTHER_FEE" | "OTHER_CURRENCY" | "USED_UP" | "USED_BY_YOU";
export function discountRefusal(rule: DiscountRule, on: { day: string; feeId: string; portalId: string; currency: string; subject: Subject; uses: number; usesByPerson: number }): DiscountRefusal | null {
  if (!rule.isActive) return "OFF";
  if (rule.validFrom && on.day < rule.validFrom) return "NOT_YET";
  if (rule.validTo && on.day > rule.validTo) return "OVER";
  if (!matchesPortal(rule.portalId, on.portalId) || (rule.feeIds.length && !rule.feeIds.includes(on.feeId)) || !matchesSubjects(rule.subjects, on.subject)) return "OTHER_FEE";
  if (!rule.percentBp && rule.currency !== on.currency) return "OTHER_CURRENCY";
  if (rule.maxUses !== null && on.uses >= rule.maxUses) return "USED_UP";
  if (rule.maxUsesPerPerson !== null && on.usesByPerson >= rule.maxUsesPerPerson) return "USED_BY_YOU";
  return null;
}
/** What the person reads. An unknown code and one that isn't theirs read the same, so codes can't be sounded out. */
export const VOUCHER_REFUSED: Record<DiscountRefusal | "UNKNOWN", string> = {
  UNKNOWN: "This code isn't valid for this fee.", OFF: "This code isn't valid for this fee.", OTHER_FEE: "This code isn't valid for this fee.", OTHER_CURRENCY: "This code isn't valid for this fee.", NOT_YET: "This code isn't valid for this fee.",
  OVER: "This code is no longer valid.", USED_UP: "This code has been used up.", USED_BY_YOU: "You have already used this code.",
};
export const cleanVoucherCode = (value: unknown) => (typeof value === "string" ? value.trim().toUpperCase().replace(/\s+/g, "") : "");

// ---- States ---------------------------------------------------------------------------------------------------
export type ChargeFacts = { status: ChargeStatus; payableMinor: number; paidMinor: number; refundedMinor: number; waivedMinor: number; dueOn: string | null };
/** What is still to pay. Money given back isn't asked for again. */
export const outstanding = (charge: ChargeFacts) => (charge.status === "DUE" || charge.status === "PARTLY_PAID" ? Math.max(0, charge.payableMinor - charge.paidMinor - charge.waivedMinor) : 0);
export function chargeState(charge: ChargeFacts, today: string, checking = false): SiteCharge["state"] {
  if (charge.status !== "DUE" && charge.status !== "PARTLY_PAID") return charge.status;
  if (checking) return "CHECKING";
  return charge.dueOn && charge.dueOn < today ? "LATE" : charge.status;
}
export function statusAfterPayment(charge: Pick<ChargeFacts, "payableMinor" | "waivedMinor">, paidMinor: number): ChargeStatus {
  return paidMinor >= charge.payableMinor - charge.waivedMinor ? "PAID" : paidMinor > 0 ? "PARTLY_PAID" : "DUE";
}
/** Settled: nobody is waiting for money. */
export const isSettled = (status: ChargeStatus) => status !== "DUE" && status !== "PARTLY_PAID";

export type Arrived = { amountMinor: number | null; currency: string | null };
export type Fit = { counts: true } | { counts: false; problem: "AMOUNT" | "CURRENCY" | "TWICE" | "NOT_DUE" };
/** Does money that arrived count for the fee? Only the exact amount asked for, in its currency, while it is still owed. */
export function moneyFits(payment: { amountMinor: number; currency: string }, charge: ChargeFacts, arrived: Arrived): Fit {
  if (!arrived.currency || arrived.currency.toUpperCase() !== payment.currency) return { counts: false, problem: "CURRENCY" };
  if (arrived.amountMinor !== payment.amountMinor) return { counts: false, problem: "AMOUNT" };
  if (charge.status === "PAID" || charge.status === "REFUNDED") return { counts: false, problem: "TWICE" };
  if (isSettled(charge.status)) return { counts: false, problem: "NOT_DUE" };
  return payment.amountMinor > outstanding(charge) ? { counts: false, problem: "TWICE" } : { counts: true };
}

// ---- Refunds --------------------------------------------------------------------------------------------------
/**
 * Does somebody else have to approve? `totalMinor` is this refund together with everything already given back or
 * asked for on the same payment, so one large refund can't be made of many small ones. The limit is in rupees: a
 * refund in another currency always needs a second person under it.
 */
export function refundNeedsSecond(rule: { refundRule: RefundRule; refundLimitMinor: number }, refund: { totalMinor: number; currency: string; askerIsAdmin: boolean }): boolean {
  if (rule.refundRule === "ADMINS") return !refund.askerIsAdmin;
  if (rule.refundRule === "LIMIT") return refund.currency !== "INR" || refund.totalMinor > rule.refundLimitMinor;
  return true;
}
/** The person who asked never decides; and only an admin does. */
export const mayDecideRefund = (refund: { askedBy: string; needsSecond: boolean }, person: { id: string; isAdmin: boolean }) => person.isAdmin && (!refund.needsSecond || refund.askedBy !== person.id);

// ---- What people type -----------------------------------------------------------------------------------------
const id = z.string().min(1).max(64);
const text = (max: number) => z.string().trim().max(max).transform((value) => value || null).nullish().transform((value) => value ?? null);
const day = z.string().refine(isDay, "Choose a date.").nullish().transform((value) => value ?? null);
const amount = z.number({ error: "Type an amount." }).int("Type an amount.").min(1, "Type an amount.").max(MAX_AMOUNT_MINOR, "This amount is too large.");
const subjects = z.record(z.string().regex(/^[a-zA-Z]{1,40}$/), z.array(id).max(500)).default({}).transform((value) => Object.fromEntries(Object.entries(value).filter(([, ids]) => ids.length)));
const currency = z.enum(FEE_CURRENCIES).default("INR");

export const feeInputSchema = z.strictObject({
  portalId: id.nullable(), kind: z.enum(FEE_KINDS), name: z.string().trim().min(1, "Give the fee a name.").max(120), description: text(1000), amountMinor: amount, currency,
  dueWhen: z.enum(DUE_WHENS), dueStageId: id.nullish().transform((value) => value ?? null), dueDays: z.number().int().min(0).max(730).default(0),
  neededToSubmit: z.boolean().default(false), holdStageId: id.nullish().transform((value) => value ?? null),
  instalments: z.array(z.strictObject({ name: z.string().trim().min(1, "Name every instalment.").max(60), amountMinor: amount, dueDays: z.number().int().min(0).max(1825) })).max(24).default([]),
  subjects, gstOn: z.boolean().default(false), gstRateBp: z.number().int().min(0).max(10_000).default(0), sac: z.string().regex(/^\d{4,8}$/, "A SAC has 4 to 8 digits.").nullish().transform((value) => value ?? null),
  priceIncludesTax: z.boolean().default(false), position: z.number().int().min(0).max(10_000).default(0), isActive: z.boolean().default(true),
}).superRefine((fee, context) => {
  const issue = (path: string, message: string) => context.addIssue({ code: "custom", path: [path], message });
  if (fee.dueWhen === "AT_STAGE" && !fee.dueStageId) issue("dueStageId", "Choose the stage.");
  if (fee.neededToSubmit && fee.dueWhen !== "BEFORE_SUBMIT" && fee.dueWhen !== "BEFORE_START") issue("neededToSubmit", "Only a fee that is due before sending in can be needed for it.");
  if (fee.instalments.length === 1) issue("instalments", "Use at least two instalments, or none.");
  if (fee.instalments.length && fee.instalments.reduce((sum, part) => sum + part.amountMinor, 0) !== fee.amountMinor) issue("instalments", "The instalments have to add up to the fee.");
  if (fee.gstOn && fee.gstRateBp === 0) issue("gstRateBp", "Type the GST rate.");
  if (fee.gstOn && !fee.sac) issue("sac", "A tax invoice needs the SAC.");
  if (fee.gstOn && fee.currency !== "INR") issue("currency", "GST is for fees in rupees.");
  // A fee the form waits for is always needed to send it in, whatever was said about that.
}).transform((fee) => (fee.dueWhen === "BEFORE_START" ? { ...fee, neededToSubmit: true } : fee));
export type FeeInput = z.output<typeof feeInputSchema>;

export const discountInputSchema = z.strictObject({
  portalId: id.nullable(), kind: z.enum(DISCOUNT_KINDS), name: z.string().trim().min(1, "Give it a name.").max(120),
  code: z.string().nullish().transform((value) => cleanVoucherCode(value) || null).refine((value) => value === null || /^[A-Z0-9-]{3,40}$/.test(value), "Use 3 to 40 letters, digits or dashes."),
  isAutomatic: z.boolean().default(false), percentBp: z.number().int().min(1).max(10_000).nullable(), amountMinor: amount.nullable(), currency, maxAmountMinor: amount.nullish().transform((value) => value ?? null),
  validFrom: day, validTo: day, maxUses: z.number().int().min(1).max(1_000_000).nullish().transform((value) => value ?? null), maxUsesPerPerson: z.number().int().min(1).max(1000).nullish().transform((value) => value ?? null),
  feeIds: z.array(id).max(200).default([]), subjects, isActive: z.boolean().default(true),
}).superRefine((entry, context) => {
  const issue = (path: string, message: string) => context.addIssue({ code: "custom", path: [path], message });
  if ((entry.percentBp === null) === (entry.amountMinor === null)) issue("percentBp", "Type a percentage or an amount.");
  if (entry.kind === "VOUCHER" && !entry.code) issue("code", "Type the code people use.");
  if (entry.kind !== "VOUCHER" && entry.code) issue("code", "Only a voucher has a code.");
  if (entry.kind === "VOUCHER" && entry.isAutomatic) issue("isAutomatic", "A voucher is typed in by the person.");
  if (entry.validFrom && entry.validTo && entry.validTo < entry.validFrom) issue("validTo", "The last day is before the first.");
});
export type DiscountInput = z.output<typeof discountInputSchema>;

const prefix = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,3}$/, "Use 1 to 3 letters or digits.");
export const paymentSettingsSchema = z.strictObject({
  refundRule: z.enum(["SECOND", "ADMINS", "LIMIT"]), refundLimitMinor: z.number().int().min(0).max(MAX_AMOUNT_MINOR).default(0),
  legalName: text(200), gstin: z.string().nullish().transform((value) => value?.trim().toUpperCase() || null).refine((value) => value === null || isGstin(value), "This isn't a valid GSTIN."),
  stateCode: z.string().nullish().transform((value) => value || null).refine((value) => value === null || value in GST_STATES, "Choose the state."),
  address: z.strictObject({ line1: text(200), line2: text(200), city: text(100), pincode: text(12) }).prefault({}),
  receiptPrefix: prefix, invoicePrefix: prefix, creditPrefix: prefix, refundPrefix: prefix, receiptNote: text(500),
}).superRefine((value, context) => {
  if (new Set([value.receiptPrefix, value.invoicePrefix, value.creditPrefix, value.refundPrefix]).size < 4) context.addIssue({ code: "custom", path: ["invoicePrefix"], message: "Every kind of document needs its own prefix." });
  if (value.gstin && value.stateCode && value.gstin.slice(0, 2) !== value.stateCode) context.addIssue({ code: "custom", path: ["stateCode"], message: "The GSTIN belongs to another state." });
  if (value.refundRule === "LIMIT" && value.refundLimitMinor === 0) context.addIssue({ code: "custom", path: ["refundLimitMinor"], message: "Type the limit." });
});
export type PaymentSettings = z.output<typeof paymentSettingsSchema>;
/** A tax invoice needs all of it; without it a GST fee can't be switched on. */
export const gstReady = (settings: Pick<PaymentSettings, "legalName" | "gstin" | "stateCode" | "address">) => !!(settings.legalName && settings.gstin && settings.stateCode && settings.address.line1);

/** Who the receipt is for, as typed when paying. */
export const payerSchema = z.strictObject({
  name: text(200), state: z.string().nullish().transform((value) => value || null).refine((value) => value === null || value in GST_STATES, "Choose the state."),
  gstin: z.string().nullish().transform((value) => value?.trim().toUpperCase() || null).refine((value) => value === null || isGstin(value), "This isn't a valid GSTIN."), address: text(400),
}).transform((payer) => ({ ...payer, state: payer.gstin ? payer.gstin.slice(0, 2) : payer.state }));
export type Payer = z.output<typeof payerSchema>;

// ---- Wording --------------------------------------------------------------------------------------------------
export function feeWhen(fee: { dueWhen: DueWhen; dueDays: number; instalments: unknown[] }): string {
  const start = fee.dueWhen === "BEFORE_START" ? "Before the form opens" : fee.dueWhen === "BEFORE_SUBMIT" ? "Before you send it in" : fee.dueWhen === "AFTER_SUBMIT" ? "After you send it in" : "Later; we tell you when";
  return fee.instalments.length ? `${start}, in ${fee.instalments.length} parts` : fee.dueDays && fee.dueWhen !== "BEFORE_SUBMIT" && fee.dueWhen !== "BEFORE_START" ? `${start}, within ${fee.dueDays} ${fee.dueDays === 1 ? "day" : "days"}` : start;
}
/** What the person has to do, for the list of things to do. */
export function chargeTodoText(charge: Pick<SiteCharge, "name" | "state" | "payableMinor" | "paidMinor" | "currency">): string {
  return `Pay ${formatMoney(charge.payableMinor - charge.paidMinor, charge.currency)}: ${charge.name}${charge.state === "LATE" ? " (late)" : ""}`;
}
