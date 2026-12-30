import { z } from "zod";
import { execute, queryOne, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { formatMoney, mayDecideRefund, refundNeedsSecond, type RefundStatus } from "@/lib/portals/payments";
import { assertPortals, isPortalAdmin, submissionScopeSql, type PortalUser } from "../access";
import { PortalError, portalInputError } from "../errors";
import { applyRefund, finishRefund, type Applied, type MessageNote } from "./apply";
import { actorOf, assertPersonDecides, audit, changeOf, deliverSoon, lockCharge, lockPayment, newId, newReference, noteChange, paymentCols, refundCols, type PaymentRow, type RefundRow } from "./common";
import { connectionById, gatewayOf } from "./connections";
import { GatewayError, type RefundRef } from "./gateways";
import { paymentRef } from "./orders";

// Giving money back. Somebody asks; by the workspace's rule a second person approves, and never the one who asked (the
// database refuses that as well). Only then does the gateway get it, always with our own number, so that sending it again
// after a silence can't give the money back twice.

const askInput = z.strictObject({
  amountMinor: z.number({ error: "Type an amount." }).int().min(1, "Type an amount."), reason: z.string().trim().min(3, "Say why.").max(1000), method: z.enum(["GATEWAY", "OFFLINE"]),
  offlineReference: z.string().trim().max(200).nullish().transform((value) => value || null), requestKey: z.string().min(8).max(100),
});
export type RefundAsked = { id: string; status: RefundStatus; waiting: boolean };

export async function askRefund(user: PortalUser, paymentId: string, raw: unknown): Promise<RefundAsked> {
  const tenantId = await assertPortals(user, "full");
  assertPersonDecides(user);
  const parsed = askInput.safeParse(raw);
  if (!parsed.success) throw portalInputError(parsed.error);
  const input = parsed.data, actor = actorOf(user);
  const asked = await withTransaction(user as never, async (tx) => {
    const found = await visiblePayment(tx, user, tenantId, paymentId);
    const charge = await lockCharge(tx, tenantId, found.chargeId), payment = await lockPayment(tx, tenantId, paymentId);
    const again = await queryOne<{ id: string; status: RefundStatus }>(`select id, status from "PortalRefund" where "tenantId" = $1 and "paymentId" = $2 and "requestKey" = $3`, [tenantId, paymentId, input.requestKey], tx);
    if (again) return again;
    if (payment.receivedMinor === null) throw new PortalError("No money came in on this payment, so there is nothing to give back.", 409);
    if (input.method === "GATEWAY" && payment.provider === "OFFLINE") throw new PortalError("This payment didn't come through a gateway. Give it back yourself and record it here.", 409, { fields: { method: "Choose \"Given back another way\"." } });
    const underWay = (await queryOne<{ sum: number }>(`select coalesce(sum("amountMinor"), 0)::float8 as sum from "PortalRefund" where "tenantId" = $1 and "paymentId" = $2 and status in ('WAITING', 'SENDING', 'PROCESSING')`, [tenantId, paymentId], tx))!.sum;
    const currency = payment.receivedCurrency ?? payment.currency, left = payment.receivedMinor - payment.refundedMinor - underWay;
    if (input.amountMinor > left) throw new PortalError(left > 0 ? `At most ${formatMoney(left, currency)} can still be given back.` : "All of this payment is already given back or asked for.", 409, { fields: { amountMinor: "This is more than what is left." } });
    const settings = (await queryOne<{ refundRule: "SECOND" | "ADMINS" | "LIMIT"; refundLimitMinor: number }>(`select "refundRule", "refundLimitMinor"::float8 as "refundLimitMinor" from "PortalPaymentSettings" where "tenantId" = $1`, [tenantId], tx)) ?? { refundRule: "SECOND" as const, refundLimitMinor: 0 };
    const needsSecond = refundNeedsSecond(settings, { totalMinor: payment.refundedMinor + underWay + input.amountMinor, currency, askerIsAdmin: isPortalAdmin(user) });
    const id = newId(), status: RefundStatus = needsSecond ? "WAITING" : "SENDING";
    await execute(
      `insert into "PortalRefund" (id, "tenantId", "portalId", "chargeId", "paymentId", "isTest", reference, "amountMinor", currency, reason, method, "offlineReference", status, "needsSecond", "askedBy", "askedByName", "requestKey")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [id, tenantId, charge.portalId, charge.id, paymentId, payment.isTest, newReference("R"), input.amountMinor, currency, input.reason, input.method, input.offlineReference, status, needsSecond, user.id, actor.name, input.requestKey], tx);
    await audit(user, tenantId, "REFUND_ASKED", "PORTAL_REFUND", id, { paymentId, amountMinor: input.amountMinor, currency, method: input.method, needsSecond }, tx);
    if (needsSecond) await noteChange(tx, changeOf("REFUND_ASKED", id, charge, { paymentId, refundId: id, amountMinor: input.amountMinor, currency, text: input.reason }));
    else if (input.method === "OFFLINE") await finishRefund(tx, charge, payment, await refundById(tx, tenantId, id), null, actor);
    return { id, status };
  });
  return afterDecision(tenantId, asked.id);
}

const decideInput = z.strictObject({ approve: z.boolean(), note: z.string().trim().max(1000).nullish().transform((value) => value || null) });
export async function decideRefund(user: PortalUser, refundId: string, raw: unknown): Promise<RefundAsked> {
  const tenantId = await assertPortals(user, "full");
  assertPersonDecides(user);
  const parsed = decideInput.safeParse(raw);
  if (!parsed.success) throw portalInputError(parsed.error);
  const { approve, note } = parsed.data, actor = actorOf(user);
  await withTransaction(user as never, async (tx) => {
    const found = await queryOne<{ chargeId: string; paymentId: string }>(`select "chargeId", "paymentId" from "PortalRefund" where "tenantId" = $1 and id = $2`, [tenantId, refundId], tx);
    if (!found) throw new PortalError("This refund doesn't exist any more.", 404);
    const charge = await lockCharge(tx, tenantId, found.chargeId), payment = await lockPayment(tx, tenantId, found.paymentId), refund = await refundById(tx, tenantId, refundId, true);
    if (refund.status !== "WAITING") throw new PortalError("Somebody has already decided on this refund.", 409);
    if (!isPortalAdmin(user)) throw new PortalError("Only a workspace admin can decide on a refund.", 403);
    if (!mayDecideRefund(refund, { id: user.id, isAdmin: true })) throw new PortalError("You asked for this refund, so another admin has to decide. Who has to approve is set under payment settings.", 403);
    await execute(`update "PortalRefund" set status = $3, "decidedBy" = $4, "decidedByName" = $5, "decidedAt" = now(), "decisionNote" = $6, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, refundId, approve ? "SENDING" : "DECLINED", user.id, actor.name, note], tx);
    await audit(user, tenantId, approve ? "REFUND_APPROVED" : "REFUND_DECLINED", "PORTAL_REFUND", refundId, { paymentId: payment.id, amountMinor: refund.amountMinor }, tx);
    if (approve && refund.method === "OFFLINE") await finishRefund(tx, charge, payment, refund, null, actor);
  });
  return afterDecision(tenantId, refundId);
}
/** Out of the transaction: the gateway is only called once the decision is safely written down. */
async function afterDecision(tenantId: string, refundId: string): Promise<RefundAsked> {
  await sendRefund(tenantId, refundId).catch(() => undefined); // Our round sends it again.
  deliverSoon(tenantId);
  const now = await runInWorkspace(tenantId, () => queryOne<{ status: RefundStatus }>(`select status from "PortalRefund" where "tenantId" = $1 and id = $2`, [tenantId, refundId]));
  return { id: refundId, status: now!.status, waiting: now!.status === "WAITING" };
}
async function refundById(tx: Queryable, tenantId: string, id: string, lock = false): Promise<RefundRow> {
  return (await queryOne<RefundRow>(`select ${refundCols()} from "PortalRefund" r where r."tenantId" = $1 and r.id = $2${lock ? " for update" : ""}`, [tenantId, id], tx))!;
}
/** The payment, if this person may open the submission it is for. */
export async function visiblePayment(client: Queryable | undefined, user: PortalUser, tenantId: string, id: string): Promise<PaymentRow> {
  const values: unknown[] = [tenantId, id], scope = submissionScopeSql(user, values);
  const row = await queryOne<PaymentRow>(`select ${paymentCols()} from "PortalPayment" p join "PortalSubmission" s on s."tenantId" = p."tenantId" and s.id = p."submissionId" where p."tenantId" = $1 and p.id = $2 and ${scope}`, values, client);
  if (!row) throw new PortalError("This payment doesn't exist, or you don't have access to it.", 404);
  return row;
}

async function loadRefund(tenantId: string, refundId: string) {
  const refund = await queryOne<RefundRow>(`select ${refundCols()} from "PortalRefund" r where r."tenantId" = $1 and r.id = $2`, [tenantId, refundId]);
  if (!refund || refund.method !== "GATEWAY") return null;
  const payment = (await queryOne<PaymentRow>(`select ${paymentCols()} from "PortalPayment" p where p."tenantId" = $1 and p.id = $2`, [tenantId, refund.paymentId]))!;
  const connection = await connectionById(tenantId, payment.connectionId!);
  if (!connection) return null;
  const ref: RefundRef = { reference: refund.reference, gatewayRefundId: refund.gatewayRefundId, amountMinor: refund.amountMinor, currency: refund.currency, payment: paymentRef(payment) };
  return { refund, payment, ref, ...gatewayOf(connection) };
}
/** Sends an approved refund to the gateway. One sender at a time; after a first try the gateway is asked before anything is sent again. */
export async function sendRefund(tenantId: string, refundId: string): Promise<Applied | "NOT_ASKED"> {
  return runInWorkspace(tenantId, async () => {
    const claimed = await queryOne<{ attempts: number }>(`update "PortalRefund" set attempts = attempts + 1, "sentAt" = now(), "checkedAt" = now() where "tenantId" = $1 and id = $2 and status = 'SENDING' and method = 'GATEWAY' and ("sentAt" is null or "sentAt" < now() - interval '2 minutes') returning attempts`, [tenantId, refundId]);
    if (!claimed) return "NOT_ASKED";
    const loaded = await loadRefund(tenantId, refundId);
    if (!loaded) return "NOT_ASKED";
    const { adapter, context, ref, payment } = loaded;
    if (!payment.gatewayPaymentId) {
      // Some messages don't carry the gateway's own number of the payment; its status does.
      const facts = await adapter.fetchStatus(context, ref.payment).catch((error) => { if (error instanceof GatewayError) return null; throw error; });
      if (!facts?.gatewayPaymentId) {
        // Tried again every round. Somebody hears of it once, so that it doesn't wait for ever without a word.
        await waitsWithoutNumber(tenantId, refundId, facts ? "The gateway doesn't tell its number of this payment, and without it the money can't be sent back." : "The gateway didn't answer.", !!facts);
        return "NOTHING_NEW";
      }
      await execute(`update "PortalPayment" set "gatewayPaymentId" = $3 where "tenantId" = $1 and id = $2`, [tenantId, payment.id, facts.gatewayPaymentId]);
      ref.payment.gatewayPaymentId = facts.gatewayPaymentId;
    }
    try {
      const known = claimed.attempts > 1 ? await adapter.fetchRefund(context, ref) : null;
      return await applyRefund(tenantId, refundId, known && known.state !== "NONE" ? known : await adapter.startRefund(context, ref));
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      // A clear no: nothing was given back. Without an answer nobody knows, so it stays "being sent" and is looked up next time.
      if (error.kind === "REFUSED" && error.status !== 401 && error.status !== 403) return applyRefund(tenantId, refundId, { state: "FAILED", gatewayRefundId: null, failure: error.message });
      await execute(`update "PortalRefund" set failure = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'SENDING'`, [tenantId, refundId, error.message]);
      return "NOTHING_NEW";
    }
  });
}
async function waitsWithoutNumber(tenantId: string, refundId: string, why: string, tell: boolean) {
  await execute(`update "PortalRefund" set failure = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'SENDING'`, [tenantId, refundId, why]);
  if (!tell) return;
  await withTransaction({ id: "", tenantId, roleId: null } as never, async (tx) => {
    const refund = await refundById(tx, tenantId, refundId);
    await noteChange(tx, changeOf("REVIEW", `refund-number:${refundId}`, await lockCharge(tx, tenantId, refund.chargeId), { paymentId: refund.paymentId, refundId, amountMinor: refund.amountMinor, currency: refund.currency, text: `A refund can't be sent yet. ${why} Give it back in the gateway's own dashboard, or ask them.` }));
  });
  deliverSoon(tenantId);
}
/** Asks the gateway how a refund is going. */
export async function checkRefund(tenantId: string, refundId: string, message?: MessageNote): Promise<Applied | "NOT_ASKED"> {
  return runInWorkspace(tenantId, async () => {
    const loaded = await loadRefund(tenantId, refundId);
    if (!loaded) return "NOT_ASKED";
    await execute(`update "PortalRefund" set "checkedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, refundId]);
    return applyRefund(tenantId, refundId, await loaded.adapter.fetchRefund(loaded.context, loaded.ref), { message });
  });
}
