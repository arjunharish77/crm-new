import { createHmac } from "node:crypto";
import { decimalToMinor, minorToDecimal } from "@/lib/portals/payments";
import { askJson, facts, methodOf, parseJson, refundFacts, sameText, sha256, shortReason, str, upper, type GatewayAdapter, type GatewayContext, type PaymentFacts, type RefundFacts } from "./types";

// Cashfree Payments, through Payment Links (its own hosted page). NOT TRIED WITH A REAL ACCOUNT.
//   create, status:   https://www.cashfree.com/docs/api-reference/payments/latest/payment-links/create
//                     https://www.cashfree.com/docs/api-reference/payments/latest/payment-links/get-orders-for-a-payment-link
//   messages:         https://www.cashfree.com/docs/api-reference/payments/latest/payment-links/webhooks
//                     https://www.cashfree.com/docs/payments/online/webhooks/signature-verification
//   refunds:          https://www.cashfree.com/docs/api-reference/payments/latest/refunds/create
// Our own number is the link's id. A refund needs the order that was made when somebody paid the link.
const VERSION = "2026-01-01";
const base = (context: GatewayContext) => (context.mode === "TEST" ? "https://sandbox.cashfree.com/pg" : "https://api.cashfree.com/pg");
const reason = (body: any) => body?.message;
const headers = (context: GatewayContext) => ({ "x-client-id": context.keys.clientId, "x-client-secret": context.keys.clientSecret, "x-api-version": VERSION, "Content-Type": "application/json" });
const FRESH_MS = 10 * 60_000;

const LINK_STATE: Record<string, PaymentFacts["state"]> = { ACTIVE: "OPEN", PAID: "PAID", PARTIALLY_PAID: "PAID", EXPIRED: "EXPIRED", CANCELLED: "EXPIRED" };
const REFUND_STATE: Record<string, RefundFacts["state"]> = { SUCCESS: "DONE", PENDING: "PROCESSING", PENDING_APPROVAL: "PROCESSING", ONHOLD: "PROCESSING", CANCELLED: "FAILED", REJECTED: "FAILED", FAILED: "FAILED" };
const refundOf = (refund: any) => refundFacts(REFUND_STATE[refund?.refund_status] ?? "PROCESSING", { gatewayRefundId: str(refund?.cf_refund_id), failure: shortReason(refund?.status_description) });

export const cashfree: GatewayAdapter = {
  provider: "CASHFREE", currencies: "ALL", needs: ["phone"], expiryMinutes: 60, reusable: true,
  keyFields: [{ key: "clientId", label: "App ID (client ID)", secret: false }, { key: "clientSecret", label: "Secret key", secret: true, help: "Cashfree signs its messages with this same key." }],
  messageSetup: "Nothing to add at Cashfree: this address travels with every payment. If you use a webhook of your own there, tick the refund events for this address.",
  async createOrder(context, input) {
    const { body } = await askJson(context, `${base(context)}/links`, {
      method: "POST", headers: headers(context),
      body: JSON.stringify({
        link_id: input.reference, link_amount: Number(minorToDecimal(input.amountMinor)), link_currency: input.currency, link_purpose: input.description.slice(0, 500), link_partial_payments: false,
        link_expiry_time: input.expiresAt.toISOString(), link_notify: { send_sms: false, send_email: false }, link_auto_reminders: false,
        customer_details: { customer_phone: (input.payer.phone ?? "").replace(/\D/g, "").slice(-10), customer_name: input.payer.name, ...(input.payer.email ? { customer_email: input.payer.email } : {}) },
        link_meta: { return_url: input.returnUrl, notify_url: input.notifyUrl },
      }),
    }, reason);
    return { gatewayOrderId: str(body.link_id) ?? input.reference, url: str(body.link_url)! };
  },
  async fetchStatus(context, payment) {
    const link = `${base(context)}/links/${encodeURIComponent(payment.reference)}`;
    const { body } = await askJson(context, link, { headers: headers(context) }, reason);
    const state = LINK_STATE[body.link_status] ?? "OPEN";
    if (state !== "PAID") return facts(state);
    const { body: orders } = await askJson(context, `${link}/orders?status=PAID`, { headers: headers(context) }, reason);
    const order = (Array.isArray(orders) ? orders : []).find((entry: any) => entry?.order_status === "PAID");
    return facts("PAID", { amountMinor: decimalToMinor(body.link_amount_paid), currency: upper(body.link_currency), gatewayPaymentId: str(order?.order_id) });
  },
  async cancelOrder(context, payment) {
    await askJson(context, `${base(context)}/links/${encodeURIComponent(payment.reference)}/cancel`, { method: "POST", headers: headers(context) }, reason);
  },
  async startRefund(context, refund) {
    const { body } = await askJson(context, `${base(context)}/orders/${encodeURIComponent(refund.payment.gatewayPaymentId ?? "")}/refunds`, {
      // Its own number for the refund is ours: a second one with it is refused.
      method: "POST", headers: headers(context), body: JSON.stringify({ refund_id: refund.reference, refund_amount: Number(minorToDecimal(refund.amountMinor)), refund_note: `Refund ${refund.reference}`, refund_speed: "STANDARD" }),
    }, reason);
    return refundOf(body);
  },
  async fetchRefund(context, refund) {
    const { status, body } = await askJson(context, `${base(context)}/orders/${encodeURIComponent(refund.payment.gatewayPaymentId ?? "")}/refunds/${encodeURIComponent(refund.reference)}`, { headers: headers(context) }, reason, [404]);
    return status === 404 ? refundFacts("NONE") : refundOf(body);
  },
  async checkKeys(context) {
    // A link that can't exist: "not found" means that the keys were accepted.
    await askJson(context, `${base(context)}/links/KEYCHECK0000`, { headers: headers(context) }, reason, [404]);
    return null;
  },
  readMessage(keys, { raw, headers: sent, now }) {
    const timestamp = sent.get("x-webhook-timestamp") ?? "";
    // The page describes both forms (with and without a dot between the time and the body); both need the secret key.
    const sign = (between: string) => createHmac("sha256", keys.clientSecret).update(timestamp + between).update(raw).digest("base64");
    const signature = sent.get("x-webhook-signature"), plain = sameText(signature, sign("")), dotted = sameText(signature, sign("."));
    if (!/^\d{10,16}$/.test(timestamp) || (!plain && !dotted)) return null;
    const body = parseJson(raw);
    if (!body) return null;
    const at = Number(timestamp) * (timestamp.length <= 10 ? 1000 : 1);
    const data = body.data ?? {}, refund = data.refund, isLink = typeof data.link_status === "string";
    const state = LINK_STATE[data.link_status] ?? "OPEN";
    return {
      dedupeKey: sha256(raw), type: str(body.type) ?? "unknown", reference: isLink ? str(data.link_id) : null, gatewayOrderId: isLink ? str(data.link_id) : null, needsCheck: Math.abs(now.getTime() - at) > FRESH_MS,
      payment: isLink ? facts(state, state === "PAID" ? { amountMinor: decimalToMinor(typeof data.link_amount_paid === "string" ? data.link_amount_paid : Number(data.link_amount_paid)), currency: upper(data.link_currency), gatewayPaymentId: str(data.order?.order_id), method: methodOf(data.order?.payment_method) } : {}) : null,
      refund: refund ? { ...refundOf(refund), reference: str(refund.refund_id), gatewayPaymentId: str(refund.order_id), amountMinor: decimalToMinor(Number(refund.refund_amount)) } : null,
    };
  },
};
