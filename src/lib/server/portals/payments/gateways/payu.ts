import { createHash } from "node:crypto";
import { decimalToMinor, minorToDecimal } from "@/lib/portals/payments";
import { askJson, facts, GatewayError, methodOf, parseJson, refundFacts, sameText, sha256, shortReason, str, type GatewayAdapter, type GatewayContext, type PaymentFacts, type RefundFacts } from "./types";

// PayU India, through its hosted checkout: the browser sends a signed form to PayU. NOT TRIED WITH A REAL ACCOUNT.
//   form, coming back:   https://docs.payu.in/docs/payu-hosted-checkout-build-integration
//   signatures:          https://docs.payu.in/docs/generate-hash-payu-hosted
//   our own check:       https://docs.payu.in/reference/verify_payment_api
//   refunds:             https://docs.payu.in/reference/refund_transaction_api
//                        https://docs.payu.in/reference/check_action_status_api_with_request_id
// PayU's own payment number isn't part of what its message signs, so a message only ever starts our own check.
// Rupees only.
const pay = (context: GatewayContext) => (context.mode === "TEST" ? "https://test.payu.in/_payment" : "https://secure.payu.in/_payment");
const service = (context: GatewayContext) => `${context.mode === "TEST" ? "https://test.payu.in" : "https://info.payu.in"}/merchant/postservice.php?form=2`;
const sha512 = (value: string) => createHash("sha512").update(value, "utf8").digest("hex");
const plain = (value: string, max: number) => value.replace(/[^\p{L}\p{N} .,()/-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
const reason = (body: any) => body?.msg;

async function command(context: GatewayContext, name: string, values: string[]): Promise<any> {
  const { key, salt } = context.keys;
  const form = new URLSearchParams({ key, command: name, hash: sha512(`${key}|${name}|${values[0]}|${salt}`) });
  values.forEach((value, index) => form.set(`var${index + 1}`, value));
  const { body } = await askJson(context, service(context), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form.toString() }, reason);
  if (/invalid (hash|key|merchant)/i.test(String(body?.msg ?? ""))) throw new GatewayError("REFUSED", "The gateway refused the keys.", 401);
  return body;
}
function stateOf(status: unknown, unmapped: unknown): PaymentFacts["state"] {
  const word = String(status ?? "").toLowerCase();
  // "auth" is money held, not received.
  if (word === "success") return String(unmapped ?? "").toLowerCase() === "auth" ? "PENDING" : "PAID";
  return word === "pending" || word === "in progress" ? "PENDING" : word === "failure" || word === "failed" ? "FAILED" : "OPEN";
}
function refundState(status: unknown): RefundFacts["state"] {
  const word = String(status ?? "").toLowerCase();
  return word === "success" ? "DONE" : word === "failure" || word === "failed" ? "FAILED" : "PROCESSING";
}
/** The entries of a check, wherever the answer nests them. */
function findByToken(value: unknown, token: string, depth = 0): any {
  if (!value || typeof value !== "object" || depth > 5) return null;
  if ((value as any).token === token) return value;
  for (const entry of Object.values(value)) { const found = findByToken(entry, token, depth + 1); if (found) return found; }
  return null;
}
export function payuReply(keys: Record<string, string>, body: Record<string, string>): string[] {
  const get = (name: string) => body[name] ?? "";
  const end = `|||||${["udf5", "udf4", "udf3", "udf2", "udf1", "email", "firstname", "productinfo", "amount", "txnid", "key"].map((name) => `|${get(name)}`).join("")}`;
  const charges = get("additional_charges") || get("additionalCharges"), split = get("splitInfo");
  const start = `${charges ? `${charges}|` : ""}${keys.salt}|${get("status")}${split ? `|${split}` : ""}`;
  return [sha512(`${start}${end}`)];
}

export const payu: GatewayAdapter = {
  provider: "PAYU", currencies: ["INR"], needs: ["email", "phone"], expiryMinutes: 60, reusable: false, sendsForm: true,
  keyFields: [{ key: "key", label: "Merchant key", secret: false }, { key: "salt", label: "Salt", secret: true, help: "The merchant salt (version 1)." }],
  messageSetup: "In PayU open Developers, Webhooks, and add this address for successful, failed and pending payments.",
  async createOrder(context, input) {
    const { key, salt } = context.keys;
    const fields: Record<string, string> = {
      key, txnid: input.reference, amount: minorToDecimal(input.amountMinor), productinfo: plain(input.description, 100) || "Fee", firstname: plain(input.payer.name, 60) || "Payer", email: input.payer.email ?? "",
      phone: (input.payer.phone ?? "").replace(/\D/g, "").slice(-10), surl: input.returnUrl, furl: input.returnUrl,
    };
    fields.hash = sha512(`${[key, fields.txnid, fields.amount, fields.productinfo, fields.firstname, fields.email].join("|")}|||||||||||${salt}`);
    return { gatewayOrderId: input.reference, url: pay(context), fields };
  },
  async fetchStatus(context, payment) {
    const body = await command(context, "verify_payment", [payment.reference]);
    const found = body?.transaction_details?.[payment.reference];
    if (!found) return facts("OPEN");
    const state = stateOf(found.status, found.unmappedstatus);
    if (state !== "PAID") return facts(state, { failure: state === "FAILED" ? shortReason(found.error_Message ?? found.field9) : null });
    return facts("PAID", { amountMinor: decimalToMinor(String(found.transaction_amount ?? found.amt ?? "")), currency: "INR", gatewayPaymentId: str(found.mihpayid), method: methodOf(found.mode) });
  },
  async startRefund(context, refund) {
    // var2 is our own number: PayU refuses it a second time.
    const body = await command(context, "cancel_refund_transaction", [refund.payment.gatewayPaymentId ?? "", refund.reference, minorToDecimal(refund.amountMinor)]);
    if (Number(body?.status) === 1 || Number(body?.error_code) === 102) return refundFacts("PROCESSING", { gatewayRefundId: str(body.request_id) });
    if (/token already used|request pending/i.test(String(body?.msg ?? ""))) return refundFacts("PROCESSING");
    throw new GatewayError("REFUSED", shortReason(body?.msg) ?? "The gateway refused the refund.");
  },
  async fetchRefund(context, refund) {
    // Without "payuid" PayU takes the number for one of its own requests and finds nothing.
    const body = await command(context, "check_action_status", [refund.payment.gatewayPaymentId ?? "", "payuid"]);
    const found = findByToken(body?.transaction_details, refund.reference);
    return found ? refundFacts(refundState(found.status), { gatewayRefundId: str(found.request_id) }) : refundFacts("NONE");
  },
  async checkKeys(context) {
    await command(context, "verify_payment", ["KEYCHECK0000"]);
    return null;
  },
  readMessage(keys, { raw, headers }) {
    const isJson = (headers.get("content-type") ?? "").includes("json");
    const parsed = isJson ? parseJson(raw) : Object.fromEntries(new URLSearchParams(raw.toString("utf8")));
    if (!parsed) return null;
    const body = Object.fromEntries(Object.entries(parsed).map(([name, value]) => [name, value === null || value === undefined ? "" : String(value)]));
    if (body.key !== keys.key || !body.txnid || !payuReply(keys, body).some((hash) => sameText(body.hash?.toLowerCase(), hash))) return null;
    const state = stateOf(body.status, body.unmappedstatus);
    return {
      // Only signed parts make the key, so a copy with something else changed is still the same message.
      dedupeKey: sha256([body.txnid, body.status, body.amount, body.hash].join("|")), type: `payment.${body.status || "unknown"}`, reference: str(body.txnid), gatewayOrderId: str(body.txnid), needsCheck: true,
      payment: facts(state, state === "PAID" ? { amountMinor: decimalToMinor(body.amount), currency: "INR" } : {}), refund: null,
    };
  },
};
