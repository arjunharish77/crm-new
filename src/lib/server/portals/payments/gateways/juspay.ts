import { decimalToMinor, minorToDecimal } from "@/lib/portals/payments";
import { askJson, basic, facts, methodOf, parseJson, refundFacts, sameText, sha256, shortReason, str, upper, type GatewayAdapter, type GatewayContext, type PaymentFacts, type PaymentRef, type RefundFacts } from "./types";

// Juspay HyperCheckout, through its Session API and the payment page it links to. NOT TRIED WITH A REAL ACCOUNT.
//   create:    https://juspay.io/in/docs/hyper-checkout/web/base-sdk-integration/session
//   status:    https://juspay.io/in/docs/hyper-checkout/web/base-sdk-integration/order-status-api
//              https://juspay.io/in/docs/hyper-checkout/web/resources/transaction-status
//   messages:  https://juspay.io/in/docs/hyper-checkout/web/base-sdk-integration/webhooks
//   refunds:   https://juspay.io/in/docs/hyper-checkout/web/base-sdk-integration/refund-order-api
// Its messages carry a user name and a password, not a signature over the body. So a message only ever starts our own
// check with Juspay; what it says is never believed by itself. The address to come back to can't have "?…" in it:
// Juspay adds order_id, which is our own number.
const base = (context: GatewayContext) => (context.mode === "TEST" ? "https://sandbox.juspay.in" : "https://api.juspay.in");
const reason = (body: any) => body?.user_message ?? body?.error_message ?? body?.error_info?.user_message;
const headers = (context: GatewayContext, customerId: string, type = "application/json") => ({ Authorization: basic(context.keys.apiKey), "x-merchantid": context.keys.merchantId, "x-routing-id": customerId, "Content-Type": type });

const STATE: Record<string, PaymentFacts["state"]> = {
  NEW: "OPEN", STARTED: "PENDING", PENDING_VBV: "PENDING", AUTHORIZING: "PENDING", CHARGED: "PAID",
  // Somebody can try again on the same order, so a failed try doesn't close it; the end of its time does.
  AUTHENTICATION_FAILED: "FAILED", AUTHORIZATION_FAILED: "FAILED", JUSPAY_DECLINED: "FAILED", AUTO_REFUNDED: "FAILED",
};
function orderFacts(order: any): PaymentFacts {
  const state = STATE[String(order?.status ?? "").toUpperCase()] ?? "OPEN";
  if (state !== "PAID") return facts(state, { failure: state === "FAILED" ? shortReason(order?.bank_error_message ?? order?.payment_gateway_response?.resp_message) : null });
  return facts("PAID", { amountMinor: decimalToMinor(order.amount), currency: upper(order.currency), gatewayPaymentId: str(order.txn_id), method: methodOf(order.payment_method_type) });
}
const REFUND_STATE: Record<string, RefundFacts["state"]> = { SUCCESS: "DONE", FAILURE: "FAILED", PENDING: "PROCESSING", MANUAL_REVIEW: "PROCESSING" };
function refundIn(order: any, reference: string): RefundFacts {
  const found = (Array.isArray(order?.refunds) ? order.refunds : []).find((entry: any) => entry?.unique_request_id === reference);
  return found ? refundFacts(REFUND_STATE[String(found.status).toUpperCase()] ?? "PROCESSING", { gatewayRefundId: str(found.id) ?? str(found.ref), failure: shortReason(found.error_message) }) : refundFacts("NONE");
}
const readOrder = async (context: GatewayContext, payment: PaymentRef) =>
  (await askJson(context, `${base(context)}/orders/${encodeURIComponent(payment.reference)}`, { headers: headers(context, payment.customerId, "application/x-www-form-urlencoded") }, reason)).body;

export const juspay: GatewayAdapter = {
  provider: "JUSPAY", currencies: "ALL", needs: ["email", "phone"], expiryMinutes: 60, reusable: false,
  keyFields: [
    { key: "merchantId", label: "Merchant ID", secret: false }, { key: "clientId", label: "Payment page client ID", secret: false }, { key: "apiKey", label: "API key", secret: true },
    { key: "webhookUser", label: "Webhook user name", secret: false, help: "Make one up and type the same one at Juspay." }, { key: "webhookPassword", label: "Webhook password", secret: true, help: "Make one up, at least 16 characters, and type the same one at Juspay." },
  ],
  messageSetup: "In Juspay's dashboard open Payments, Settings, Webhooks, and add this address with the webhook user name and password. Switch on the order and refund events.",
  async createOrder(context, input) {
    const { body } = await askJson(context, `${base(context)}/session`, {
      method: "POST", headers: headers(context, input.payer.id),
      body: JSON.stringify({
        order_id: input.reference, amount: minorToDecimal(input.amountMinor), currency: input.currency, customer_id: input.payer.id, customer_email: input.payer.email ?? "", customer_phone: (input.payer.phone ?? "").replace(/\D/g, "").slice(-10),
        payment_page_client_id: context.keys.clientId, action: "paymentPage", return_url: input.returnUrl, description: input.description.replace(/[^\p{L}\p{N} .,()-]/gu, " ").slice(0, 250), metadata: { webhook_url: input.notifyUrl },
      }),
    }, reason);
    return { gatewayOrderId: str(body.id) ?? input.reference, url: String(body.payment_links?.web) };
  },
  async fetchStatus(context, payment) { return orderFacts(await readOrder(context, payment)); },
  async startRefund(context, refund) {
    const { body } = await askJson(context, `${base(context)}/orders/${encodeURIComponent(refund.payment.reference)}/refunds`, {
      method: "POST", headers: headers(context, refund.payment.customerId, "application/x-www-form-urlencoded"), body: new URLSearchParams({ unique_request_id: refund.reference, amount: minorToDecimal(refund.amountMinor) }).toString(),
    }, reason);
    const found = refundIn(body, refund.reference);
    return found.state === "NONE" ? refundFacts("PROCESSING") : found;
  },
  async fetchRefund(context, refund) { return refundIn(await readOrder(context, refund.payment), refund.reference); },
  async checkKeys(context) {
    // An order that can't exist: "not found" means that the keys were accepted.
    await askJson(context, `${base(context)}/orders/KEYCHECK0000`, { headers: headers(context, "KEYCHECK", "application/x-www-form-urlencoded") }, reason, [400, 404]);
    return null;
  },
  readMessage(keys, { raw, headers: sent }) {
    if (!keys.webhookUser || !keys.webhookPassword || !sameText(sent.get("authorization"), basic(keys.webhookUser, keys.webhookPassword))) return null;
    const body = parseJson(raw), order = body?.content?.order;
    if (!body) return null;
    const refund = Array.isArray(order?.refunds) ? order.refunds.at(-1) : null;
    const isRefund = /REFUND/.test(String(body.event_name ?? "")) && refund;
    return {
      dedupeKey: str(body.id) ?? sha256(raw), type: str(body.event_name) ?? "unknown", reference: str(order?.order_id), gatewayOrderId: str(order?.id), needsCheck: true,
      payment: order ? orderFacts(order) : null,
      refund: isRefund ? { ...refundIn(order, String(refund.unique_request_id)), reference: str(refund.unique_request_id), gatewayPaymentId: str(order.txn_id), amountMinor: decimalToMinor(refund.amount) } : null,
    };
  },
};
