import { createHmac } from "node:crypto";
import { askJson, basic, facts, methodOf, parseJson, refundFacts, sameText, sha256, shortReason, str, upper, whole, type GatewayAdapter, type GatewayContext, type PaymentFacts, type RefundFacts } from "./types";

// Razorpay, through Payment Links (its own hosted page). NOT TRIED WITH A REAL ACCOUNT.
//   create, status, cancel: https://razorpay.com/docs/api/payments/payment-links/create-standard/
//   messages:               https://razorpay.com/docs/webhooks/payment-links/ and https://razorpay.com/docs/webhooks/validate-test/
//   refunds:                https://razorpay.com/docs/api/refunds/create-normal/
// Practice and real mode share one address; the key decides. So the key's own mode is compared with the connection's.
const BASE = "https://api.razorpay.com/v1";
const reason = (body: any) => body?.error?.description;
const headers = (context: GatewayContext, more: Record<string, string> = {}) => ({ Authorization: basic(context.keys.keyId, context.keys.keySecret), "Content-Type": "application/json", ...more });

const LINK_STATE: Record<string, PaymentFacts["state"]> = { created: "OPEN", partially_paid: "PAID", paid: "PAID", expired: "EXPIRED", cancelled: "EXPIRED" };
function linkFacts(link: any, payment?: any): PaymentFacts {
  const state = LINK_STATE[link?.status] ?? "OPEN";
  if (state !== "PAID") return facts(state);
  const paid = payment ?? (Array.isArray(link.payments) ? link.payments.find((entry: any) => entry?.status === "captured") : link.payments);
  return facts("PAID", { amountMinor: whole(link.amount_paid), currency: upper(link.currency), gatewayPaymentId: str(paid?.id ?? paid?.payment_id), method: methodOf(paid?.method) });
}
const REFUND_STATE: Record<string, RefundFacts["state"]> = { pending: "PROCESSING", processed: "DONE", failed: "FAILED" };
const refundOf = (refund: any) => refundFacts(REFUND_STATE[refund?.status] ?? "PROCESSING", { gatewayRefundId: str(refund?.id) });

export const razorpay: GatewayAdapter = {
  provider: "RAZORPAY", currencies: "ALL", needs: [], expiryMinutes: 60, reusable: true,
  keyFields: [
    { key: "keyId", label: "Key ID", secret: false }, { key: "keySecret", label: "Key secret", secret: true },
    { key: "webhookSecret", label: "Webhook secret", secret: true, help: "Make one up, at least 16 characters, and type the same one at Razorpay." },
  ],
  messageSetup: "In Razorpay open Account & Settings, Webhooks, and add this address with your webhook secret. Tick payment_link.paid, payment_link.expired, payment_link.cancelled, refund.processed and refund.failed.",
  async createOrder(context, input) {
    const { body } = await askJson(context, `${BASE}/payment_links`, {
      method: "POST", headers: headers(context),
      body: JSON.stringify({
        amount: input.amountMinor, currency: input.currency, accept_partial: false, description: input.description.slice(0, 2048), reference_id: input.reference,
        expire_by: Math.floor(input.expiresAt.getTime() / 1000), reminder_enable: false, notify: { sms: false, email: false },
        customer: { name: input.payer.name, ...(input.payer.email ? { email: input.payer.email } : {}), ...(input.payer.phone ? { contact: input.payer.phone } : {}) },
        notes: { reference: input.reference }, callback_url: input.returnUrl, callback_method: "get",
      }),
    }, reason);
    return { gatewayOrderId: str(body.id)!, url: str(body.short_url)! };
  },
  async fetchStatus(context, payment) {
    if (!payment.gatewayOrderId) return facts("OPEN");
    const { body } = await askJson(context, `${BASE}/payment_links/${encodeURIComponent(payment.gatewayOrderId)}`, { headers: headers(context) }, reason);
    return linkFacts(body);
  },
  async cancelOrder(context, payment) {
    if (payment.gatewayOrderId) await askJson(context, `${BASE}/payment_links/${encodeURIComponent(payment.gatewayOrderId)}/cancel`, { method: "POST", headers: headers(context) }, reason);
  },
  async startRefund(context, refund) {
    const { body } = await askJson(context, `${BASE}/payments/${encodeURIComponent(refund.payment.gatewayPaymentId ?? "")}/refund`, {
      // The same key and the same body: Razorpay answers with the first refund instead of making a second.
      method: "POST", headers: headers(context, { "X-Refund-Idempotency": refund.reference }),
      body: JSON.stringify({ amount: refund.amountMinor, speed: "normal", receipt: refund.reference, notes: { reference: refund.reference } }),
    }, reason);
    return refundOf(body);
  },
  async fetchRefund(context, refund) {
    const { body } = await askJson(context, `${BASE}/payments/${encodeURIComponent(refund.payment.gatewayPaymentId ?? "")}/refunds?count=100`, { headers: headers(context) }, reason);
    const found = (Array.isArray(body?.items) ? body.items : []).find((entry: any) => entry?.receipt === refund.reference || entry?.notes?.reference === refund.reference || (refund.gatewayRefundId && entry?.id === refund.gatewayRefundId));
    return found ? refundOf(found) : refundFacts("NONE");
  },
  wrongMode: (mode, keys) => ((keys.keyId ?? "").split("_")[1] === mode.toLowerCase() ? null : `This Key ID isn't one of Razorpay's ${mode.toLowerCase()} mode.`),
  async checkKeys(context) {
    await askJson(context, `${BASE}/payments?count=1`, { headers: headers(context) }, reason);
    return null;
  },
  readMessage(keys, { raw, headers: sent }) {
    if (!sameText(sent.get("x-razorpay-signature"), createHmac("sha256", keys.webhookSecret).update(raw).digest("hex"))) return null;
    const body = parseJson(raw);
    if (!body) return null;
    const link = body.payload?.payment_link?.entity, payment = body.payload?.payment?.entity, refund = body.payload?.refund?.entity;
    const isRefund = typeof body.event === "string" && body.event.startsWith("refund.") && refund;
    return {
      dedupeKey: sha256(raw), type: str(body.event) ?? "unknown", reference: str(link?.reference_id), gatewayOrderId: str(link?.id), needsCheck: false,
      payment: link ? linkFacts(link, payment) : null,
      refund: isRefund ? { ...refundOf(refund), reference: str(refund.receipt) ?? str(refund.notes?.reference), gatewayPaymentId: str(refund.payment_id), amountMinor: whole(refund.amount), failure: shortReason(refund.error_description) } : null,
    };
  },
};
