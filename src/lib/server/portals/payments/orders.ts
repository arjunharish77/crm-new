import { z } from "zod";
import { appBaseUrlString } from "@/lib/app-url";
import { execute, jsonbParam, query, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { GATEWAY_LABELS, outstanding, payerSchema, type ChargeStatus, type Gateway, type PaymentStatus } from "@/lib/portals/payments";
import { logEvent } from "@/lib/server/logger";

import { PortalError, portalInputError } from "../errors";
import { phoneFor } from "../people";
import { applyPayment, applyRefund, noteForeignRefund, noteMessage, type Applied, type MessageNote } from "./apply";
import { CHECKING_SQL, isOver } from "./charges";
import { changeOf, chargeCols, deliverSoon, inTransaction, newId, newReference, noteChange, paymentCols, today, type ChargeRow, type PaymentRow } from "./common";
import { connectionById, connectionByToken, gatewayOf, mainConnection, messageAddress, noteRefusedKeys, type ConnectionRow } from "./connections";
import { GatewayError, type GatewayMessage, type OrderInput, type PaymentFacts, type PaymentRef } from "./gateways";

// Paying: a try is written down first, then the gateway makes its page, then the person goes there. Coming back proves
// nothing; the CRM asks the gateway itself, or believes its signed message.

export type PayStart = { reference: string; url: string; fields?: Record<string, string> };
/** Whose fee it is and where it is paid: a signed-in person, or whoever holds a payment link. */
export type PayOn = { tenantId: string; portalId: string; isTest: boolean; origin: string };
const startInput = z.strictObject({ payer: payerSchema.optional(), email: z.string().trim().toLowerCase().max(254).pipe(z.email("Type an email address.")).nullish(), phone: z.string().trim().max(30).nullish() });

export const paymentRef = (payment: PaymentRow): PaymentRef => ({ reference: payment.reference, gatewayOrderId: payment.gatewayOrderId, gatewayPaymentId: payment.gatewayPaymentId, amountMinor: payment.receivedMinor ?? payment.amountMinor, currency: payment.receivedCurrency ?? payment.currency, customerId: payment.accountId.replace(/[^A-Za-z0-9]/g, "").slice(0, 32) });
/** Juspay takes no "?" in the address to come back to and adds our number itself; PayU sends a form, which only the platform's own address may take. */
function returnAddress(connection: ConnectionRow, origin: string, reference: string) {
  if (connection.provider === "PAYU") return `${messageAddress(connection)}/return`;
  return `${origin}/pay/return${connection.provider === "JUSPAY" ? "" : `?ref=${reference}`}`;
}
type Holder = { email: string | null; phone: string | null; name: string };
/** NEW: just written down. SAME: its page is open and still right. OLD: open, but for another amount, address or nearly over. */
type Ready = { charge: ChargeRow; connection: ConnectionRow; payment: PaymentRow; is: "NEW" | "SAME" | "OLD" };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startPayment(on: PayOn, chargeId: string, raw: unknown): Promise<PayStart> {
  const parsed = startInput.safeParse(raw ?? {});
  if (!parsed.success) throw portalInputError(parsed.error);
  return runInWorkspace(on.tenantId, async () => {
    for (let round = 0; round < 25; round += 1) {
      const ready = await prepare(on, chargeId, parsed.data);
      if (ready === "WAIT") { await pause(250); continue; }
      const page = ready.is === "NEW" ? await openPage(ready, on) : ready.is === "SAME" ? await samePage(ready, on) : await closeOld(ready);
      if (page) return page;
    }
    throw new PortalError("A payment for this fee is being started already. Try again in a moment.", 409);
  });
}

/** Under the charge's lock: is it payable, by which gateway, and is there a try to go on with? */
async function prepare(on: PayOn, chargeId: string, input: z.output<typeof startInput>): Promise<Ready | "WAIT"> {
  const result = await inTransaction(on.tenantId, async (tx): Promise<Ready | "WAIT" | { refused: PortalError; tell?: boolean }> => {
    const charge = await queryOne<ChargeRow & { checking: boolean; submissionStatus: string; person: string; email: string | null; phone: string | null }>(
      `select ${chargeCols()}, ${CHECKING_SQL} as checking, s.status as "submissionStatus", a.name as person, a.email, a.phone from "PortalCharge" c join "PortalSubmission" s on s."tenantId" = c."tenantId" and s.id = c."submissionId" join "PortalAccount" a on a."tenantId" = c."tenantId" and a.id = c."accountId"
        where c."tenantId" = $1 and c.id = $2 and c."portalId" = $3 and c."isTest" = $4 for update of c`, [on.tenantId, chargeId, on.portalId, on.isTest], tx);
    if (!charge || charge.status === "CANCELLED") return { refused: new PortalError("This fee isn't there any more.", 404) };
    const amountMinor = outstanding(charge);
    if (amountMinor <= 0) return { refused: new PortalError("This fee is already paid.", 409, { code: "ALREADY_PAID" }) };
    if (isOver(charge.submissionStatus)) return { refused: new PortalError(`This was ${charge.submissionStatus === "CLOSED" ? "closed" : "withdrawn"}, so there is nothing to pay.`, 409) };
    if (charge.checking) return { refused: new PortalError("We are still checking your last payment. You don't have to pay again; look here again in a few minutes.", 409, { code: "CHECKING" }) };
    const connection = await mainConnection(on.tenantId, on.portalId, on.isTest, tx);
    if (!connection) {
      // Once a day is enough to say it.
      await noteChange(tx, changeOf("NOT_CONFIGURED", `${on.portalId}:${on.isTest ? "TEST" : "LIVE"}:${await today(on.tenantId, tx)}`, charge, { amountMinor, text: "Somebody wanted to pay, but no payment gateway is connected." }));
      return { refused: new PortalError("Paying online isn't possible here yet. The team has been told and will get in touch.", 409, { code: "NO_GATEWAY" }), tell: true };
    }
    const { adapter } = gatewayOf(connection);
    if (adapter.currencies !== "ALL" && !adapter.currencies.includes(charge.currency)) return { refused: new PortalError("This fee can't be paid online. Please contact the team.", 409) };
    const holder: Holder = { name: input.payer?.name || charge.person || "Payer", email: input.email ?? charge.email, phone: await phoneFor(on.tenantId, input.phone ?? charge.phone, tx) };
    const fields: Record<string, string> = {};
    if (adapter.needs.includes("email") && !holder.email) fields.email = "The payment page needs an email address.";
    if (adapter.needs.includes("phone") && !holder.phone) fields.phone = "The payment page needs a phone number.";
    if (Object.keys(fields).length) return { refused: new PortalError("The payment page needs a little more.", 400, { fields, code: "CONTACT_NEEDED" }) };
    const payer = { ...(input.payer ?? {}), contact: holder };

    const open = await queryOne<PaymentRow & { fresh: boolean; left: number }>(`select ${paymentCols()}, p."createdAt" > now() - interval '60 seconds' as fresh, extract(epoch from (p."expiresAt" - now()))::float8 as left from "PortalPayment" p where p."tenantId" = $1 and p."chargeId" = $2 and p.status in ('CREATED', 'OPEN') for update`, [on.tenantId, charge.id], tx);
    if (open?.status === "CREATED" && open.fresh) return "WAIT";
    if (open) {
      const fits = open.status === "OPEN" && open.amountMinor === amountMinor && open.currency === charge.currency && open.connectionId === connection.id && open.returnOrigin === on.origin && open.left > 300;
      if (fits) {
        await execute(`update "PortalPayment" set payer = $3::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [on.tenantId, open.id, jsonbParam(payer)], tx);
        return { charge, connection, payment: { ...open, payer }, is: "SAME" };
      }
      return { charge, connection, payment: open, is: "OLD" };
    }
    const id = newId(), reference = newReference("P");
    await execute(
      `insert into "PortalPayment" (id, "tenantId", "portalId", "submissionId", "chargeId", "accountId", "isTest", "connectionId", provider, reference, "amountMinor", currency, status, "returnOrigin", payer, "expiresAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'CREATED', $13, $14::jsonb, now() + make_interval(mins => $15))`,
      [id, on.tenantId, on.portalId, charge.submissionId, charge.id, charge.accountId, on.isTest, connection.id, connection.provider, reference, amountMinor, charge.currency, on.origin, jsonbParam(payer), adapter.expiryMinutes], tx);
    const payment = (await queryOne<PaymentRow>(`select ${paymentCols()} from "PortalPayment" p where p."tenantId" = $1 and p.id = $2`, [on.tenantId, id], tx))!;
    return { charge, connection, payment, is: "NEW" };
  });
  if (result !== "WAIT" && "refused" in result) { if (result.tell) deliverSoon(on.tenantId); throw result.refused; }
  return result;
}
function orderInput({ charge, connection, payment }: Ready, on: PayOn): OrderInput {
  const contact = payment.payer.contact as Holder;
  return {
    reference: payment.reference, amountMinor: payment.amountMinor, currency: payment.currency, description: charge.name, payer: { id: paymentRef(payment).customerId, ...contact },
    returnUrl: returnAddress(connection, on.origin, payment.reference), notifyUrl: messageAddress(connection), expiresAt: payment.expiresAt!,
  };
}
const COULD_NOT = "The payment page couldn't be opened. Nothing was taken from you. Please try again in a moment.";
async function openPage(ready: Ready, on: PayOn): Promise<PayStart> {
  const { connection, payment } = ready, { adapter, context } = gatewayOf(connection);
  try {
    const page = await adapter.createOrder(context, orderInput(ready, on));
    if (!page.gatewayOrderId || !/^https:\/\/[^\s]+$/.test(page.url)) throw new GatewayError("UNREACHABLE", "The gateway's answer had no payment page in it.");
    const opened = await execute(`update "PortalPayment" set status = 'OPEN', "gatewayOrderId" = $3, "payUrl" = $4, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'CREATED'`, [on.tenantId, payment.id, page.gatewayOrderId, page.url]);
    if (!opened) throw new PortalError("The amount has just changed. Look at the fee again and pay it then.", 409, { code: "CHANGED" });
    return { reference: payment.reference, url: page.url, ...(page.fields ? { fields: page.fields } : {}) };
  } catch (error) {
    if (error instanceof PortalError) throw error;
    const note = error instanceof GatewayError ? error.message : "The payment page couldn't be made.";
    await execute(`update "PortalPayment" set status = 'FAILED', failure = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'CREATED'`, [on.tenantId, payment.id, note]);
    logEvent("warn", "portal_payment_not_started", { tenantId: on.tenantId, paymentId: payment.id, provider: connection.provider, note });
    if (error instanceof GatewayError && (error.status === 401 || error.status === 403)) await noteRefusedKeys(connection, note);
    if (error instanceof GatewayError && error.kind === "REFUSED") {
      await noteChange(undefined, changeOf("NOT_CONFIGURED", `${connection.id}:${await today(on.tenantId)}`, ready.charge, { amountMinor: payment.amountMinor, text: `Somebody wanted to pay, but ${GATEWAY_LABELS[connection.provider]} refused it. ${note}` }));
      deliverSoon(on.tenantId);
    }
    throw new PortalError(COULD_NOT, 502, { code: "GATEWAY" });
  }
}
/** The page that is already open for it. Null: it can't be used again, so start over. */
async function samePage(ready: Ready, on: PayOn): Promise<PayStart | null> {
  const { connection, payment } = ready, { adapter, context } = gatewayOf(connection);
  if (!adapter.reusable) {
    // Its page works once. What became of it decides: not tried yet, so go there; being paid, so wait; over, so a new one.
    await askGateway(payment, connection, true).catch(() => undefined);
    const now = await queryOne<{ status: PaymentStatus }>(`select status from "PortalPayment" where "tenantId" = $1 and id = $2`, [on.tenantId, payment.id]);
    if (now?.status !== "OPEN") return null;
  }
  if (adapter.sendsForm) { const page = await adapter.createOrder(context, orderInput(ready, on)); return { reference: payment.reference, url: page.url, fields: page.fields }; }
  return { reference: payment.reference, url: payment.payUrl! };
}

/** Somebody may have paid on the old page a moment ago, so the gateway is asked before it is closed and a new one is made. */
async function closeOld({ payment }: Ready): Promise<null> {
  const { tenantId, id } = payment;
  await checkPayment(tenantId, id, true).catch(() => undefined);
  const closed = await execute(`update "PortalPayment" set status = 'EXPIRED', "updatedAt" = now() where "tenantId" = $1 and id = $2 and status in ('CREATED', 'OPEN')`, [tenantId, id]);
  if (closed) await closePagesAtGateway(tenantId, [id]);
  return null;
}

// ---- Our own question to the gateway ---------------------------------------------------------------------------
/** Asks what became of a payment and writes it down. Not more often than every few seconds, however many windows are open. */
export async function askGateway(payment: PaymentRow, connection: ConnectionRow, force = false, message?: MessageNote): Promise<Applied | "NOT_ASKED"> {
  const { tenantId } = payment;
  const claimed = await execute(`update "PortalPayment" set "checkedAt" = now() where "tenantId" = $1 and id = $2 and ($3 or "checkedAt" is null or "checkedAt" < now() - interval '5 seconds')`, [tenantId, payment.id, force]);
  if (!claimed) return "NOT_ASKED";
  const { adapter, context } = gatewayOf(connection);
  let facts: PaymentFacts;
  try { facts = await adapter.fetchStatus(context, paymentRef(payment)); } catch (error) {
    if (error instanceof GatewayError && error.status === 401) await noteRefusedKeys(connection, error.message);
    throw error;
  }
  return applyPayment(tenantId, payment.id, facts, message);
}
export async function checkPayment(tenantId: string, paymentId: string, force = false): Promise<Applied | "NOT_ASKED"> {
  return runInWorkspace(tenantId, async () => {
    const payment = await queryOne<PaymentRow>(`select ${paymentCols()} from "PortalPayment" p where p."tenantId" = $1 and p.id = $2`, [tenantId, paymentId]);
    const connection = payment?.connectionId ? await connectionById(tenantId, payment.connectionId) : null;
    return payment && connection ? askGateway(payment, connection, force) : "NOT_ASKED";
  });
}
/** Closes pages at the gateway that nobody should pay on any more. Best effort: money that comes all the same is seen. */
export async function closePagesAtGateway(tenantId: string, paymentIds: string[]): Promise<void> {
  if (!paymentIds.length) return;
  await runInWorkspace(tenantId, async () => {
    for (const payment of await query<PaymentRow>(`select ${paymentCols()} from "PortalPayment" p where p."tenantId" = $1 and p.id = any($2::text[]) and p."gatewayOrderId" is not null and p."connectionId" is not null and p."receivedMinor" is null`, [tenantId, paymentIds])) {
      const connection = await connectionById(tenantId, payment.connectionId!);
      if (!connection) continue;
      const { adapter, context } = gatewayOf(connection);
      await adapter.cancelOrder?.(context, paymentRef(payment)).catch(() => undefined);
    }
  });
}

export type PayResult = { state: "PAID" | "CHECKING" | "OPEN" | "FAILED" | "EXPIRED" | "REVIEW"; name: string; amountMinor: number; currency: string; receiptId: string | null; chargeStatus: ChargeStatus };
/** For the page people come back to. The reference is a long secret of its own; it tells nothing about the person. */
export async function paymentResult(on: Pick<PayOn, "tenantId" | "portalId" | "isTest">, reference: string): Promise<PayResult> {
  return runInWorkspace(on.tenantId, async () => {
    const find = () => queryOne<PaymentRow & { name: string; chargeStatus: ChargeStatus; receiptId: string | null }>(
      `select ${paymentCols()}, c.name, c.status as "chargeStatus", (select r.id from "PortalReceipt" r where r."tenantId" = p."tenantId" and r."paymentId" = p.id and r.kind = 'RECEIPT') as "receiptId"
         from "PortalPayment" p join "PortalCharge" c on c."tenantId" = p."tenantId" and c.id = p."chargeId" where p."tenantId" = $1 and p."portalId" = $2 and p."isTest" = $3 and p.reference = $4`, [on.tenantId, on.portalId, on.isTest, reference]);
    let payment = /^[A-Z0-9]{8,20}$/.test(reference) ? await find() : null;
    if (!payment) throw new PortalError("We don't know this payment.", 404);
    if (payment.receivedMinor === null && payment.status !== "CREATED") {
      const connection = payment.connectionId ? await connectionById(on.tenantId, payment.connectionId) : null;
      if (connection && await askGateway(payment, connection).then((result) => result !== "NOT_ASKED", () => false)) payment = (await find())!;
    }
    const state = payment.status === "CREATED" || payment.status === "CHECKING" ? "CHECKING" : payment.status === "CANCELLED" ? "EXPIRED" : payment.status;
    return { state, name: payment.name, amountMinor: payment.receivedMinor ?? payment.amountMinor, currency: payment.currency, receiptId: payment.receiptId, chargeStatus: payment.chargeStatus };
  });
}

// ---- The gateway's own messages --------------------------------------------------------------------------------
export type Received = { result: "REFUSED" } | { result: "LATER"; payment: PaymentRow | null } | { result: "TAKEN"; what: Applied | "UNKNOWN" | "NOT_ASKED"; payment: PaymentRow | null };
/** Nothing about people, cards or accounts is kept of a message. */
const kept = (message: GatewayMessage) => ({ payment: message.payment ? { state: message.payment.state, amountMinor: message.payment.amountMinor, currency: message.payment.currency } : null, refund: message.refund ? { state: message.refund.state, amountMinor: message.refund.amountMinor } : null });

export async function receiveMessage(provider: Gateway, token: string, raw: Buffer, headers: Headers, now = new Date()): Promise<Received> {
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(token)) return { result: "REFUSED" };
  const connection = await connectionByToken(provider, token);
  if (!connection) return { result: "REFUSED" };
  return runInWorkspace(connection.tenantId, async () => {
    const { adapter, context } = gatewayOf(connection);
    const message = adapter.readMessage(context.keys, { raw, headers, now });
    if (!message) return { result: "REFUSED" };
    await execute(`update "PortalPaymentConnection" set "lastMessageAt" = now() where "tenantId" = $1 and id = $2`, [connection.tenantId, connection.id]);
    const note: MessageNote = { connectionId: connection.id, dedupeKey: message.dedupeKey, type: message.type.slice(0, 100), facts: kept(message) };
    if (await queryOne(`select id from "PortalGatewayMessage" where "tenantId" = $1 and "connectionId" = $2 and "dedupeKey" = $3`, [connection.tenantId, connection.id, message.dedupeKey])) {
      const payment = await paymentOf(connection, message);
      // PayU says the same at the return and in its message; the first time our own question may have come too early.
      if (payment && payment.receivedMinor === null && message.needsCheck) await askGateway(payment, connection).catch(() => undefined);
      return { result: "TAKEN", what: "DUPLICATE", payment };
    }
    try {
      return { result: "TAKEN", ...(await dealWith(connection, message, note)) };
    } catch (error) {
      // The gateway couldn't be asked: it sends the message again, and our own round looks as well.
      if (error instanceof GatewayError) return { result: "LATER", payment: await paymentOf(connection, message) };
      throw error;
    }
  });
}
const paymentOf = (connection: ConnectionRow, message: GatewayMessage) =>
  queryOne<PaymentRow>(`select ${paymentCols()} from "PortalPayment" p where p."tenantId" = $1 and p."connectionId" = $2 and (p.reference = $3 or p."gatewayOrderId" = $4 or p."gatewayPaymentId" = $5) order by (p.reference = $3) desc nulls last limit 1`,
    [connection.tenantId, connection.id, message.reference, message.gatewayOrderId, message.refund?.gatewayPaymentId ?? null]);
async function dealWith(connection: ConnectionRow, message: GatewayMessage, note: MessageNote): Promise<{ what: Applied | "UNKNOWN" | "NOT_ASKED"; payment: PaymentRow | null }> {
  const { tenantId } = connection, payment = await paymentOf(connection, message);
  if (message.refund) {
    const refund = message.refund.reference ? await queryOne<{ id: string }>(`select r.id from "PortalRefund" r join "PortalPayment" p on p."tenantId" = r."tenantId" and p.id = r."paymentId" where r."tenantId" = $1 and r.reference = $2 and p."connectionId" = $3`, [tenantId, message.refund.reference, connection.id]) : null;
    if (refund) {
      const { checkRefund } = await import("./refunds");
      return { what: message.needsCheck ? await checkRefund(tenantId, refund.id, note) : await applyRefund(tenantId, refund.id, message.refund, { message: note }), payment };
    }
    if (payment?.receivedMinor != null) { await noteForeignRefund(tenantId, payment.id, note); return { what: "REVIEW", payment }; }
  }
  if (payment && message.payment) {
    // Another page than the one we made, though it carries our number: ask the gateway about ours.
    const other = !!message.gatewayOrderId && !!payment.gatewayOrderId && message.gatewayOrderId !== payment.gatewayOrderId;
    const unsure = message.needsCheck || other || (message.payment.state === "PAID" && message.payment.amountMinor === null);
    return { what: unsure ? await askGateway(payment, connection, true, note) : await applyPayment(tenantId, payment.id, message.payment, note), payment };
  }
  await noteMessage(undefined, tenantId, note, payment?.id ?? null, payment ? "NOTED" : "UNKNOWN");
  return { what: payment ? "NOTHING_NEW" : "UNKNOWN", payment };
}
