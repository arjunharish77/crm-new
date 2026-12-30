import { execute, jsonbParam, queryOne, type Queryable } from "@/lib/db/query";
import { documentNumber, financialYear, GST_STATES, gstReady, splitTax, taxOfPayment, type PaymentSettings } from "@/lib/portals/payments";
import { newId, readSettings, type ChargeRow, type PaymentRow, type RefundRow } from "./common";

// Receipts, tax invoices and credit notes. Each is frozen when it is issued: the PDF is always drawn from the copy kept
// here, so it looks the same years later whatever changes in the settings. The number is taken in the same transaction
// as the money, so the series of a year has no gaps and no doubles.

export type DocumentKind = "RECEIPT" | "TAX_INVOICE" | "CREDIT_NOTE" | "REFUND_NOTE";
export type Party = { name: string; gstin: string | null; stateCode: string | null; state: string | null; address: string | null };
export type ReceiptSnapshot = {
  title: string; number: string; day: string; isTest: boolean; currency: string; portal: string; submission: string;
  seller: Party; buyer: Party; line: { name: string; sac: string | null }; gst: { rateBp: number; placeOfSupply: string | null } | null;
  amounts: { listMinor: number; discountMinor: number; taxableMinor: number; cgstMinor: number; sgstMinor: number; igstMinor: number; totalMinor: number; feeMinor: number; leftMinor: number };
  payment: { method: string | null; provider: string; reference: string; gatewayPaymentId: string | null; offlineReference: string | null }; against: string | null; reason: string | null; note: string | null;
};
export type ReceiptRow = { id: string; tenantId: string; chargeId: string; paymentId: string; kind: DocumentKind; number: string; currency: string; amountMinor: number; taxableMinor: number; cgstMinor: number; sgstMinor: number; igstMinor: number; snapshot: ReceiptSnapshot; issuedOn: string; isTest: boolean };

const TITLES: Record<DocumentKind, string> = { RECEIPT: "Receipt", TAX_INVOICE: "Tax invoice", CREDIT_NOTE: "Credit note", REFUND_NOTE: "Refund note" };
const prefixOf = (settings: PaymentSettings, kind: DocumentKind) => ({ RECEIPT: settings.receiptPrefix, TAX_INVOICE: settings.invoicePrefix, CREDIT_NOTE: settings.creditPrefix, REFUND_NOTE: settings.refundPrefix })[kind];

async function nextNumber(tx: Queryable, tenantId: string, settings: PaymentSettings, kind: DocumentKind, day: string, isTest: boolean) {
  const year = financialYear(day);
  const row = await queryOne<{ last: number }>(`insert into "PortalNumberSeries" as n ("tenantId", kind, year, "isTest", last) values ($1, $2, $3, $4, 1) on conflict ("tenantId", kind, year, "isTest") do update set last = n.last + 1 returning last`, [tenantId, kind, year, isTest], tx);
  return documentNumber(prefixOf(settings, kind), year, row!.last, isTest);
}
async function names(tx: Queryable, charge: ChargeRow) {
  return (await queryOne<{ workspace: string; portal: string; number: number; person: string; email: string | null }>(
    `select t.name as workspace, p.name as portal, s.number, a.name as person, a.email from "PortalSubmission" s join "Portal" p on p."tenantId" = s."tenantId" and p.id = s."portalId" join "PortalAccount" a on a."tenantId" = s."tenantId" and a.id = s."accountId"
       join "Tenant" t on t.id = s."tenantId" where s."tenantId" = $1 and s.id = $2`, [charge.tenantId, charge.submissionId], tx))!;
}
const addressText = (address: PaymentSettings["address"]) => [address.line1, address.line2, address.city, address.pincode].filter(Boolean).join(", ") || null;
const stateName = (code: string | null) => (code ? GST_STATES[code] ?? null : null);

async function issue(tx: Queryable, charge: ChargeRow, payment: PaymentRow, kind: DocumentKind, day: string, settings: PaymentSettings, build: (number: string) => Omit<ReceiptSnapshot, "title" | "number" | "day" | "isTest" | "currency">, link: { refundId?: string; againstId?: string | null } = {}) {
  const number = await nextNumber(tx, charge.tenantId, settings, kind, day, charge.isTest);
  const snapshot: ReceiptSnapshot = { title: TITLES[kind], number, day, isTest: charge.isTest, currency: charge.currency, ...build(number) };
  const { amounts } = snapshot, id = newId();
  await execute(
    `insert into "PortalReceipt" (id, "tenantId", "portalId", "submissionId", "accountId", "chargeId", "paymentId", "refundId", "againstId", "isTest", kind, number, currency, "amountMinor", "taxableMinor", "cgstMinor", "sgstMinor", "igstMinor", snapshot, "issuedOn")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20::date)`,
    [id, charge.tenantId, charge.portalId, charge.submissionId, charge.accountId, charge.id, payment.id, link.refundId ?? null, link.againstId ?? null, charge.isTest, kind, number, charge.currency, amounts.totalMinor, amounts.taxableMinor, amounts.cgstMinor, amounts.sgstMinor, amounts.igstMinor, jsonbParam(snapshot), day], tx);
  return { id, number };
}

/** For money that was counted for a fee: always a receipt, and with GST a tax invoice for the same amount. `before` is what was paid earlier. */
export async function issueForPayment(tx: Queryable, charge: ChargeRow, payment: PaymentRow, before: number, amountMinor: number, day: string): Promise<void> {
  const settings = await readSettings(charge.tenantId, tx), about = await names(tx, charge);
  const due = { taxMinor: charge.taxMinor, payableMinor: charge.payableMinor };
  const tax = charge.gstOn && gstReady(settings) ? taxOfPayment(due, before, amountMinor) : 0;
  const payerState = payment.payer?.state ?? null, split = splitTax(tax, settings.stateCode, payerState);
  const base = (withTax: boolean) => () => ({
    portal: about.portal, submission: String(about.number),
    seller: { name: settings.legalName ?? about.workspace, gstin: settings.gstin, stateCode: settings.stateCode, state: stateName(settings.stateCode), address: addressText(settings.address) },
    buyer: { name: payment.payer?.name || about.person || about.email || "—", gstin: payment.payer?.gstin ?? null, stateCode: payerState, state: stateName(payerState), address: payment.payer?.address ?? null },
    line: { name: charge.name, sac: withTax ? charge.sac : null }, gst: withTax ? { rateBp: charge.gstRateBp, placeOfSupply: stateName(payerState ?? settings.stateCode) } : null,
    amounts: { listMinor: charge.amountMinor, discountMinor: charge.discountMinor, taxableMinor: withTax ? amountMinor - tax : 0, ...(withTax ? split : { cgstMinor: 0, sgstMinor: 0, igstMinor: 0 }), totalMinor: amountMinor, feeMinor: charge.payableMinor - charge.waivedMinor, leftMinor: Math.max(0, charge.payableMinor - charge.waivedMinor - before - amountMinor) },
    payment: { method: payment.method, provider: payment.provider, reference: payment.reference, gatewayPaymentId: payment.gatewayPaymentId, offlineReference: payment.offlineReference }, against: null, reason: null, note: settings.receiptNote,
  });
  await issue(tx, charge, payment, "RECEIPT", day, settings, base(false));
  if (tax > 0) await issue(tx, charge, payment, "TAX_INVOICE", day, settings, base(true));
}
/** For money given back: a credit note against the tax invoice, else a refund note against the receipt. Money that never had a receipt gets none. */
export async function issueForRefund(tx: Queryable, charge: ChargeRow, payment: PaymentRow, refund: Pick<RefundRow, "id" | "amountMinor" | "reason">, refundedBefore: number, day: string): Promise<void> {
  const against = await queryOne<ReceiptRow>(
    `select id, kind, number, "amountMinor"::float8 as "amountMinor", "cgstMinor"::float8 as "cgstMinor", "sgstMinor"::float8 as "sgstMinor", "igstMinor"::float8 as "igstMinor", snapshot from "PortalReceipt"
      where "tenantId" = $1 and "paymentId" = $2 and kind in ('RECEIPT', 'TAX_INVOICE') order by (kind = 'TAX_INVOICE') desc limit 1`, [charge.tenantId, payment.id], tx);
  if (!against) return;
  const settings = await readSettings(charge.tenantId, tx), withTax = against.kind === "TAX_INVOICE";
  const whole = against.cgstMinor + against.sgstMinor + against.igstMinor, tax = withTax ? taxOfPayment({ taxMinor: whole, payableMinor: against.amountMinor }, refundedBefore, refund.amountMinor) : 0;
  // The same kind of tax as on the invoice, whatever the settings say today.
  const split = against.igstMinor > 0 ? { cgstMinor: 0, sgstMinor: 0, igstMinor: tax } : splitTax(tax, null, null), from = against.snapshot;
  await issue(tx, charge, payment, withTax ? "CREDIT_NOTE" : "REFUND_NOTE", day, settings, () => ({
    portal: from.portal, submission: from.submission, seller: from.seller, buyer: from.buyer, line: from.line, gst: from.gst, payment: from.payment, against: against.number, reason: refund.reason, note: settings.receiptNote,
    amounts: { ...from.amounts, taxableMinor: withTax ? refund.amountMinor - tax : 0, ...split, totalMinor: refund.amountMinor, leftMinor: 0 },
  }), { refundId: refund.id, againstId: against.id });
}
const RECEIPT_COLS = `r.id, r."tenantId", r."chargeId", r."paymentId", r.kind, r.number, r.currency, r."amountMinor"::float8 as "amountMinor", r.snapshot, r."issuedOn"::text as "issuedOn", r."isTest"`;
export const findReceipt = (tenantId: string, id: string) => queryOne<ReceiptRow & { submissionId: string }>(`select ${RECEIPT_COLS}, r."submissionId" from "PortalReceipt" r where r."tenantId" = $1 and r.id = $2`, [tenantId, id]);
/** A receipt for the person who may see it: theirs, or one of a submission they filled in as a partner; and only of this portal and side. */
export const findOwnReceipt = (site: { tenantId: string; portalId: string; isTest: boolean }, accountId: string, id: string) =>
  queryOne<ReceiptRow>(`select ${RECEIPT_COLS} from "PortalReceipt" r join "PortalSubmission" s on s."tenantId" = r."tenantId" and s.id = r."submissionId" where r."tenantId" = $1 and r.id = $2 and r."portalId" = $3 and r."isTest" = $4 and (s."accountId" = $5 or s."partnerAccountId" = $5)`,
    [site.tenantId, id, site.portalId, site.isTest, accountId]);
