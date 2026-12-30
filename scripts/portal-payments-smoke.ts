/**
 * Local-only real-database check of portal payments (docs/crm/PORTALS_PLAN.md, "Payments"): what is owed, paying through a
 * made-up gateway, messages that are forged, repeated, late or for another amount, two people at once, refunds and who
 * approves them, receipts and their numbers, the worker's round, reports, and that nobody sees anybody else's money.
 * No gateway is ever called: every answer is made here. Two temporary workspaces, removed afterwards.
 * Run: npx tsx scripts/portal-payments-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { withTransaction } from "../src/lib/db/transaction";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { gstinCheck } from "../src/lib/portals/payments";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { chargesForSubmission, chargeTodo, deliverPaymentChanges, ensureCharges, feesForPortal, onPaymentChanged, sweepPortalPayments, unpaidNeeded, type PaymentChange } from "../src/lib/server/portals/payments";
import { applyRefund } from "../src/lib/server/portals/payments/apply";
import * as catalog from "../src/lib/server/portals/payments/catalog";
import * as connections from "../src/lib/server/portals/payments/connections";
import * as desk from "../src/lib/server/portals/payments/desk";
import type { GatewayCall } from "../src/lib/server/portals/payments/gateways";
import * as lists from "../src/lib/server/portals/payments/lists";
import { paymentResult, receiveMessage } from "../src/lib/server/portals/payments/orders";
import { receiptPdf } from "../src/lib/server/portals/payments/receipt-pdf";
import { askRefund, decideRefund, sendRefund } from "../src/lib/server/portals/payments/refunds";
import * as files from "../src/lib/server/portals/payments/files";
import { staffReceipt } from "../src/lib/server/portals/payments/staff";
import { compareConnection } from "../src/lib/server/portals/payments/sweep";
import * as visitor from "../src/lib/server/portals/payments/visitor";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const secret = () => randomUUID().replace(/-/g, "");

/** A gateway in memory that answers like Razorpay's payment links. */
const links = new Map<string, any>(), refundsThere = new Map<string, any[]>();
let made = 0, silent = false, deaf = false, refundCalls = 0;
const gateway: GatewayCall = async (url, init) => {
  if (silent) throw new Error("no answer");
  const say = (body: unknown, status = 200) => ({ status, ok: status < 300, text: JSON.stringify(body) }), path = new URL(url).pathname.replace("/v1", ""), body = init.body ? JSON.parse(init.body) : null;
  if (path === "/payments") return say({ items: [] });
  if (path === "/payment_links") { made += 1; await new Promise((done) => setTimeout(done, 120)); const link = { id: `plink_${randomUUID().slice(0, 8)}`, short_url: `https://pay.example.test/${made}`, amount: body.amount, currency: body.currency, reference_id: body.reference_id, status: "created", amount_paid: 0, payments: [] as any[] }; links.set(link.id, link); return say(link); }
  const [, kind, id, what] = path.split("/");
  if (kind === "payment_links") { const link = links.get(id); if (what === "cancel") { if (link.status === "created") link.status = "cancelled"; return say(link); } return link ? say(link) : say({ error: { description: "unknown" } }, 400); }
  if (kind === "payments" && what === "refund") {
    refundCalls += 1;
    const all = refundsThere.get(id) ?? [], known = all.find((entry) => entry.receipt === body.receipt), refund = known ?? { id: `rfnd_${randomUUID().slice(0, 8)}`, amount: body.amount, receipt: body.receipt, payment_id: id, status: "processed" };
    if (!known) refundsThere.set(id, [...all, refund]);
    if (deaf) { deaf = false; throw new Error("the answer was lost"); }
    return say(refund);
  }
  if (kind === "payments" && what === "refunds") return say({ items: refundsThere.get(id) ?? [] });
  return say({}, 404);
};
/** Somebody pays on the gateway's page. */
const payThere = (link: any, amount = link.amount, currency = link.currency) => { Object.assign(link, { status: "paid", amount_paid: amount, currency, payments: [{ payment_id: `pay_${randomUUID().slice(0, 8)}`, method: "upi", status: "captured" }] }); return link; };

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => { assert.match(String(error?.message), pattern, label); return true; }, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `pp.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: `Aa1!${secret()}` });
  const one = await workspace("Portal payments"), two = await workspace("Portal payments other"), tenantId = one.tenantId;
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  connections.useGatewayTransport(gateway);
  const told: PaymentChange[] = [];
  onPaymentChanged.push((change) => { told.push(change); });
  const heard = async (event: string, tenant = tenantId) => { await deliverPaymentChanges(tenant); await new Promise((done) => setTimeout(done, 300)); return told.filter((change) => change.event === event && change.tenantId === tenant); };
  try {
    for (const id of [one.tenantId, two.tenantId]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'PORTALS', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), id]);
    const adminRole = (await q(`select "roleId" from "User" where id = $1`, [one.userId]))[0].roleId as string;
    const ids: Record<string, [tenant: string, id: string]> = { admin: [tenantId, one.userId], stranger: [two.tenantId, two.userId] };
    const person = async (key: string, roleId: string) => { ids[key] = [tenantId, randomUUID()]; await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, "updatedAt") values ($1,$2,$3,$4,$5,'x',now())`, [ids[key][1], tenantId, roleId, `${key}.${ids[key][1].slice(0, 8)}@smoke.invalid`, key]); };
    const role = async (permissions: object) => { const id = randomUUID(); await q(`insert into "Role" (id, "tenantId", name, permissions, "createdAt", "updatedAt") values ($1,$2,$3,$4,now(),now())`, [id, tenantId, `Role ${id.slice(0, 6)}`, JSON.stringify(permissions)]); return id; };
    await person("second", adminRole);
    await person("cashier", await role({ modules: { portals: "full", leads: "full" }, recordAccess: "ALL" }));
    await person("reader", await role({ modules: { portals: "read", leads: "read" }, recordAccess: "OWN" }));
    await person("veiled", await role({ modules: { portals: "full", leads: "full" }, recordAccess: "ALL", fieldPermissions: { leads: { name: "hidden", email: "hidden", phone: "hidden" } } }));
    await person("nobody", await role({ modules: { leads: "full" }, recordAccess: "ALL" }));
    const as = async <T>(key: string, work: (user: any) => Promise<T>): Promise<T> => { const [tenant, id] = ids[key], [{ roleId }] = await q(`select "roleId" from "User" where id = $1`, [id]); return runWithTenantContext({ tenantId: tenant, userId: id, roleId }, async () => work(await getCurrentUserById(id))); };

    // A portal with people, on live and on staging.
    const portal = async (tenant: string) => { const id = randomUUID(); await q(`insert into "Portal" (id, "tenantId", name, draft) values ($1, $2, 'Example portal', '{}')`, [id, tenant]); return id; };
    const portalId = await portal(tenantId), otherPortal = await portal(tenantId), foreignPortal = await portal(two.tenantId);
    await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain") values ($1, $2, $3, 'LIVE', $4, $5, 'CONNECTED', true)`, [randomUUID(), tenantId, portalId, `apply-${portalId.slice(0, 8)}.example.test`, secret()]);
    const site = (portalOf: string, tenant = tenantId, isTest = false) => ({ tenantId: tenant, portalId: portalOf, isTest, origin: "https://apply.example.test", portal: { id: portalOf, name: "Example portal" }, document: { site: { title: "Example portal" } } }) as any;
    const account = async (name: string, portalOf = portalId, tenant = tenantId, isTest = false) => { const id = randomUUID(); await q(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", name, email, phone) values ($1, $2, $3, $4, $5, $6, '+919000000001')`, [id, tenant, portalOf, isTest, name, `${id.slice(0, 8)}@smoke.invalid`]); return { site: site(portalOf, tenant, isTest), account: { id, name } as any }; };
    let number = 1000;
    const submission = async (who: { site: any; account: any }, subject: object = {}) => { const id = randomUUID(); await q(`insert into "PortalSubmission" (id, "tenantId", "portalId", "accountId", "isTest", number, "packKey", "formId", form, subject) values ($1, $2, $3, $4, $5, $6, 'request', 'form', '{}', $7)`, [id, who.site.tenantId, who.site.portalId, who.account.id, who.site.isTest, ++number, JSON.stringify(subject)]); return { id, tenantId: who.site.tenantId, portalId: who.site.portalId, accountId: who.account.id, isTest: who.site.isTest, subject: subject as any }; };
    const charge = (what: Parameters<typeof ensureCharges>[1], trigger: "START" | "SUBMIT" | "STAGE", stage?: string) => runWithTenantContext({ tenantId: what.tenantId, userId: null, roleId: null }, () => withTransaction({ id: "", tenantId: what.tenantId, roleId: null } as any, (tx) => ensureCharges(tx, what, trigger, stage)));
    const asSite = <T>(who: { site: any }, work: () => Promise<T>) => runWithTenantContext({ tenantId: who.site.tenantId, userId: null, roleId: null }, work);
    const row = async (id: string) => (await q(`select status, "paidMinor"::int as paid, "refundedMinor"::int as refunded, "payableMinor"::int as payable from "PortalCharge" where id = $1`, [id]))[0];
    const payments = (id: string) => q(`select id, status, problem, reference, "gatewayOrderId", "gatewayPaymentId", "receivedMinor"::int as received from "PortalPayment" where "chargeId" = $1 order by "createdAt"`, [id]);
    const asha = await account("Asha Demo"), ravi = await account("Ravi Demo"), tester = await account("Test Demo", portalId, tenantId, true), abroad = await account("Other Demo", foreignPortal, two.tenantId);

    // ---- What is owed
    const base = { portalId, kind: "APPLICATION", name: "Application fee", amountMinor: 100_000, dueWhen: "BEFORE_SUBMIT", neededToSubmit: true };
    const { id: feeId } = await as("cashier", (user) => catalog.createFee(user, base));
    await as("cashier", (user) => catalog.createFee(user, { ...base, name: "Only for programme one", amountMinor: 5000, neededToSubmit: false, subjects: { programId: ["one"] } }));
    await refused(as("reader", (user) => catalog.createFee(user, base)), /ACCESS_DENIED/, "somebody who may only look makes no fee");
    await refused(as("nobody", (user) => catalog.listFees(user, null)), /ACCESS_DENIED/, "a role without Portals sees nothing");
    await refused(as("cashier", (user) => catalog.createFee(user, { ...base, gstOn: true, gstRateBp: 1800, sac: "999293" })), /payment settings first/, "GST needs the workspace's details first");
    const first = await submission(asha, { programId: "one" });
    await Promise.all([charge(first, "START"), charge(first, "START"), charge(first, "START")]);
    equal((await chargesForSubmission(null, tenantId, first.id)).map((entry) => [entry.name, entry.payableMinor, entry.state, entry.needed, entry.canPay]), [["Application fee", 100_000, "DUE", true, true], ["Only for programme one", 5000, "DUE", false, true]], "each fee is owed once, however often it is asked");
    await charge({ ...first, subject: { programId: "two" } }, "START");
    equal((await chargesForSubmission(null, tenantId, first.id)).length, 1, "a fee for another choice goes away");
    await charge(first, "START");
    equal((await chargesForSubmission(null, tenantId, first.id)).length, 2, "and comes back with it");
    equal((await feesForPortal(tenantId, portalId, "two")).map((fee) => fee.name), ["Application fee"], "the table of fees follows the programme");
    equal([(await unpaidNeeded(tenantId, first.id, "SUBMIT")).length, (await chargeTodo(tenantId, [first.id])).get(first.id)?.length], [1, 2], "one is needed to send it in, two are to do");
    const main = (await chargesForSubmission(null, tenantId, first.id))[0].id, raviSub = await submission(ravi), testSub = await submission(tester);
    await charge(raviSub, "START"); await charge(testSub, "START");
    const raviCharge = (await chargesForSubmission(null, tenantId, raviSub.id))[0].id, testCharge = (await chargesForSubmission(null, tenantId, testSub.id))[0].id;

    // ---- No gateway yet, then one
    await refused(asSite(asha, () => visitor.payCharge(asha, main, {})), /isn't possible here yet/, "without a gateway nobody is sent anywhere");
    equal((await heard("NOT_CONFIGURED")).length, 1, "and staff are told");
    const keys = { keyId: ["rzp", "live", secret()].join("_"), keySecret: secret(), webhookSecret: secret() };
    await refused(as("cashier", (user) => connections.createConnection(user, { provider: "RAZORPAY", name: "Main", mode: "LIVE", keys })), /admin/, "only an admin connects a gateway");
    const connected = await as("admin", (user) => connections.createConnection(user, { provider: "RAZORPAY", name: "Main", mode: "LIVE", keys }));
    equal(connected.ok, true, "the keys are checked at once");
    const listed = JSON.stringify(await as("admin", (user) => connections.listConnections(user))), stored = JSON.stringify(await q(`select * from "PortalPaymentConnection" where id = $1`, [connected.id]));
    equal([keys.keySecret, keys.webhookSecret, keys.keyId].some((key) => listed.includes(key) || stored.includes(key)), false, "the keys are neither shown nor kept as they are");
    await refused(as("admin", (user) => connections.createConnection(user, { provider: "RAZORPAY", name: "Wrong", mode: "TEST", keys })), /test mode/, "a real key is never saved for practice");
    const token = (await q(`select "webhookToken" as token from "PortalPaymentConnection" where id = $1`, [connected.id]))[0].token as string;
    const message = async (link: any, options: { sign?: string; event?: string; extra?: object } = {}) => {
      const raw = Buffer.from(JSON.stringify({ event: options.event ?? "payment_link.paid", payload: { payment_link: { entity: { ...link, payments: undefined } }, payment: { entity: { id: link.payments[0]?.payment_id, method: "upi", status: "captured", amount: link.amount_paid, currency: link.currency } } }, ...options.extra }));
      return receiveMessage("RAZORPAY", token, raw, new Headers({ "x-razorpay-signature": createHmac("sha256", options.sign ?? keys.webhookSecret).update(raw).digest("hex") }));
    };
    const linkOf = async (chargeId: string) => links.get((await payments(chargeId)).at(-1)!.gatewayOrderId);

    // ---- Paying
    const before = made, clicks = await Promise.all([1, 2, 3, 4].map(() => asSite(asha, () => visitor.payCharge(asha, main, {}))));
    equal([new Set(clicks.map((click) => click.url)).size, made - before, (await payments(main)).length], [1, 1, 1], "four clicks at once lead to one payment page");
    await refused(asSite(asha, () => visitor.payCharge(asha, testCharge, {})), /doesn't exist/, "a live person can't pay a practice fee");
    await refused(asSite(ravi, () => visitor.payCharge(ravi, main, {})), /doesn't exist/, "nobody starts a payment for somebody else's fee");
    await refused(asSite(tester, () => visitor.payCharge(tester, testCharge, {})), /couldn't be opened|isn't possible/, "practice never goes to the real connection");
    const page = await linkOf(main);
    equal(page.amount, 100_000, "the amount is the server's");
    equal((await asSite(asha, () => paymentResult(asha.site, clicks[0].reference))).state, "OPEN", "coming back without paying proves nothing");
    payThere(page);
    equal((await message(page, { sign: secret() })).result, "REFUSED", "a forged message is refused");
    equal((await receiveMessage("RAZORPAY", secret(), Buffer.from("{}"), new Headers())).result, "REFUSED", "so is one to an unknown address");
    equal((await receiveMessage("STRIPE", token, Buffer.from("{}"), new Headers())).result, "REFUSED", "and one to another gateway's address");
    equal(await row(main), { status: "DUE", paid: 0, refunded: 0, payable: 100_000 }, "nothing was counted");
    const taken = await Promise.all([message(page), message(page), message(page), asSite(asha, () => paymentResult(asha.site, clicks[0].reference)), message(page, { extra: { again: 1 } })]);
    equal(taken.some((entry) => "what" in entry && entry.what === "COUNTED") || (await payments(main))[0].status === "PAID", true, "the money is counted");
    equal([await row(main), (await q(`select count(*)::int as n from "PortalPaymentLedger" where "chargeId" = $1 and kind = 'PAYMENT'`, [main]))[0].n, (await q(`select count(*)::int as n from "PortalReceipt" where "chargeId" = $1`, [main]))[0].n], [{ status: "PAID", paid: 100_000, refunded: 0, payable: 100_000 }, 1, 1], "once, with one receipt, though four messages and a return came together");
    equal((await heard("PAID")).length, 1, "and it is told once");
    equal((await unpaidNeeded(tenantId, first.id, "SUBMIT")).length, 0, "it can be sent in now");
    await refused(asSite(asha, () => visitor.payCharge(asha, main, {})), /already paid/, "a paid fee isn't paid again");

    // ---- What doesn't fit
    await asSite(ravi, () => visitor.payCharge(ravi, raviCharge, {}));
    const short = payThere(await linkOf(raviCharge), 100);
    equal((await message(short) as any).what, "REVIEW", "another amount isn't counted");
    equal([(await row(raviCharge)).status, (await payments(raviCharge))[0].problem], ["DUE", "AMOUNT"], "the fee stays open and the payment needs a look");
    await asSite(ravi, () => visitor.payCharge(ravi, raviCharge, {}));
    const foreign = payThere(await linkOf(raviCharge), 100_000, "USD");
    await message(foreign);
    equal([(await row(raviCharge)).status, (await payments(raviCharge)).at(-1)!.problem], ["DUE", "CURRENCY"], "nor is another currency");
    // Late: the page is closed here, and the money comes all the same.
    await asSite(ravi, () => visitor.payCharge(ravi, raviCharge, {}));
    const late = await linkOf(raviCharge);
    await q(`update "PortalPayment" set status = 'EXPIRED', "expiresAt" = now() - interval '1 day' where "gatewayOrderId" = $1`, [late.id]);
    await asSite(ravi, () => visitor.payCharge(ravi, raviCharge, {}));
    const newer = await linkOf(raviCharge);
    equal(late.id !== newer.id, true, "a new page is made");
    equal((await message(payThere(late)) as any).what, "COUNTED", "a late message still counts");
    equal([(await row(raviCharge)).status, (await payments(raviCharge)).at(-1)!.status], ["PAID", "CANCELLED"], "and closes the newer page");
    equal((await message(payThere(newer)) as any).what, "REVIEW", "paid twice: the second one waits for a person");
    const twice = (await payments(raviCharge)).find((entry) => entry.gatewayOrderId === newer.id)!;
    equal([twice.problem, (await row(raviCharge)).paid], ["TWICE", 100_000], "and isn't counted for the fee");
    await refused(as("cashier", (user) => desk.countPayment(user, twice.id)), /Nothing is open/, "it can't be counted for a fee that is paid");

    // ---- Refunds
    const ask = (key: string, paymentId: string, amountMinor: number, more: object = {}) => as(key, (user) => askRefund(user, paymentId, { amountMinor, reason: "Paid twice", method: "GATEWAY", requestKey: randomUUID(), ...more }));
    await refused(ask("reader", twice.id, 100), /ACCESS_DENIED/, "looking isn't enough to ask for a refund");
    const same = randomUUID(), asked = await Promise.all([ask("admin", twice.id, 100_000, { requestKey: same }), ask("admin", twice.id, 100_000, { requestKey: same })]);
    equal([asked[0].id === asked[1].id, asked[0].status], [true, "WAITING"], "a double click asks once, and a second person has to approve");
    await refused(ask("cashier", twice.id, 1), /already given back or asked for/, "no more than what came in");
    await refused(as("admin", (user) => decideRefund(user, asked[0].id, { approve: true })), /You asked/, "never the person who asked");
    await refused(as("cashier", (user) => decideRefund(user, asked[0].id, { approve: true })), /admin/, "nor somebody who isn't an admin");
    await assert.rejects(q(`update "PortalRefund" set status = 'SENDING', "decidedBy" = "askedBy" where id = $1`, [asked[0].id]), /second_person/); checks++;
    const decided = await Promise.allSettled([as("second", (user) => decideRefund(user, asked[0].id, { approve: true })), as("second", (user) => decideRefund(user, asked[0].id, { approve: true }))]);
    equal([decided.filter((entry) => entry.status === "fulfilled").length, refundCalls], [1, 1], "two approvals at once send it once");
    equal([(await payments(raviCharge)).find((entry) => entry.id === twice.id)!.problem, (await row(raviCharge)).refunded, (await q(`select count(*)::int as n from "PortalReceipt" where "paymentId" = $1`, [twice.id]))[0].n], [null, 0, 0], "the extra money is back; the fee and its receipt aren't touched");
    const mainPayment = (await payments(main))[0].id;
    const part = await ask("admin", mainPayment, 30_000);
    deaf = true;
    equal((await as("second", (user) => decideRefund(user, part.id, { approve: true }))).status, "SENDING", "when the gateway's answer is lost nobody says it is done");
    await q(`update "PortalRefund" set "sentAt" = now() - interval '5 minutes' where id = $1`, [part.id]);
    await Promise.all([sendRefund(tenantId, part.id), sendRefund(tenantId, part.id)]);
    const thereId = (await payments(main))[0].gatewayPaymentId;
    equal([refundsThere.get(thereId)!.length, await row(main)], [1, { status: "PAID", paid: 100_000, refunded: 30_000, payable: 100_000 }], "it is looked up, not sent again");
    const both = await Promise.allSettled([ask("admin", mainPayment, 50_000), ask("second", mainPayment, 50_000)]);
    equal(both.filter((entry) => entry.status === "fulfilled").length, 1, "two refunds at once never come to more than was paid");
    const open = (both.find((entry) => entry.status === "fulfilled") as PromiseFulfilledResult<any>).value, asker = both[0].status === "fulfilled" ? "admin" : "second";
    await as(asker === "admin" ? "second" : "admin", (user) => decideRefund(user, open.id, { approve: false, note: "Not now" }));
    const settings = { refundRule: "LIMIT", refundLimitMinor: 20_000, receiptPrefix: "RCT", invoicePrefix: "INV", creditPrefix: "CRN", refundPrefix: "RFN" };
    await refused(as("cashier", (user) => catalog.savePaymentSettings(user, settings)), /admin/, "only an admin changes the rule");
    await as("admin", (user) => catalog.savePaymentSettings(user, settings));
    equal((await ask("cashier", mainPayment, 70_000)).status, "WAITING", "over the limit a second person is needed, together with what went back before");
    await as("admin", async (user) => decideRefund(user, (await lists.listRefunds(user, new URLSearchParams({ status: "WAITING" }))).refunds[0].id, { approve: true }));
    equal([(await row(main)).status, (await q(`select kind, number from "PortalReceipt" where "chargeId" = $1 order by "createdAt"`, [main])).map((entry) => entry.kind)], ["REFUNDED", ["RECEIPT", "REFUND_NOTE", "REFUND_NOTE"]], "all of it is back, each with its note");
    const elsewhere = Buffer.from(JSON.stringify({ event: "refund.processed", payload: { refund: { entity: { id: "rfnd_x", amount: 100, payment_id: (await payments(raviCharge)).find((entry) => entry.status === "PAID")!.gatewayPaymentId, status: "processed" } } } }));
    equal((await receiveMessage("RAZORPAY", token, elsewhere, new Headers({ "x-razorpay-signature": createHmac("sha256", keys.webhookSecret).update(elsewhere).digest("hex") })) as any).what, "REVIEW", "a refund made at the gateway itself is shown, not swallowed");

    // ---- GST, instalments, offline, waived, discounts
    const gstin = (state: string) => { const start = `${state}AAAAA0000A1Z`; return start + gstinCheck(start); };
    await as("admin", (user) => catalog.savePaymentSettings(user, { ...settings, refundRule: "ADMINS", legalName: "Example Private Limited", gstin: gstin("29"), stateCode: "29", address: { line1: "1 Example Road", city: "Bengaluru", pincode: "560001" } }));
    await refused(as("admin", (user) => catalog.savePaymentSettings(user, { ...settings, invoicePrefix: "RCT", receiptPrefix: "INV" })), /already used/, "a prefix never moves to another kind of document");
    await as("cashier", (user) => catalog.createFee(user, { ...base, name: "Course fee", amountMinor: 1_000_000, dueWhen: "AT_STAGE", dueStageId: "offer", neededToSubmit: false, holdStageId: "enrolled", gstOn: true, gstRateBp: 1800, sac: "999293", instalments: [{ name: "First", amountMinor: 400_000, dueDays: 0 }, { name: "Second", amountMinor: 600_000, dueDays: 30 }] }));
    await as("cashier", (user) => catalog.createDiscount(user, { portalId: null, kind: "SCHOLARSHIP", name: "Merit", percentBp: 1000, amountMinor: null, isAutomatic: true, subjects: { programId: ["one"] } }));
    await charge(first, "STAGE", "offer"); await charge(first, "STAGE", "offer");
    const parts = (await chargesForSubmission(null, tenantId, first.id)).filter((entry) => entry.name.startsWith("Course fee"));
    equal(parts.map((entry) => [entry.name, entry.discountMinor, entry.taxMinor, entry.payableMinor]), [["Course fee: First", 40_000, 64_800, 424_800], ["Course fee: Second", 60_000, 97_200, 637_200]], "a scholarship is shared over the instalments, then the tax is worked out");
    equal([(await unpaidNeeded(tenantId, first.id, "STAGE", "enrolled")).length, (await unpaidNeeded(tenantId, first.id, "STAGE", "other")).length], [1, 0], "the first instalment holds the next stage");
    const [partOne, partTwo] = parts, offline = (chargeId: string, amountMinor: number, more: object = {}) => as("cashier", (user) => desk.recordOffline(user, chargeId, { amountMinor, method: "CHEQUE", offlineReference: "000123", requestKey: randomUUID(), payer: { state: "27" }, ...more }));
    const key = randomUUID(), cash = await Promise.all([offline(partOne.id, 100_001, { requestKey: key }), offline(partOne.id, 100_001, { requestKey: key })]);
    equal([cash[0].paymentId === cash[1].paymentId, (await row(partOne.id)).status], [true, "PARTLY_PAID"], "a double click records a cheque once");
    const race = await Promise.allSettled([offline(partOne.id, 324_799), offline(partOne.id, 324_799)]);
    equal([race.filter((entry) => entry.status === "fulfilled").length, (await row(partOne.id)).paid], [1, 424_800], "two people recording at once don't take more than is open");
    const papers = await q(`select kind, number, "amountMinor"::int as amount, "taxableMinor"::int as taxable, "cgstMinor"::int as cgst, "igstMinor"::int as igst from "PortalReceipt" where "chargeId" = $1 and kind = 'TAX_INVOICE' order by number`, [partOne.id]);
    equal([papers.reduce((sum, paper) => sum + paper.igst, 0), papers.reduce((sum, paper) => sum + paper.amount, 0), papers.every((paper) => paper.cgst === 0 && paper.taxable + paper.igst === paper.amount)], [64_800, 424_800, true], "the parts' IGST comes to exactly the tax of the fee");
    const back = await ask("admin", cash[0].paymentId, 100_001, { method: "OFFLINE", offlineReference: "back" });
    const credit = (await q(`select kind, "igstMinor"::int as igst, "againstId" from "PortalReceipt" where "refundId" = $1`, [back.id]))[0], invoice = (await q(`select id, "igstMinor"::int as igst from "PortalReceipt" where "paymentId" = $1 and kind = 'TAX_INVOICE'`, [cash[0].paymentId]))[0];
    equal([back.status, credit.kind, credit.igst, credit.againstId], ["DONE", "CREDIT_NOTE", invoice.igst, invoice.id], "an admin alone gives it back when the rule says so, with a credit note against the invoice");
    await refused(as("cashier", (user) => desk.waiveCharge(user, partOne.id, { note: "Hardship" })), /Nothing is open/, "a paid fee isn't waived");
    await as("cashier", (user) => desk.waiveCharge(user, partTwo.id, { note: "Hardship" }));
    equal((await chargesForSubmission(null, tenantId, first.id)).find((entry) => entry.id === partTwo.id)!.state, "WAIVED", "an open one is");
    await as("cashier", (user) => desk.askAgain(user, partTwo.id));
    await as("cashier", (user) => desk.moveDueDay(user, partTwo.id, { dueOn: "2020-01-31" }));
    equal((await chargesForSubmission(null, tenantId, first.id)).find((entry) => entry.id === partTwo.id)!.state, "LATE", "and can be asked for again");

    // ---- Vouchers
    await as("cashier", (user) => catalog.createDiscount(user, { portalId, kind: "VOUCHER", name: "Early", code: "EARLY50", percentBp: 5000, amountMinor: null, maxUses: 1, feeIds: [feeId] }));
    const mina = await account("Mina Demo"), noor = await account("Noor Demo"), minaSub = await submission(mina), noorSub = await submission(noor);
    await charge(minaSub, "START"); await charge(noorSub, "START");
    const minaCharge = (await chargesForSubmission(null, tenantId, minaSub.id))[0].id, noorCharge = (await chargesForSubmission(null, tenantId, noorSub.id))[0].id;
    await asSite(mina, () => visitor.payCharge(mina, minaCharge, {}));
    const uses = await Promise.allSettled([asSite(mina, () => visitor.applyVoucher(mina, minaCharge, { code: "early50" })), asSite(noor, () => visitor.applyVoucher(noor, noorCharge, { code: "EARLY50" }))]);
    equal(uses.filter((entry) => entry.status === "fulfilled").length, 1, "the last use of a voucher goes to one of two people");
    const [lucky, luckyCharge, other, otherCharge] = uses[0].status === "fulfilled" ? [mina, minaCharge, noor, noorCharge] as const : [noor, noorCharge, mina, minaCharge] as const;
    equal((await row(luckyCharge)).payable, 50_000, "and takes half off");
    await refused(asSite(lucky, () => visitor.applyVoucher(lucky, luckyCharge, { code: "EARLY50" })), /already used|used up/, "not twice");
    await refused(asSite(other, () => visitor.applyVoucher(other, luckyCharge, { code: "EARLY50" })), /doesn't exist/, "nor on somebody else's fee");
    let slowed = 0;
    for (let index = 0; index < 12; index += 1) await asSite(other, () => visitor.applyVoucher(other, otherCharge, { code: `GUESS${index}` })).catch((error) => { if (error.status === 429) slowed += 1; else assert.match(error.message, /isn't valid for this fee/); });
    equal(slowed > 0, true, "guessing codes is slowed down");
    await asSite(lucky, () => visitor.payCharge(lucky, luckyCharge, {}));
    equal((await linkOf(luckyCharge)).amount, 50_000, "the page asks for the new amount");

    // ---- A link for somebody who pays for them
    const link = await as("cashier", (user) => desk.createPaymentLink(user, otherCharge, {})), linkToken = link.url.split("/").at(-1)!;
    const view = await asSite(other, () => visitor.openPaymentLink(other.site, linkToken));
    equal([view.amountMinor, Object.keys(view).sort()], [100_000, ["amountMinor", "currency", "dueOn", "gst", "isPaid", "name", "portal"]], "it shows the fee and nobody's details");
    await refused(asSite(other, () => visitor.openPaymentLink(site(otherPortal), linkToken)), /isn't valid/, "only on its own portal");
    await refused(asSite(other, () => visitor.openPaymentLink(site(portalId, tenantId, true), linkToken)), /isn't valid/, "and its own side");
    await asSite(other, () => visitor.payByLink(other.site, linkToken, {}));

    // ---- The worker's round
    const missed = payThere(await linkOf(luckyCharge)), shown = await linkOf(otherCharge);
    await q(`update "PortalPayment" set "createdAt" = now() - interval '2 hours', "checkedAt" = null where "tenantId" = $1 and status = 'OPEN'`, [tenantId]);
    await q(`update "PortalPayment" set "expiresAt" = now() - interval '1 hour' where "chargeId" = $1 and status = 'OPEN'`, [otherCharge]);
    await Promise.all([sweepPortalPayments(), sweepPortalPayments()]);
    equal([(await row(luckyCharge)).status, (await payments(luckyCharge)).find((entry) => entry.status === "PAID")!.gatewayOrderId === missed.id, (await payments(otherCharge)).find((entry) => entry.gatewayOrderId === shown.id)!.status], ["PAID", true, "EXPIRED"], "a payment without a message is found, an old page is closed");
    await sweepPortalPayments();
    equal((await heard("LATE")).filter((change) => change.chargeId === partTwo.id).length, 1, "a late fee is told once");
    let fails = 1;
    const shaky = (change: PaymentChange) => { if (change.event === "WAIVED" && fails-- > 0) throw new Error("not now"); };
    onPaymentChanged.unshift(shaky);
    await as("cashier", (user) => desk.waiveCharge(user, partTwo.id, { note: "Hardship" }));
    await new Promise((done) => setTimeout(done, 300));
    const waiting = (await q(`select count(*)::int as n from "PortalPaymentChange" where "tenantId" = $1 and "deliveredAt" is null and change->>'event' = 'WAIVED'`, [tenantId]))[0].n;
    await q(`update "PortalPaymentChange" set "nextTryAt" = now() where "tenantId" = $1 and "deliveredAt" is null`, [tenantId]);
    await sweepPortalPayments();
    equal([waiting, (await q(`select count(*)::int as n from "PortalPaymentChange" where "tenantId" = $1 and "deliveredAt" is null`, [tenantId]))[0].n], [1, 0], "news that wasn't taken is told again");
    onPaymentChanged.splice(onPaymentChanged.indexOf(shaky), 1);

    // ---- A gateway that doesn't answer
    const crowd = await Promise.all(["Uma", "Vani", "Wasim", "Xavier", "Yash"].map(async (name) => { const who = await account(`${name} Demo`), sub = await submission(who); await charge(sub, "START"); const id = (await chargesForSubmission(null, tenantId, sub.id))[0].id; await asSite(who, () => visitor.payCharge(who, id, {})); return id; }));
    await q(`update "PortalPayment" set "createdAt" = now() - interval '2 hours', "expiresAt" = now() - interval '1 hour', "checkedAt" = null where "chargeId" = any($1::text[])`, [crowd]);
    const waitingOnes = async () => (await q(`select count(*) filter (where status = 'OPEN')::int as open, count(*) filter (where "checkedAt" is null)::int as unseen from "PortalPayment" where "chargeId" = any($1::text[])`, [crowd]))[0];
    silent = true;
    await sweepPortalPayments();
    equal(await waitingOnes(), { open: 2, unseen: 0 }, "after three questions without an answer the rest wait for the next round, and what is over is closed all the same");
    await q(`update "PortalPayment" set "checkedAt" = null where "chargeId" = any($1::text[])`, [crowd]);
    await sweepPortalPayments(); silent = false;
    equal((await waitingOnes()).open, 0, "so nothing stays open for ever");

    // ---- A refund that the bank sends back
    const kept = (await payments(raviCharge)).find((entry) => entry.status === "PAID")!, gone = await ask("admin", kept.id, 100_000);
    equal([gone.status, (await row(raviCharge)).status], ["DONE", "REFUNDED"], "all of it is given back");
    const returned = { state: "FAILED" as const, gatewayRefundId: null, failure: "The account is closed." };
    equal(await Promise.all([applyRefund(tenantId, gone.id, returned), applyRefund(tenantId, gone.id, returned)]).then((all) => all.sort()), ["NOTHING_NEW", "REVIEW"], "the bank's no counts once");
    equal([await row(raviCharge), (await payments(raviCharge)).find((entry) => entry.id === kept.id)!.problem], [{ status: "PAID", paid: 100_000, refunded: 0, payable: 100_000 }, "REFUND_FAILED"], "the money is here again and needs a look");
    equal((await ask("admin", kept.id, 100_000)).status, "DONE", "it can be given back once more");
    equal([(await row(raviCharge)).status, (await payments(raviCharge)).find((entry) => entry.id === kept.id)!.problem], ["REFUNDED", null], "and then nothing is left to look at");

    // ---- A payment whose number the gateway doesn't tell
    const nameless = await account("Zara Demo"), namelessSub = await submission(nameless); await charge(namelessSub, "START");
    const namelessCharge = (await chargesForSubmission(null, tenantId, namelessSub.id))[0].id;
    await asSite(nameless, () => visitor.payCharge(nameless, namelessCharge, {})); await message(payThere(await linkOf(namelessCharge)));
    (await linkOf(namelessCharge)).payments = [];
    await q(`update "PortalPayment" set "gatewayPaymentId" = null where "chargeId" = $1`, [namelessCharge]);
    const stuck = await ask("admin", (await payments(namelessCharge))[0].id, 100_000);
    await q(`update "PortalRefund" set "sentAt" = now() - interval '5 minutes' where id = $1`, [stuck.id]);
    await sendRefund(tenantId, stuck.id);
    equal([(await q(`select status, failure is not null as why from "PortalRefund" where id = $1`, [stuck.id]))[0], (await heard("REVIEW")).filter((change) => change.refundId === stuck.id).length], [{ status: "SENDING", why: true }, 1], "a refund that can't be sent says why, once");

    // ---- A fee is made once, and its discounts follow the choice
    const [{ id: courseFee }] = await q(`select id from "PortalFee" where "tenantId" = $1 and name = 'Course fee'`, [tenantId]);
    await q(`update "PortalFee" set instalments = $2 where id = $1`, [courseFee, JSON.stringify([{ name: "One", amountMinor: 200_000, dueDays: 0 }, { name: "Two", amountMinor: 300_000, dueDays: 10 }, { name: "Three", amountMinor: 500_000, dueDays: 20 }])]);
    await charge(first, "STAGE", "offer");
    equal((await chargesForSubmission(null, tenantId, first.id)).filter((entry) => entry.name.startsWith("Course fee")).length, 2, "other instalments later don't add to what was asked for already");
    const chooser = await account("Chitra Demo"), chosen = await submission(chooser, { programId: "one" });
    const choose = async (programId: string) => { await q(`update "PortalSubmission" set subject = $2 where id = $1`, [chosen.id, JSON.stringify({ programId })]); await charge({ ...chosen, subject: { programId } }, "START"); };
    const course = async () => (await chargesForSubmission(null, tenantId, chosen.id)).filter((entry) => entry.name.startsWith("Course fee")), off = async () => (await course()).reduce((sum, entry) => sum + entry.discountMinor, 0);
    await charge(chosen, "STAGE", "offer");
    equal([(await course()).length, await off()], [3, 100_000], "a tenth off for programme one");
    await choose("two"); equal(await off(), 0, "it goes with the programme");
    await choose("one"); equal(await off(), 100_000, "and comes back with it");
    const [{ id: merit }] = await q(`select id from "PortalDiscount" where "tenantId" = $1 and name = 'Merit'`, [tenantId]);
    await as("cashier", async (user) => desk.removeDiscount(user, (await course())[1].id, { discountId: merit }));
    await choose("two"); await choose("one");
    equal(await off(), 0, "what staff took off stays off");
    const { id: full } = await as("cashier", (user) => catalog.createDiscount(user, { portalId: null, kind: "SCHOLARSHIP", name: "All of it", percentBp: 10_000, amountMinor: null }));
    await as("cashier", async (user) => { for (const entry of await course()) await desk.discountCharge(user, entry.id, { discountId: full }).catch((error) => { if (!/already has/.test(error.message)) throw error; }); });
    equal([...new Set((await course()).map((entry) => entry.state))], ["WAIVED"], "everything is let go");
    for (const entry of await course()) await as("cashier", (user) => desk.removeDiscount(user, entry.id, { discountId: full })).catch((error) => { if (!/doesn't have/.test(error.message)) throw error; });
    equal([(await course()).every((entry) => entry.state !== "WAIVED"), (await course()).reduce((sum, entry) => sum + entry.payableMinor, 0)], [true, 1_180_000], "taken off again, every instalment is back with its tax");
    await as("cashier", (user) => catalog.deleteFee(user, courseFee));
    await refused(as("admin", (user) => catalog.savePaymentSettings(user, { ...settings, refundRule: "ADMINS" })), /GST/, "the GST details stay while a fee with GST is still to be paid");

    // ---- The daily comparison
    links.get(missed.id).amount_paid = 1;
    const forgotten = payThere(shown);
    await q(`update "PortalPaymentConnection" set "comparedAt" = null where id = $1`, [connected.id]);
    const compared = await compareConnection(tenantId, connected.id);
    equal([compared!.found >= 1, compared!.odd.some((entry) => entry.why === "OTHER_AMOUNT"), (await row(otherCharge)).status, forgotten.status], [true, true, "PAID", "paid"], "it counts what was missed and shows what doesn't agree");
    equal(await compareConnection(tenantId, connected.id), null, "not twice in a row");

    // ---- Receipts
    const paper = (await q(`select id from "PortalReceipt" where "chargeId" = $1 and kind = 'TAX_INVOICE' limit 1`, [partOne.id]))[0].id as string;
    const pdf = await receiptPdf(await asSite(asha, () => visitor.myReceipt(asha, paper)));
    equal([pdf.subarray(0, 5).toString(), pdf.length > 1500], ["%PDF-", true], "a tax invoice is drawn");
    await refused(asSite(ravi, () => visitor.myReceipt(ravi, paper)), /isn't here/, "somebody else's receipt isn't there");
    await refused(asSite(abroad, () => visitor.myReceipt(abroad, paper)), /isn't here/, "nor another workspace's");
    await refused(as("stranger", (user) => staffReceipt(user, paper)), /doesn't exist/, "nor for that workspace's admin");
    for (const kind of ["RECEIPT", "TAX_INVOICE", "CREDIT_NOTE", "REFUND_NOTE"]) {
      const numbers = (await q(`select number from "PortalReceipt" where "tenantId" = $1 and kind = $2 and not "isTest" order by number`, [tenantId, kind])).map((entry) => Number(entry.number.split("/")[2]));
      equal(numbers, numbers.map((_, index) => index + 1), `${kind}: the numbers of a year have no gap`);
    }

    // ---- Who sees what
    const all = new URLSearchParams(), charges = await as("cashier", (user) => lists.listCharges(user, all));
    equal(charges.charges.some((entry) => entry.id === testCharge), false, "practice isn't in the list of real money");
    equal((await as("cashier", (user) => lists.listCharges(user, new URLSearchParams({ test: "1" })))).charges.map((entry) => entry.id), [testCharge], "it has its own");
    equal([(await as("reader", (user) => lists.listCharges(user, all))).charges.length, (await as("reader", (user) => lists.listPayments(user, all))).payments.length, (await as("reader", (user) => lists.collectionReport(user, all))).totals.length], [0, 0, 0], "somebody without the lead sees neither the fee nor its money");
    equal([(await as("stranger", (user) => lists.listCharges(user, all))).charges.length, (await as("stranger", (user) => lists.listPayments(user, new URLSearchParams({ status: "ALL" })))).payments.length], [0, 0], "another workspace sees nothing");
    for (const [label, work] of Object.entries({ fee: (user: any) => lists.chargeHistory(user, main), payment: (user: any) => lists.paymentHistory(user, mainPayment), waiving: (user: any) => desk.waiveCharge(user, otherCharge, { note: "No reason" }), refund: (user: any) => askRefund(user, mainPayment, { amountMinor: 1, reason: "None at all", method: "GATEWAY", requestKey: randomUUID() }), connection: (user: any) => connections.changeConnection(user, connected.id, { status: "OFF" }), link: (user: any) => desk.createPaymentLink(user, otherCharge, {}) }))
      await refused(as("stranger", work as any), /doesn't exist/, `another workspace's admin can't reach a ${label}`);
    equal([(await asSite(asha, () => visitor.myCharges(asha))).every((entry) => entry.submissionId === first.id), (await asSite(abroad, () => visitor.myCharges(abroad))).length], [true, 0], "a person sees only their own");
    await refused(paymentResult(abroad.site, clicks[0].reference), /don't know/, "a payment's result is only on its own portal");
    const history = await as("admin", (user) => lists.paymentHistory(user, mainPayment)), detail = await as("admin", (user) => lists.chargeHistory(user, partOne.id));
    equal([history.refunds.length >= 2, history.messages.length >= 1, detail.discounts[0].name, "contact" in history.payment.payer], [true, true, "Merit", false], "one payment's whole history is there");

    // ---- What is hidden on the lead is hidden here
    const people = await q(`select name, email, phone from "PortalAccount" where "tenantId" = $1`, [tenantId]), secrets = [...new Set(people.flatMap((entry) => [entry.name, entry.email, entry.phone]).filter((entry) => entry && String(entry).length > 2))] as string[];
    await q(`update "PortalCharge" set note = $3 where "tenantId" = $1 and id = $2`, [tenantId, partOne.id, `Call ${people[0].phone} or write to ${people[0].email}`]);
    const everything = new URLSearchParams({ status: "ALL" }), views: Record<string, (user: any) => Promise<unknown>> = {
      fees: (user) => lists.listCharges(user, all), payments: (user) => lists.listPayments(user, everything), refunds: (user) => lists.listRefunds(user, all), "one fee": (user) => lists.chargeHistory(user, partOne.id), "one payment": (user) => lists.paymentHistory(user, mainPayment),
      "the fees file": (user) => files.chargeRows(user, all, 1000, null), "the payments file": (user) => files.paymentRows(user, everything, 1000, null), receipt: async (user) => (await staffReceipt(user, paper)).snapshot, report: (user) => lists.collectionReport(user, new URLSearchParams({ by: "fee" })),
    };
    for (const [label, view] of Object.entries(views)) {
      const text = JSON.stringify(await as("veiled", view));
      equal(secrets.filter((entry) => text.includes(entry)), [], `${label}: no hidden name, email or phone number`);
    }
    equal(JSON.stringify(await as("cashier", views.fees)).includes(people[0].name), true, "somebody who may see the name does");
    for (const word of [people[0].name, String(people[0].email).slice(0, 8), "9000000001"]) equal([(await as("veiled", (user) => lists.listCharges(user, new URLSearchParams({ q: word })))).charges.length, (await as("veiled", (user) => lists.listPayments(user, new URLSearchParams({ q: word, status: "ALL" })))).payments.length], [0, 0], "and it can't be found by searching for it");
    equal((await as("cashier", (user) => lists.listCharges(user, new URLSearchParams({ q: "9000000001" })))).charges.length > 0, true, "while others find it");

    for (const group of lists.REPORT_GROUPS) {
      const report = await as("admin", (user) => lists.collectionReport(user, new URLSearchParams({ by: group }))), rupees = report.totals.find((entry) => entry.currency === "INR")!;
      const [books] = await q(`select sum("amountMinor") filter (where kind = 'PAYMENT')::int as got, -sum("amountMinor") filter (where kind in ('REFUND', 'REFUND_BACK'))::int as back from "PortalPaymentLedger" where "tenantId" = $1 and currency = 'INR' and not "isTest"`, [tenantId]);
      equal([rupees.collectedMinor, rupees.refundedMinor, report.rows.filter((entry) => entry.currency === "INR").reduce((sum, entry) => sum + entry.collectedMinor, 0)], [books.got, books.back, books.got], `the report by ${group} agrees with the books`);
    }
    const owed = (await q(`select coalesce(sum(l."amountMinor") filter (where l.kind in ('CHARGE', 'DISCOUNT', 'WAIVED', 'CANCELLED', 'RESTORED')), 0)::int as owed, c."payableMinor"::int - c."waivedMinor"::int as due, c.status from "PortalCharge" c join "PortalPaymentLedger" l on l."chargeId" = c.id where c."tenantId" = $1 group by c.id`, [tenantId]));
    equal(owed.filter((entry) => entry.owed !== (entry.status === "CANCELLED" ? 0 : entry.due)), [], "what the books say is owed is what every fee says");

    // ---- Nothing is changed or lost
    for (const table of ["PortalPaymentLedger", "PortalReceipt"]) for (const sql of [`update "${table}" set "amountMinor" = 1 where "tenantId" = $1`, `delete from "${table}" where "tenantId" = $1`]) { await assert.rejects(q(sql, [tenantId]), /PORTAL_MONEY_IS_FIXED/); checks++; }
    await assert.rejects(q(`delete from "PortalSubmission" where id = $1`, [first.id]), /foreign key/); checks++;
    await refused(as("admin", (user) => connections.deleteConnection(user, connected.id)), /Switch it off/, "a connection with payments stays");
    equal((await as("cashier", (user) => catalog.deleteFee(user, feeId))).deleted, false, "a fee somebody owes is put away, not deleted");
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'PORTALS'`, [tenantId]);
    await refused(as("admin", (user) => lists.listCharges(user, all)), /MODULE_DISABLED/, "with the module off nothing opens");
    silent = true;
    equal((await message(payThere({ ...page, id: "plink_unknown", reference_id: "PUNKNOWN0000" })) as any).what, "UNKNOWN", "a message about nothing of ours is noted and answered");
    console.log(`portal-payments-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((entry) => entry.table_name as string);
    for (const id of [one.tenantId, two.tenantId]) {
      // The money records go with the whole workspace, and only so.
      const kept = tables.filter((table) => !table.startsWith("Portal"));
      for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [id]).catch(() => undefined);
      for (let pass = 0; pass < 8; pass++) for (const table of kept) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
    const left = await q(`select count(*)::int as n from "PortalPaymentLedger" where "tenantId" = any($1::text[])`, [[one.tenantId, two.tenantId]]);
    assert.equal(left[0].n, 0, "removing the workspace removed its books");
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
