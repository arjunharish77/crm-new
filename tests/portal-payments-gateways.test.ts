import { createHash, createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GATEWAYS, moneyFits, type Gateway } from "@/lib/portals/payments";
import { ADAPTERS, GatewayError, type GatewayCall, type GatewayContext, type OrderInput, type RefundRef } from "@/lib/server/portals/payments/gateways";

// The five gateways against made-up replies in the form their public documentation describes. No address outside this
// computer is ever called, and every key is made here at run time. None of this was tried with a real account.

const secret = () => randomUUID().replace(/-/g, "");
const KEYS: Record<Gateway, Record<string, string>> = {
  RAZORPAY: { keyId: ["rzp", "test", secret()].join("_"), keySecret: secret(), webhookSecret: secret() }, CASHFREE: { clientId: secret(), clientSecret: secret() }, PAYU: { key: secret().slice(0, 6), salt: secret() },
  STRIPE: { secretKey: ["sk", "test", secret()].join("_"), webhookSecret: secret() }, JUSPAY: { merchantId: "shop", clientId: "shop-page", apiKey: secret(), webhookUser: "crm", webhookPassword: secret() },
};
type Sent = { url: string; method: string; headers: Record<string, string>; body: string };
function gateway(provider: Gateway, answer: (sent: Sent) => { status?: number; body: unknown } | Error, mode: "TEST" | "LIVE" = "TEST") {
  const sent: Sent[] = [];
  const call: GatewayCall = async (url, init) => {
    const request = { url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body ?? "" };
    sent.push(request);
    const reply = answer(request);
    if (reply instanceof Error) throw reply;
    const status = reply.status ?? 200;
    return { status, ok: status < 300, text: typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body) };
  };
  const context: GatewayContext = { mode, keys: KEYS[provider], call };
  return { adapter: ADAPTERS[provider], context, sent };
}
const REF = "P23456789ABCDEFGHJKL";
const order: OrderInput = { reference: REF, amountMinor: 118_050, currency: "INR", description: "Application fee", payer: { id: "person1", name: "Test Person", email: "person@example.test", phone: "+919000000001" }, returnUrl: `https://apply.example.test/pay/return?ref=${REF}`, notifyUrl: "https://crm.example.test/hook", expiresAt: new Date("2026-12-30T12:00:00Z") };
const payment = { reference: REF, gatewayOrderId: "order_1", gatewayPaymentId: "pay_1", amountMinor: 118_050, currency: "INR", customerId: "person1" };
const refund: RefundRef = { reference: "R23456789ABCDEFGHJKL", gatewayRefundId: null, amountMinor: 50_025, currency: "INR", payment };
const sha512 = (text: string) => createHash("sha512").update(text).digest("hex");
const hmac = (key: string, text: string, as: "hex" | "base64" = "hex") => createHmac("sha256", key).update(text).digest(as);
const now = new Date("2026-12-30T10:00:00Z");
const read = (provider: Gateway, raw: string, headers: Record<string, string>, keys = KEYS[provider]) => ADAPTERS[provider].readMessage(keys, { raw: Buffer.from(raw), headers: new Headers(headers), now });

// One paid message of each gateway, signed the way it signs, with the amount left open.
const payuForm = (amount: string, status = "success", more: Record<string, string> = {}) => {
  const { key, salt } = KEYS.PAYU, form: Record<string, string> = { key, txnid: REF, amount, productinfo: "Application fee", firstname: "Test Person", email: "person@example.test", status, mihpayid: "4039", mode: "UPI", ...more };
  form.hash = sha512(`${form.additional_charges ? `${form.additional_charges}|` : ""}${salt}|${status}|||||||||||${form.email}|${form.firstname}|${form.productinfo}|${amount}|${REF}|${key}`);
  return form;
};
const PAID: Record<Gateway, (amountMinor: number, currency?: string) => { raw: string; headers: Record<string, string> }> = {
  RAZORPAY: (amount, currency = "INR") => {
    const raw = JSON.stringify({ event: "payment_link.paid", payload: { payment_link: { entity: { id: "order_1", reference_id: REF, amount, amount_paid: amount, currency, status: "paid" } }, payment: { entity: { id: "pay_1", amount, currency, method: "upi", status: "captured" } } } });
    return { raw, headers: { "x-razorpay-signature": hmac(KEYS.RAZORPAY.webhookSecret, raw) } };
  },
  CASHFREE: (amount, currency = "INR") => {
    const raw = JSON.stringify({ type: "PAYMENT_LINK_EVENT", data: { link_id: REF, link_status: "PAID", link_currency: currency, link_amount: String(amount / 100), link_amount_paid: String(amount / 100), order: { order_id: "CFPay_1", order_amount: String(amount / 100), transaction_status: "SUCCESS" } } }), time = String(now.getTime());
    return { raw, headers: { "x-webhook-timestamp": time, "x-webhook-signature": hmac(KEYS.CASHFREE.clientSecret, time + raw, "base64") } };
  },
  PAYU: (amount) => ({ raw: new URLSearchParams(payuForm((amount / 100).toFixed(2))).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } }),
  STRIPE: (amount, currency = "inr") => {
    const raw = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", livemode: false, data: { object: { object: "checkout.session", id: "order_1", client_reference_id: REF, status: "complete", payment_status: "paid", amount_total: amount, currency: currency.toLowerCase(), payment_intent: "pay_1" } } }), time = Math.floor(now.getTime() / 1000);
    return { raw, headers: { "stripe-signature": `t=${time},v0=other,v1=${hmac(KEYS.STRIPE.webhookSecret, `${time}.${raw}`)}` } };
  },
  JUSPAY: (amount, currency = "INR") => ({ raw: JSON.stringify({ id: "evt_1", event_name: "ORDER_SUCCEEDED", content: { order: { order_id: REF, id: "ordeh_1", status: "CHARGED", amount: amount / 100, currency, txn_id: "shop-1", payment_method_type: "CARD" } } }), headers: { authorization: `Basic ${Buffer.from(`crm:${KEYS.JUSPAY.webhookPassword}`).toString("base64")}` } }),
};

describe("a message from a gateway", () => {
  it.each(GATEWAYS)("%s: a real one is read, with its number and amount", (provider) => {
    const { raw, headers } = PAID[provider](118_050), message = read(provider, raw, headers)!;
    expect(message).toMatchObject({ reference: REF, payment: { state: "PAID", amountMinor: 118_050, currency: "INR" }, refund: null });
    expect(message.dedupeKey.length).toBeGreaterThan(4);
    expect(read(provider, raw, headers)!.dedupeKey).toBe(message.dedupeKey);
  });
  it.each(GATEWAYS)("%s: a forged one is nothing", (provider) => {
    const { raw, headers } = PAID[provider](118_050), name = Object.keys(headers).find((key) => key.includes("signature") || key === "authorization");
    const changed = raw.includes("1180.5") ? raw.replace("1180.5", "0001.5") : raw.replace("118050", "000150");
    // Another amount under the same signature. Juspay signs nothing, which is why it is never believed by itself.
    if (provider !== "JUSPAY") expect(read(provider, changed, headers)).toBeNull();
    if (name) {
      const { [name]: _gone, ...without } = headers;
      expect(read(provider, raw, without)).toBeNull(); expect(read(provider, raw, { ...headers, [name]: "" })).toBeNull(); expect(read(provider, raw, { ...headers, [name]: headers[name].slice(0, -2) + (headers[name].endsWith("00") ? "11" : "00") })).toBeNull();
    } else expect(read(provider, raw.replace(/hash=(.)/, (_, first) => `hash=${first === "0" ? "1" : "0"}`), headers)).toBeNull();
    // Signed with another workspace's keys.
    const other = Object.fromEntries(Object.entries(KEYS[provider]).map(([key, value]) => [key, key === "secretKey" ? value : secret()]));
    expect(read(provider, raw, headers, other)).toBeNull();
  });
  it.each(GATEWAYS)("%s: the wrong amount or currency never counts for the fee", (provider) => {
    const charge = { status: "DUE" as const, payableMinor: 118_050, paidMinor: 0, refundedMinor: 0, waivedMinor: 0, dueOn: null };
    const small = read(provider, PAID[provider](100).raw, PAID[provider](100).headers)!.payment!;
    expect(moneyFits(payment, charge, small)).toEqual({ counts: false, problem: "AMOUNT" });
    if (provider === "PAYU") return; // Rupees only.
    const foreign = PAID[provider](118_050, "USD");
    expect(moneyFits(payment, charge, read(provider, foreign.raw, foreign.headers)!.payment!)).toEqual({ counts: false, problem: "CURRENCY" });
  });
  it("is only believed at once when it is fresh and signed as a whole", () => {
    const needsCheck = (provider: Gateway) => read(provider, PAID[provider](100).raw, PAID[provider](100).headers)!.needsCheck;
    expect(GATEWAYS.filter(needsCheck)).toEqual(["PAYU", "JUSPAY"]);
    for (const provider of ["CASHFREE", "STRIPE"] as const) { const { raw, headers } = PAID[provider](100); expect(ADAPTERS[provider].readMessage(KEYS[provider], { raw: Buffer.from(raw), headers: new Headers(headers), now: new Date(now.getTime() + 3_600_000) })!.needsCheck).toBe(true); }
  });
  it("Stripe: a practice message never counts on a real connection", () => {
    const { raw, headers } = PAID.STRIPE(100);
    expect(read("STRIPE", raw, headers, { ...KEYS.STRIPE, secretKey: ["sk", "live", secret()].join("_") })).toBeNull();
    const time = Math.floor(now.getTime() / 1000);
    expect(read("STRIPE", raw, { "stripe-signature": `t=${time},v1=${"0".repeat(64)},v1=${hmac(KEYS.STRIPE.webhookSecret, `${time}.${raw}`)}` })).not.toBeNull();
    expect(read("STRIPE", raw, { "stripe-signature": `t=${time},v0=${hmac(KEYS.STRIPE.webhookSecret, `${time}.${raw}`)}` })).toBeNull();
  });
  it("Cashfree: both described ways of signing are taken, and the time is part of it", () => {
    const { raw } = PAID.CASHFREE(100), time = String(now.getTime()), signature = hmac(KEYS.CASHFREE.clientSecret, `${time}.${raw}`, "base64");
    expect(read("CASHFREE", raw, { "x-webhook-timestamp": time, "x-webhook-signature": signature })).not.toBeNull();
    expect(read("CASHFREE", raw, { "x-webhook-timestamp": String(now.getTime() + 1), "x-webhook-signature": signature })).toBeNull();
  });
  it("PayU: extra charges are part of the signature, money that is only held isn't paid, and JSON works too", () => {
    const form = payuForm("100.00", "success", { additional_charges: "5.00" }), as = (body: Record<string, string>) => read("PAYU", new URLSearchParams(body).toString(), {});
    expect(as(form)?.payment?.amountMinor).toBe(10_000);
    expect(as({ ...form, additional_charges: "0.00" })).toBeNull();
    expect(as(payuForm("100.00", "failure"))?.payment?.state).toBe("FAILED");
    expect(as({ ...payuForm("100.00"), unmappedstatus: "auth" })?.payment?.state).toBe("PENDING");
    expect(read("PAYU", JSON.stringify(payuForm("100.00")), { "content-type": "application/json" })?.payment?.state).toBe("PAID");
  });
  it("tells of refunds with our own number", () => {
    const razorpay = JSON.stringify({ event: "refund.processed", payload: { refund: { entity: { id: "rfnd_1", amount: 50_025, payment_id: "pay_1", receipt: refund.reference, status: "processed" } }, payment: { entity: { id: "pay_1" } } } });
    expect(read("RAZORPAY", razorpay, { "x-razorpay-signature": hmac(KEYS.RAZORPAY.webhookSecret, razorpay) })).toMatchObject({ payment: null, refund: { state: "DONE", reference: refund.reference, gatewayPaymentId: "pay_1", amountMinor: 50_025 } });
    const stripe = JSON.stringify({ id: "evt_2", type: "refund.failed", livemode: false, data: { object: { object: "refund", id: "re_1", amount: 50_025, payment_intent: "pay_1", status: "failed", metadata: { reference: refund.reference } } } }), time = Math.floor(now.getTime() / 1000);
    expect(read("STRIPE", stripe, { "stripe-signature": `t=${time},v1=${hmac(KEYS.STRIPE.webhookSecret, `${time}.${stripe}`)}` })).toMatchObject({ payment: null, refund: { state: "FAILED", reference: refund.reference } });
  });
  it.each(GATEWAYS)("%s: a body that isn't one of its messages breaks nothing", (provider) => { for (const raw of ["", "null", "[]", "{", "\u0000"]) expect(read(provider, raw, PAID[provider](100).headers)).toBeNull(); });
});

describe("making the payment page", () => {
  it.each([
    ["RAZORPAY", { id: "plink_1", short_url: "https://rzp.example.test/i/1" }], ["CASHFREE", { link_id: REF, link_url: "https://pay.example.test/1" }], ["STRIPE", { id: "cs_1", url: "https://checkout.example.test/1" }], ["JUSPAY", { id: "ordeh_1", payment_links: { web: "https://pay.example.test/2" } }],
  ] as Array<[Gateway, unknown]>)("%s: asks for exactly our amount, with our number, and sends no message to the person", async (provider, reply) => {
    const { adapter, context, sent } = gateway(provider, () => ({ body: reply })), page = await adapter.createOrder(context, order);
    expect(page.url).toMatch(/^https:/); expect(page.gatewayOrderId).toBeTruthy(); expect(sent).toHaveLength(1);
    const body = provider === "STRIPE" ? Object.fromEntries(new URLSearchParams(sent[0].body)) : JSON.parse(sent[0].body);
    if (provider === "RAZORPAY") expect(body).toMatchObject({ amount: 118_050, currency: "INR", accept_partial: false, reference_id: REF, callback_url: order.returnUrl, notify: { sms: false, email: false } });
    if (provider === "CASHFREE") expect(body).toMatchObject({ link_id: REF, link_amount: 1180.5, link_currency: "INR", link_partial_payments: false, link_notify: { send_sms: false, send_email: false }, link_meta: { return_url: order.returnUrl, notify_url: order.notifyUrl } });
    if (provider === "STRIPE") { expect(body).toMatchObject({ mode: "payment", client_reference_id: REF, "line_items[0][price_data][unit_amount]": "118050", "line_items[0][price_data][currency]": "inr" }); expect(sent[0].headers["Idempotency-Key"]).toBe(REF); }
    if (provider === "JUSPAY") expect(body).toMatchObject({ order_id: REF, amount: "1180.50", currency: "INR", action: "paymentPage" });
    // Practice keys only ever go to the practice address, where a gateway has two.
    expect(sent[0].url).toMatch(provider === "CASHFREE" || provider === "JUSPAY" ? /^https:\/\/sandbox\./ : /^https:\/\/api\./);
  });
  it("PayU: signs the form the browser sends, and the secret isn't in it", async () => {
    const { adapter, context, sent } = gateway("PAYU", () => new Error("not asked")), page = await adapter.createOrder(context, order), { key, salt } = KEYS.PAYU;
    expect(sent).toHaveLength(0); expect(page.url).toBe("https://test.payu.in/_payment");
    expect(page.fields).toMatchObject({ key, txnid: REF, amount: "1180.50", surl: order.returnUrl });
    expect(page.fields!.hash).toBe(sha512(`${key}|${REF}|1180.50|Application fee|Test Person|person@example.test|||||||||||${salt}`));
    expect(JSON.stringify(page)).not.toContain(salt);
    expect((await adapter.createOrder({ ...context, mode: "LIVE" }, order)).url).toBe("https://secure.payu.in/_payment");
  });
  it("tells a clear no from no answer, and never repeats a key", async () => {
    const failing = async (answer: Parameters<typeof gateway>[1]) => { const { adapter, context } = gateway("RAZORPAY", answer); return adapter.createOrder(context, order).then(() => null, (error) => error as GatewayError); };
    expect(await failing(() => ({ status: 400, body: { error: { description: "amount is too small" } } }))).toMatchObject({ kind: "REFUSED", message: "amount is too small" });
    expect(await failing(() => ({ status: 401, body: { error: { description: "no" } } }))).toMatchObject({ kind: "REFUSED", message: "The gateway refused the keys." });
    expect(await failing(() => ({ status: 502, body: "<html>" }))).toMatchObject({ kind: "UNREACHABLE" }); expect(await failing(() => new Error("socket"))).toMatchObject({ kind: "UNREACHABLE" }); expect(await failing(() => ({ body: "<html>" }))).toMatchObject({ kind: "UNREACHABLE" });
    expect((await failing(() => ({ status: 400, body: { error: { description: `bad ${KEYS.RAZORPAY.keySecret} here` } } })))!.message).toBe("bad … here");
  });
});

describe("our own question", () => {
  const ask = async (provider: Gateway, answer: Parameters<typeof gateway>[1]) => { const { adapter, context } = gateway(provider, answer); return adapter.fetchStatus(context, payment); };
  it("reads what became of a payment", async () => {
    expect(await ask("RAZORPAY", () => ({ body: { status: "paid", amount_paid: 118_050, currency: "INR", payments: [{ payment_id: "pay_1", method: "upi", status: "captured" }] } }))).toEqual({ state: "PAID", amountMinor: 118_050, currency: "INR", gatewayPaymentId: "pay_1", method: "UPI", failure: null });
    expect((await ask("RAZORPAY", () => ({ body: { status: "created" } }))).state).toBe("OPEN"); expect((await ask("RAZORPAY", () => ({ body: { status: "expired" } }))).state).toBe("EXPIRED");
    expect(await ask("CASHFREE", ({ url }) => ({ body: url.includes("/orders") ? [{ order_id: "CFPay_1", order_status: "PAID" }] : { link_status: "PAID", link_amount_paid: 1180.5, link_currency: "INR" } }))).toMatchObject({ state: "PAID", amountMinor: 118_050, gatewayPaymentId: "CFPay_1" });
    expect((await ask("CASHFREE", () => ({ body: { link_status: "ACTIVE" } }))).state).toBe("OPEN");
    expect(await ask("STRIPE", () => ({ body: { status: "complete", payment_status: "paid", amount_total: 118_050, currency: "inr", payment_intent: { id: "pi_1", latest_charge: { payment_method_details: { type: "card" } } } } }))).toEqual({ state: "PAID", amountMinor: 118_050, currency: "INR", gatewayPaymentId: "pi_1", method: "CARD", failure: null });
    expect((await ask("STRIPE", () => ({ body: { status: "complete", payment_status: "unpaid" } }))).state).toBe("PENDING"); expect((await ask("STRIPE", () => ({ body: { status: "expired", payment_status: "unpaid" } }))).state).toBe("EXPIRED");
    expect(await ask("JUSPAY", () => ({ body: { status: "CHARGED", amount: 1180.5, currency: "INR", txn_id: "shop-1", payment_method_type: "NB" } }))).toMatchObject({ state: "PAID", amountMinor: 118_050, method: "NETBANKING" });
    for (const [status, state] of [["NEW", "OPEN"], ["PENDING_VBV", "PENDING"], ["AUTHORIZATION_FAILED", "FAILED"], ["SOMETHING_NEW", "OPEN"]]) expect((await ask("JUSPAY", () => ({ body: { status } }))).state).toBe(state);
  });
  it("PayU: is signed, and knows held, failed and never tried", async () => {
    const { key, salt } = KEYS.PAYU, answer = (entry: unknown) => (sent: Sent) => { const form = new URLSearchParams(sent.body); expect(form.get("hash")).toBe(sha512(`${key}|verify_payment|${REF}|${salt}`)); return { body: { status: 1, transaction_details: { [REF]: entry } } }; };
    expect(await ask("PAYU", answer({ status: "success", unmappedstatus: "captured", transaction_amount: "1180.50", mihpayid: 4039, mode: "CC" }))).toEqual({ state: "PAID", amountMinor: 118_050, currency: "INR", gatewayPaymentId: "4039", method: "CARD", failure: null });
    expect((await ask("PAYU", answer({ status: "success", unmappedstatus: "auth", transaction_amount: "1180.50" }))).state).toBe("PENDING"); expect((await ask("PAYU", answer({ status: "failure" }))).state).toBe("FAILED"); expect((await ask("PAYU", answer({ status: "Not Found" }))).state).toBe("OPEN");
  });
});

describe("refunds", () => {
  const DONE: Record<Gateway, unknown> = { RAZORPAY: { id: "rfnd_1", status: "processed" }, CASHFREE: { cf_refund_id: "1", refund_status: "SUCCESS" }, PAYU: { status: 1, request_id: "77" }, STRIPE: { id: "re_1", status: "succeeded" }, JUSPAY: { refunds: [{ unique_request_id: refund.reference, status: "SUCCESS", id: "r1" }] } };
  it.each(GATEWAYS)("%s: a part goes back with our own number, so that a second one can't be made of it", async (provider) => {
    const { adapter, context, sent } = gateway(provider, () => ({ body: DONE[provider] })), facts = await adapter.startRefund(context, refund);
    expect(facts.state).toBe(provider === "PAYU" ? "PROCESSING" : "DONE"); expect(facts.gatewayRefundId).toBeTruthy();
    const all = `${decodeURIComponent(sent[0].body)} ${JSON.stringify(sent[0].headers)}`;
    expect(all).toContain(refund.reference); expect(all).toMatch(/50025|500\.25/);
  });
  it("are found again by our number, or not at all", async () => {
    const find = async (provider: Gateway, body: unknown, status = 200) => { const { adapter, context } = gateway(provider, () => ({ status, body })); return (await adapter.fetchRefund(context, refund)).state; };
    expect(await find("RAZORPAY", { items: [{ receipt: "other", status: "processed" }, { receipt: refund.reference, status: "failed" }] })).toBe("FAILED"); expect(await find("RAZORPAY", { items: [{ receipt: "other", status: "processed" }] })).toBe("NONE");
    expect(await find("CASHFREE", { refund_status: "ONHOLD" })).toBe("PROCESSING"); expect(await find("CASHFREE", { message: "not found" }, 404)).toBe("NONE");
    expect(await find("PAYU", { status: 1, transaction_details: { 4039: { 77: { token: refund.reference, status: "SUCCESS", request_id: "77" } } } })).toBe("DONE"); expect(await find("PAYU", { status: 0, msg: "no" })).toBe("NONE");
    expect(await find("STRIPE", { data: [{ metadata: { reference: refund.reference }, status: "pending" }] })).toBe("PROCESSING"); expect(await find("STRIPE", { data: [] })).toBe("NONE");
    expect(await find("JUSPAY", { refunds: [{ unique_request_id: refund.reference, status: "FAILURE" }] })).toBe("FAILED"); expect(await find("JUSPAY", {})).toBe("NONE");
  });
  it("PayU: a refund is looked up by PayU's own payment number, and says so", async () => {
    const { adapter, context, sent } = gateway("PAYU", () => ({ body: { status: 0, msg: "no" } }));
    await adapter.fetchRefund(context, refund);
    const form = new URLSearchParams(sent[0].body); expect([form.get("command"), form.get("var1"), form.get("var2")]).toEqual(["check_action_status", refund.payment.gatewayPaymentId, "payuid"]);
  });
  it("PayU: a token it already has is under way, any other no is a no", async () => {
    const start = (body: unknown) => { const { adapter, context } = gateway("PAYU", () => ({ body })); return adapter.startRefund(context, refund); };
    expect((await start({ status: 0, msg: "token already used or request pending" })).state).toBe("PROCESSING"); await expect(start({ status: 0, msg: "Refund amount is too large" })).rejects.toMatchObject({ kind: "REFUSED", message: "Refund amount is too large" });
  });
});

describe("checking the keys", () => {
  const check = (provider: Gateway, answer: Parameters<typeof gateway>[1], mode: "TEST" | "LIVE" = "TEST") => { const { adapter, context } = gateway(provider, answer, mode); return adapter.checkKeys(context); };
  it("a practice key can't be saved as a real one", async () => { for (const provider of ["RAZORPAY", "STRIPE"] as const) { expect(await check(provider, () => ({ body: {} }))).toBeNull(); expect(ADAPTERS[provider].wrongMode!("TEST", KEYS[provider])).toBeNull(); expect(ADAPTERS[provider].wrongMode!("LIVE", KEYS[provider])).toMatch(/live mode/); } });
  it("asks for something that isn't there, and refused keys are said", async () => {
    for (const provider of ["CASHFREE", "JUSPAY"] as const) { expect(await check(provider, () => ({ status: 404, body: {} }))).toBeNull(); await expect(check(provider, () => ({ status: 401, body: {} }))).rejects.toMatchObject({ message: "The gateway refused the keys." }); }
    expect(await check("PAYU", () => ({ body: { status: 0, transaction_details: {} } }))).toBeNull(); await expect(check("PAYU", () => ({ body: { status: 0, msg: "Invalid Hash." } }))).rejects.toMatchObject({ kind: "REFUSED" });
  });
  it("Juspay answers an unknown order with 400 or 404", async () => expect(await check("JUSPAY", () => ({ status: 400, body: {} }))).toBeNull());
});
