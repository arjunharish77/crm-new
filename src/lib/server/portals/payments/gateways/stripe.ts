import { createHmac } from "node:crypto";
import { askJson, basic, facts, methodOf, parseJson, refundFacts, sameText, shortReason, str, upper, whole, type GatewayAdapter, type GatewayContext, type PaymentFacts, type RefundFacts } from "./types";

// Stripe, through Checkout Sessions on Stripe's own page. NOT TRIED WITH A REAL ACCOUNT.
//   create, status:  https://docs.stripe.com/api/checkout/sessions/create and /object
//   messages:        https://docs.stripe.com/webhooks/signature (t and v1; every other part of the header is ignored)
//   refunds:         https://docs.stripe.com/api/refunds/create
// Practice and real mode share one address; the key decides, and every message says which one it is.
const BASE = "https://api.stripe.com/v1";
const VERSION = "2026-12-16.endive";
const TOLERANCE_S = 300;
const reason = (body: any) => body?.error?.message;
const keyMode = (keys: Record<string, string>) => (keys.secretKey ?? "").split("_")[1];
const headers = (context: GatewayContext, more: Record<string, string> = {}) => ({ Authorization: basic(context.keys.secretKey), "Stripe-Version": VERSION, "Content-Type": "application/x-www-form-urlencoded", ...more });

function sessionFacts(session: any): PaymentFacts {
  const intent = session?.payment_intent, intentId = str(typeof intent === "object" ? intent?.id : intent);
  if (session?.payment_status === "paid") return facts("PAID", { amountMinor: whole(session.amount_total), currency: upper(session.currency), gatewayPaymentId: intentId, method: methodOf(intent?.latest_charge?.payment_method_details?.type) });
  return facts(session?.status === "expired" ? "EXPIRED" : session?.status === "complete" ? "PENDING" : "OPEN", { gatewayPaymentId: intentId });
}
const REFUND_STATE: Record<string, RefundFacts["state"]> = { succeeded: "DONE", failed: "FAILED", canceled: "FAILED", pending: "PROCESSING", requires_action: "PROCESSING" };
const refundOf = (refund: any) => refundFacts(REFUND_STATE[refund?.status] ?? "PROCESSING", { gatewayRefundId: str(refund?.id), failure: shortReason(refund?.failure_reason) });

export const stripe: GatewayAdapter = {
  provider: "STRIPE", currencies: "ALL", needs: [], expiryMinutes: 60, reusable: true,
  keyFields: [{ key: "secretKey", label: "Secret key", secret: true }, { key: "webhookSecret", label: "Webhook signing secret", secret: true, help: "Stripe shows it after you add the address below." }],
  messageSetup: "In Stripe open Developers, Webhooks, and add this address for checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed, checkout.session.expired, refund.updated and refund.failed.",
  async createOrder(context, input) {
    const form = new URLSearchParams({
      mode: "payment", client_reference_id: input.reference, success_url: input.returnUrl, cancel_url: input.returnUrl, expires_at: String(Math.floor(input.expiresAt.getTime() / 1000)),
      "line_items[0][quantity]": "1", "line_items[0][price_data][currency]": input.currency.toLowerCase(), "line_items[0][price_data][unit_amount]": String(input.amountMinor), "line_items[0][price_data][product_data][name]": input.description.slice(0, 250),
      "metadata[reference]": input.reference, "payment_intent_data[metadata][reference]": input.reference, "payment_intent_data[description]": input.description.slice(0, 250),
      ...(input.payer.email ? { customer_email: input.payer.email } : {}),
    });
    const { body } = await askJson(context, `${BASE}/checkout/sessions`, { method: "POST", headers: headers(context, { "Idempotency-Key": input.reference }), body: form.toString() }, reason);
    return { gatewayOrderId: str(body.id)!, url: String(body.url) };
  },
  async fetchStatus(context, payment) {
    if (!payment.gatewayOrderId) return facts("OPEN");
    const { body } = await askJson(context, `${BASE}/checkout/sessions/${encodeURIComponent(payment.gatewayOrderId)}?expand[]=payment_intent.latest_charge`, { headers: headers(context) }, reason);
    return sessionFacts(body);
  },
  async cancelOrder(context, payment) {
    if (payment.gatewayOrderId) await askJson(context, `${BASE}/checkout/sessions/${encodeURIComponent(payment.gatewayOrderId)}/expire`, { method: "POST", headers: headers(context) }, reason);
  },
  async startRefund(context, refund) {
    const form = new URLSearchParams({ payment_intent: refund.payment.gatewayPaymentId ?? "", amount: String(refund.amountMinor), "metadata[reference]": refund.reference });
    const { body } = await askJson(context, `${BASE}/refunds`, { method: "POST", headers: headers(context, { "Idempotency-Key": refund.reference }), body: form.toString() }, reason);
    return refundOf(body);
  },
  async fetchRefund(context, refund) {
    const { body } = await askJson(context, `${BASE}/refunds?limit=100&payment_intent=${encodeURIComponent(refund.payment.gatewayPaymentId ?? "")}`, { headers: headers(context) }, reason);
    const found = (Array.isArray(body?.data) ? body.data : []).find((entry: any) => entry?.metadata?.reference === refund.reference || (refund.gatewayRefundId && entry?.id === refund.gatewayRefundId));
    return found ? refundOf(found) : refundFacts("NONE");
  },
  wrongMode: (mode, keys) => (keyMode(keys) === mode.toLowerCase() ? null : `This isn't a key of Stripe's ${mode.toLowerCase()} mode.`),
  async checkKeys(context) {
    await askJson(context, `${BASE}/checkout/sessions?limit=1`, { headers: headers(context) }, reason);
    return null;
  },
  readMessage(keys, { raw, headers: sent, now }) {
    const parts = (sent.get("stripe-signature") ?? "").split(",").map((part) => part.trim().split("="));
    const time = parts.find(([name]) => name === "t")?.[1] ?? "";
    if (!/^\d{1,12}$/.test(time)) return null;
    const wanted = createHmac("sha256", keys.webhookSecret).update(`${time}.`).update(raw).digest("hex");
    if (!parts.some(([name, value]) => name === "v1" && sameText(value, wanted))) return null;
    const body = parseJson(raw);
    // A practice key's message can never count on a real connection, nor the other way round.
    if (!body?.id || typeof body.livemode !== "boolean" || keyMode(keys) !== (body.livemode ? "live" : "test")) return null;
    const object = body.data?.object ?? {}, type = str(body.type) ?? "unknown";
    const isSession = object.object === "checkout.session", isRefund = object.object === "refund";
    const payment = isSession ? (type === "checkout.session.async_payment_failed" ? facts("FAILED", { failure: "The bank didn't confirm the payment." }) : sessionFacts(object)) : null;
    return {
      dedupeKey: str(body.id)!, type, reference: isSession ? str(object.client_reference_id) : null, gatewayOrderId: isSession ? str(object.id) : null, payment,
      refund: isRefund ? { ...refundOf(object), reference: str(object.metadata?.reference), gatewayPaymentId: str(object.payment_intent), amountMinor: whole(object.amount) } : null,
      // Stripe signs every new delivery again, so an old time is a copy: ask Stripe itself.
      needsCheck: Math.abs(now.getTime() / 1000 - Number(time)) > TOLERANCE_S,
    };
  },
};
