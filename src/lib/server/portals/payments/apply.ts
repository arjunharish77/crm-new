import { execute, jsonbParam, queryOne, type Queryable } from "@/lib/db/query";
import { formatMoney, moneyFits, outstanding, PROBLEM_LABELS, statusAfterPayment } from "@/lib/portals/payments";
import { PortalError } from "../errors";
import { closeOpenPayments } from "./charges";
import { changeOf, chargeNotFound, deliverSoon, inTransaction, lockCharge, lockPayment, newId, noteChange, refundCols, SYSTEM, today, writeLedger, type Actor, type ChargeRow, type PaymentRow, type RefundRow } from "./common";
import type { PaymentFacts, RefundFacts } from "./gateways";
import { issueForPayment, issueForRefund } from "./receipts";

// The only place where money is counted. What a gateway says comes in as facts (from its signed message or from our own
// question) and is written down in one transaction with the charge and the payment locked, so the same news twice, or two
// at the same moment, counts once.

export type MessageNote = { connectionId: string; dedupeKey: string; type: string; facts: Record<string, unknown> };
export type Applied = "DUPLICATE" | "NOTHING_NEW" | "COUNTED" | "REVIEW" | "CHECKING" | "FAILED" | "CLOSED";

/** False: this message was already dealt with. */
export async function noteMessage(tx: Queryable | undefined, tenantId: string, message: MessageNote, paymentId: string | null, result: string): Promise<boolean> {
  const row = await queryOne(`insert into "PortalGatewayMessage" (id, "tenantId", "connectionId", "dedupeKey", type, "paymentId", result, facts) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) on conflict ("connectionId", "dedupeKey") do nothing returning id`,
    [newId(), tenantId, message.connectionId, message.dedupeKey, message.type, paymentId, result, jsonbParam(message.facts)], tx);
  return !!row;
}

async function lockBoth(tx: Queryable, tenantId: string, paymentId: string) {
  const found = await queryOne<{ chargeId: string }>(`select "chargeId" from "PortalPayment" where "tenantId" = $1 and id = $2`, [tenantId, paymentId], tx);
  if (!found) throw chargeNotFound();
  return { charge: await lockCharge(tx, tenantId, found.chargeId), payment: await lockPayment(tx, tenantId, paymentId) };
}

export async function applyPayment(tenantId: string, paymentId: string, facts: PaymentFacts, message?: MessageNote): Promise<Applied> {
  const applied = await inTransaction(tenantId, async (tx): Promise<Applied> => {
    const { charge, payment } = await lockBoth(tx, tenantId, paymentId);
    const result = decide(payment, facts);
    if (message && !(await noteMessage(tx, tenantId, message, payment.id, result))) return "DUPLICATE";
    if (result === "COUNTED") return countMoney(tx, charge, payment, facts);
    if (result === "NOTHING_NEW") {
      if (facts.state === "PAID" && payment.receivedMinor !== null && ((!payment.gatewayPaymentId && facts.gatewayPaymentId) || (!payment.method && facts.method)))
        await execute(`update "PortalPayment" set "gatewayPaymentId" = coalesce("gatewayPaymentId", $3), method = coalesce(method, $4), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, payment.id, facts.gatewayPaymentId, facts.method], tx);
      return result;
    }
    const status = result === "CLOSED" ? "EXPIRED" : result;
    await execute(`update "PortalPayment" set status = $3, failure = coalesce($4, failure), "gatewayPaymentId" = coalesce("gatewayPaymentId", $5), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, payment.id, status, facts.failure, facts.gatewayPaymentId], tx);
    if (result === "FAILED") await noteChange(tx, changeOf("PAYMENT_FAILED", payment.id, charge, { paymentId: payment.id, amountMinor: payment.amountMinor, text: facts.failure }));
    return result;
  });
  if (applied !== "NOTHING_NEW" && applied !== "DUPLICATE") deliverSoon(tenantId);
  return applied;
}
/** What the news means for this payment. Money can still arrive after a page expired, failed or was cancelled; once it arrived nothing takes it away again but a refund. */
function decide(payment: PaymentRow, facts: PaymentFacts): Applied {
  if (payment.receivedMinor !== null) return "NOTHING_NEW";
  const waiting = ["CREATED", "OPEN", "CHECKING"].includes(payment.status);
  if (facts.state === "PAID") return facts.amountMinor === null ? (waiting && payment.status !== "CHECKING" ? "CHECKING" : "NOTHING_NEW") : "COUNTED";
  if (!waiting || facts.state === "OPEN") return "NOTHING_NEW";
  if (facts.state === "PENDING") return payment.status === "CHECKING" ? "NOTHING_NEW" : "CHECKING";
  return facts.state === "FAILED" ? "FAILED" : "CLOSED";
}
async function countMoney(tx: Queryable, charge: ChargeRow, payment: PaymentRow, facts: PaymentFacts): Promise<Applied> {
  const { tenantId } = payment, received = facts.amountMinor!, currency = facts.currency?.toUpperCase().slice(0, 10) ?? null, day = await today(tenantId, tx);
  const fit = moneyFits(payment, charge, facts), problem = fit.counts ? null : fit.problem;
  await execute(
    `update "PortalPayment" set status = $3, problem = $4, "receivedMinor" = $5, "receivedCurrency" = $6, "gatewayPaymentId" = coalesce($7, "gatewayPaymentId"), method = coalesce($8, method), failure = null, "paidAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`,
    [tenantId, payment.id, problem ? "REVIEW" : "PAID", problem, received, currency, facts.gatewayPaymentId, facts.method], tx);
  const arrived: PaymentRow = { ...payment, receivedMinor: received, receivedCurrency: currency, gatewayPaymentId: facts.gatewayPaymentId ?? payment.gatewayPaymentId, method: facts.method ?? payment.method };
  // The money is there whether it fits or not, so the books have it either way.
  if (received > 0) await writeLedger(tx, charge, { kind: "PAYMENT", amountMinor: received, currency: currency ?? charge.currency, payment: arrived, day, details: problem ? { problem } : {} });
  if (problem) {
    await noteChange(tx, changeOf("REVIEW", payment.id, charge, { paymentId: payment.id, amountMinor: received, currency, text: PROBLEM_LABELS[problem] }));
    return "REVIEW";
  }
  await putOnCharge(tx, charge, arrived, received, day);
  return "COUNTED";
}
/** Counts money for the fee: the paid sum, the receipt, and the news. The caller has locked the charge. */
export async function putOnCharge(tx: Queryable, charge: ChargeRow, payment: PaymentRow, amountMinor: number, day: string) {
  const paidMinor = charge.paidMinor + amountMinor, status = statusAfterPayment(charge, paidMinor);
  await execute(`update "PortalCharge" set "paidMinor" = $3, status = $4, "paidAt" = case when $4 = 'PAID' then now() else "paidAt" end, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [charge.tenantId, charge.id, paidMinor, status], tx);
  await issueForPayment(tx, charge, payment, charge.paidMinor, amountMinor, day);
  // Another page for the same fee may still be open, for an amount that isn't owed any more.
  await closeOpenPayments(tx, charge.tenantId, [charge.id]);
  await noteChange(tx, changeOf(status === "PAID" ? "PAID" : "PARTLY_PAID", payment.id, charge, { paymentId: payment.id, amountMinor }));
}

/** Staff decide that money which didn't fit is for this fee after all (a smaller amount, or a fee asked for again). */
export async function countReviewed(tenantId: string, paymentId: string, actor: Actor, check: (tx: Queryable, charge: ChargeRow) => Promise<void>) {
  await inTransaction(tenantId, async (tx) => {
    const { charge, payment } = await lockBoth(tx, tenantId, paymentId);
    await check(tx, charge);
    if (payment.status !== "REVIEW" || payment.receivedMinor === null) throw new PortalError("This payment is already dealt with.", 409);
    if (payment.receivedCurrency !== charge.currency) throw new PortalError("The money came in another currency, so it can't be counted for this fee. Give it back.", 409);
    if (await openRefund(tx, tenantId, paymentId) || payment.refundedMinor > 0) throw new PortalError("A refund was asked for on this payment. It can't be counted as well.", 409);
    const left = outstanding(charge);
    if (payment.receivedMinor > left) throw new PortalError(left ? `Only ${formatMoney(left, charge.currency)} is still open on this fee. Give the payment back.` : "Nothing is open on this fee. Give the payment back, or ask for the fee again first.", 409);
    const day = await today(tenantId, tx);
    await execute(`update "PortalPayment" set status = 'PAID', problem = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, paymentId], tx);
    await writeLedger(tx, charge, { kind: "COUNTED", amountMinor: payment.receivedMinor, payment, day, actor });
    await putOnCharge(tx, charge, payment, payment.receivedMinor, day);
  });
  deliverSoon(tenantId);
}

// ---- Refunds --------------------------------------------------------------------------------------------------
export const openRefund = (tx: Queryable, tenantId: string, paymentId: string) => queryOne(`select id from "PortalRefund" where "tenantId" = $1 and "paymentId" = $2 and status in ('WAITING', 'SENDING', 'PROCESSING') limit 1`, [tenantId, paymentId], tx);

export async function applyRefund(tenantId: string, refundId: string, facts: RefundFacts, options: { message?: MessageNote; actor?: Actor } = {}): Promise<Applied> {
  const applied = await inTransaction(tenantId, async (tx): Promise<Applied> => {
    const found = await queryOne<{ paymentId: string }>(`select "paymentId" from "PortalRefund" where "tenantId" = $1 and id = $2`, [tenantId, refundId], tx);
    if (!found) throw chargeNotFound();
    const { charge, payment } = await lockBoth(tx, tenantId, found.paymentId);
    const refund = (await queryOne<RefundRow>(`select ${refundCols()} from "PortalRefund" r where r."tenantId" = $1 and r.id = $2 for update`, [tenantId, refundId], tx))!;
    if (options.message && !(await noteMessage(tx, tenantId, options.message, payment.id, `REFUND_${facts.state}`))) return "DUPLICATE";
    const waiting = refund.status === "SENDING" || refund.status === "PROCESSING";
    if (facts.state === "FAILED" && refund.status === "DONE") {
      // The bank sent it back after the gateway had said it was done: the money is here again, and a person has to look at it.
      await refundCameBack(tx, charge, payment, refund, facts);
      await noteChange(tx, changeOf("REVIEW", `refund-back:${refund.id}`, charge, { paymentId: payment.id, refundId: refund.id, amountMinor: refund.amountMinor, currency: refund.currency, text: PROBLEM_LABELS.REFUND_FAILED }));
      return "REVIEW";
    }
    if (!waiting || facts.state === "NONE") return "NOTHING_NEW";
    if (facts.state === "PROCESSING") {
      await execute(`update "PortalRefund" set status = 'PROCESSING', "gatewayRefundId" = coalesce($3, "gatewayRefundId"), failure = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, refund.id, facts.gatewayRefundId], tx);
      return refund.status === "PROCESSING" ? "NOTHING_NEW" : "CHECKING";
    }
    if (facts.state === "FAILED") {
      await execute(`update "PortalRefund" set status = 'FAILED', "gatewayRefundId" = coalesce($3, "gatewayRefundId"), failure = $4, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, refund.id, facts.gatewayRefundId, facts.failure], tx);
      await noteChange(tx, changeOf("REVIEW", `refund:${refund.id}`, charge, { paymentId: payment.id, refundId: refund.id, amountMinor: refund.amountMinor, text: facts.failure ? `${PROBLEM_LABELS.REFUND_FAILED} ${facts.failure}` : PROBLEM_LABELS.REFUND_FAILED }));
      return "FAILED";
    }
    await finishRefund(tx, charge, payment, refund, facts.gatewayRefundId, options.actor ?? SYSTEM);
    return "COUNTED";
  });
  if (applied !== "NOTHING_NEW" && applied !== "DUPLICATE") deliverSoon(tenantId);
  return applied;
}
/** The money is back with the person: the books, the charge and the note. Rows are locked by the caller. */
export async function finishRefund(tx: Queryable, charge: ChargeRow, payment: PaymentRow, refund: RefundRow, gatewayRefundId: string | null, actor: Actor) {
  const { tenantId } = charge, day = await today(tenantId, tx), given = payment.refundedMinor + refund.amountMinor, counted = payment.status === "PAID";
  await execute(`update "PortalRefund" set status = 'DONE', "gatewayRefundId" = coalesce($3, "gatewayRefundId"), failure = null, "doneAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, refund.id, gatewayRefundId], tx);
  // Money that never belonged to the fee and is all back, or a refund that had come back and went through now: nothing left to look at.
  await execute(`update "PortalPayment" set "refundedMinor" = $3, problem = case when (status = 'REVIEW' and $3 >= "receivedMinor") or (status = 'PAID' and problem = 'REFUND_FAILED') then null else problem end, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, payment.id, given], tx);
  await writeLedger(tx, charge, { kind: "REFUND", amountMinor: -refund.amountMinor, currency: refund.currency, payment, refundId: refund.id, day, actor, details: { reason: refund.reason, method: refund.method } });
  if (counted) {
    const refundedMinor = charge.refundedMinor + refund.amountMinor;
    await execute(`update "PortalCharge" set "refundedMinor" = $3, status = case when $3 >= "paidMinor" then 'REFUNDED' else status end, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, charge.id, refundedMinor], tx);
    if (refundedMinor >= charge.paidMinor) await closeOpenPayments(tx, tenantId, [charge.id]);
    await issueForRefund(tx, charge, payment, refund, payment.refundedMinor, day);
  }
  await noteChange(tx, changeOf("REFUNDED", refund.id, charge, { paymentId: payment.id, refundId: refund.id, amountMinor: refund.amountMinor, currency: refund.currency }));
}
/** Everything finishRefund did is taken back, but for the note it issued: a paper that is out stays out, and the books say what happened. */
async function refundCameBack(tx: Queryable, charge: ChargeRow, payment: PaymentRow, refund: RefundRow, facts: RefundFacts) {
  const { tenantId } = charge, refundedMinor = Math.max(0, charge.refundedMinor - refund.amountMinor);
  await execute(`update "PortalRefund" set status = 'FAILED', "doneAt" = null, failure = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, refund.id, facts.failure ?? "The bank sent the money back."], tx);
  await execute(`update "PortalPayment" set "refundedMinor" = greatest(0, "refundedMinor" - $3), problem = 'REFUND_FAILED', "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, payment.id, refund.amountMinor], tx);
  await writeLedger(tx, charge, { kind: "REFUND_BACK", amountMinor: refund.amountMinor, currency: refund.currency, payment, refundId: refund.id, day: await today(tenantId, tx), actor: SYSTEM, details: { reason: refund.reason, failure: facts.failure } });
  if (payment.status === "PAID") await execute(`update "PortalCharge" set "refundedMinor" = $3, status = $4, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, charge.id, refundedMinor, charge.status === "REFUNDED" ? statusAfterPayment(charge, charge.paidMinor) : charge.status], tx);
}
/** The gateway tells of a refund that wasn't asked for here. */
export async function noteForeignRefund(tenantId: string, paymentId: string, message: MessageNote | null) {
  await inTransaction(tenantId, async (tx) => {
    const { charge, payment } = await lockBoth(tx, tenantId, paymentId);
    if (message && !(await noteMessage(tx, tenantId, message, payment.id, "REFUND_ELSEWHERE"))) return;
    await execute(`update "PortalPayment" set problem = 'REFUND_ELSEWHERE', "updatedAt" = now() where "tenantId" = $1 and id = $2 and problem is null`, [tenantId, payment.id], tx);
    await noteChange(tx, changeOf("REVIEW", `elsewhere:${payment.id}`, charge, { paymentId: payment.id, amountMinor: payment.receivedMinor, text: PROBLEM_LABELS.REFUND_ELSEWHERE }));
  });
  deliverSoon(tenantId);
}
