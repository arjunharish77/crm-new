import { randomBytes } from "node:crypto";
import { z } from "zod";
import { execute, queryOne } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { formatMoney, isDay, OFFLINE_METHODS, outstanding, payerSchema, statusAfterPayment } from "@/lib/portals/payments";
import { assertPortals, submissionScopeSql, type PortalUser } from "../access";
import { PortalError, portalInputError } from "../errors";
import { hashToken, siteOrigin } from "../site";
import { countReviewed, putOnCharge } from "./apply";
import { closeOpenPayments, DISCOUNT_COLS, giveDiscount, isOver, lockFeeCharges, notNow, subjectOf, takeDiscountOff, type DiscountRow } from "./charges";
import { actorOf, assertPersonDecides, audit, changeOf, chargeCols, chargeNotFound, deliverSoon, lockCharge, newId, newReference, noteChange, paymentCols, today, writeLedger, type ChargeRow, type PaymentRow } from "./common";
import { closePagesAtGateway } from "./orders";
import { visiblePayment } from "./refunds";

// What staff do on one fee of one submission: write down money that came another way, let it go, take something off,
// move its day, or send somebody a link to pay it.

const parse = <T extends z.ZodType>(schema: T, raw: unknown): z.output<T> => { const parsed = schema.safeParse(raw); if (!parsed.success) throw portalInputError(parsed.error); return parsed.data; };

/** The charge, locked, if this person may open its submission; then the work; then any page that was open for it is closed at the gateway. */
async function onCharge<T>(user: PortalUser, chargeId: string, work: (tx: TransactionClient, charge: ChargeRow, day: string, closed: string[]) => Promise<T>): Promise<T> {
  const tenantId = await assertPortals(user, "full");
  assertPersonDecides(user);
  const closed: string[] = [];
  const result = await withTransaction(user as never, async (tx) => {
    await seeCharge(user, tenantId, chargeId, tx);
    return work(tx, await lockCharge(tx, tenantId, chargeId), await today(tenantId, tx), closed);
  });
  deliverSoon(tenantId);
  void closePagesAtGateway(tenantId, closed).catch(() => undefined);
  return result;
}
export async function seeCharge(user: PortalUser, tenantId: string, id: string, tx?: TransactionClient): Promise<ChargeRow> {
  const values: unknown[] = [tenantId, id], scope = submissionScopeSql(user, values);
  const row = await queryOne<ChargeRow>(`select ${chargeCols()} from "PortalCharge" c join "PortalSubmission" s on s."tenantId" = c."tenantId" and s.id = c."submissionId" where c."tenantId" = $1 and c.id = $2 and ${scope}`, values, tx);
  if (!row) throw chargeNotFound();
  return row;
}

const note = z.string().trim().max(1000);
const offlineInput = z.strictObject({
  amountMinor: z.number({ error: "Type an amount." }).int().min(1, "Type an amount."), method: z.enum(OFFLINE_METHODS), offlineReference: z.string().trim().max(200).nullish().transform((value) => value || null), note: note.nullish().transform((value) => value || null),
  payer: payerSchema.optional(), requestKey: z.string().min(8).max(100),
}).superRefine((input, context) => { if (input.method !== "CASH" && !input.offlineReference) context.addIssue({ code: "custom", path: ["offlineReference"], message: "Type its number, so it can be found again." }); });
export async function recordOffline(user: PortalUser, chargeId: string, raw: unknown): Promise<{ paymentId: string }> {
  const input = parse(offlineInput, raw), actor = actorOf(user);
  return onCharge(user, chargeId, async (tx, charge, day, closed) => {
    const again = await queryOne<{ id: string }>(`select id from "PortalPayment" where "tenantId" = $1 and "chargeId" = $2 and "requestKey" = $3`, [charge.tenantId, charge.id, input.requestKey], tx);
    if (again) return { paymentId: again.id };
    const left = outstanding(charge);
    if (input.amountMinor > left) throw new PortalError(left ? `Only ${formatMoney(left, charge.currency)} is still open.` : "Nothing is open on this fee.", 409, { fields: { amountMinor: "This is more than what is open." } });
    const busy = await queryOne(`select id from "PortalPayment" where "tenantId" = $1 and "chargeId" = $2 and status = 'CHECKING' and "createdAt" > now() - interval '60 minutes' limit 1`, [charge.tenantId, charge.id], tx);
    if (busy) throw new PortalError("An online payment for this fee is being checked right now. Wait for its result first.", 409);
    // Before the row below, which isn't waiting for anybody.
    closed.push(...await closeOpenPayments(tx, charge.tenantId, [charge.id]));
    const id = newId();
    await execute(
      `insert into "PortalPayment" (id, "tenantId", "portalId", "submissionId", "chargeId", "accountId", "isTest", provider, reference, "amountMinor", currency, status, "receivedMinor", "receivedCurrency", method, payer, "offlineReference", note, "recordedBy", "recordedByName", "requestKey", "paidAt")
       values ($1, $2, $3, $4, $5, $6, $7, 'OFFLINE', $8, $9, $10, 'PAID', $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, now())`,
      [id, charge.tenantId, charge.portalId, charge.submissionId, charge.id, charge.accountId, charge.isTest, newReference("P"), input.amountMinor, charge.currency, input.method, JSON.stringify(input.payer ?? {}), input.offlineReference, input.note, user.id, actor.name, input.requestKey], tx);
    const payment = (await queryOne<PaymentRow>(`select ${paymentCols()} from "PortalPayment" p where p."tenantId" = $1 and p.id = $2`, [charge.tenantId, id], tx))!;
    await writeLedger(tx, charge, { kind: "PAYMENT", amountMinor: input.amountMinor, payment, day, actor });
    await putOnCharge(tx, charge, payment, input.amountMinor, day);
    await audit(user, charge.tenantId, "PAYMENT_RECORDED", "PORTAL_PAYMENT", id, { chargeId, amountMinor: input.amountMinor, currency: charge.currency, method: input.method }, tx);
    return { paymentId: id };
  });
}

export async function waiveCharge(user: PortalUser, chargeId: string, raw: unknown): Promise<void> {
  const input = parse(z.strictObject({ note: note.min(3, "Say why.") }), raw);
  await onCharge(user, chargeId, async (tx, charge, day, closed) => {
    const left = outstanding(charge);
    if (!left) throw new PortalError("Nothing is open on this fee.", 409);
    closed.push(...await closeOpenPayments(tx, charge.tenantId, [charge.id]));
    const status = charge.paidMinor > 0 ? "PAID" : "WAIVED";
    await execute(`update "PortalCharge" set "waivedMinor" = "waivedMinor" + $3, status = $4, note = $5, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [charge.tenantId, charge.id, left, status, input.note], tx);
    await writeLedger(tx, charge, { kind: "WAIVED", amountMinor: -left, day, actor: actorOf(user), details: { note: input.note } });
    await audit(user, charge.tenantId, "FEE_WAIVED", "PORTAL_CHARGE", charge.id, { amountMinor: left, note: input.note }, tx);
    // Waived, asked for again and waived again are two pieces of news.
    await noteChange(tx, changeOf("WAIVED", `${charge.id}:${newId()}`, charge, { amountMinor: left, text: input.note }));
  });
}
/** Takes a waiver back. */
export async function askAgain(user: PortalUser, chargeId: string): Promise<void> {
  await onCharge(user, chargeId, async (tx, charge, day) => {
    if (!charge.waivedMinor || !["WAIVED", "PAID"].includes(charge.status)) throw new PortalError("This fee wasn't waived.", 409);
    await execute(`update "PortalCharge" set "waivedMinor" = 0, status = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [charge.tenantId, charge.id, statusAfterPayment({ ...charge, waivedMinor: 0 }, charge.paidMinor)], tx);
    await writeLedger(tx, charge, { kind: "RESTORED", amountMinor: charge.waivedMinor, day, actor: actorOf(user) });
    await audit(user, charge.tenantId, "FEE_ASKED_AGAIN", "PORTAL_CHARGE", charge.id, { amountMinor: charge.waivedMinor }, tx);
  });
}
export async function moveDueDay(user: PortalUser, chargeId: string, raw: unknown): Promise<void> {
  const { dueOn } = parse(z.strictObject({ dueOn: z.string().refine(isDay, "Choose a date.").nullable() }), raw);
  await onCharge(user, chargeId, async (tx, charge) => {
    if (!outstanding(charge)) throw new PortalError("Nothing is open on this fee.", 409);
    await execute(`update "PortalCharge" set "dueOn" = $3::date, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [charge.tenantId, charge.id, dueOn], tx);
    await audit(user, charge.tenantId, "FEE_DUE_DAY", "PORTAL_CHARGE", charge.id, { before: charge.dueOn, after: dueOn }, tx);
  });
}
const REFUSED: Record<string, string> = {
  OFF: "This discount is switched off.", NOT_YET: "This discount hasn't started yet.", OVER: "This discount is over.", OTHER_FEE: "This discount isn't for this fee.", OTHER_CURRENCY: "This discount is in another currency.",
  USED_UP: "This discount has been given as often as it may be.", USED_BY_YOU: "This person already had this discount as often as they may.", NOTHING_LEFT: "Nothing is left to take off.", ALREADY: "This fee already has this discount.",
};
export async function discountCharge(user: PortalUser, chargeId: string, raw: unknown): Promise<{ amountMinor: number }> {
  const { discountId } = parse(z.strictObject({ discountId: z.string().min(1).max(64) }), raw);
  return onCharge(user, chargeId, async (tx, charge, day, closed) => {
    if (charge.paidMinor > 0 || charge.status !== "DUE" || await checking(tx, charge)) throw notNow();
    const discount = await queryOne<DiscountRow>(`select ${DISCOUNT_COLS} from "PortalDiscount" d where d."tenantId" = $1 and d.id = $2 for update`, [charge.tenantId, discountId], tx);
    if (!discount) throw new PortalError("This discount isn't there any more.", 404);
    const given = await giveDiscount(tx, { discount, charges: [charge], subject: await subjectOf(tx, charge.tenantId, charge.submissionId), day, actor: actorOf(user) });
    if (given.refusal) throw new PortalError(REFUSED[given.refusal], 409);
    closed.push(...given.closed);
    await audit(user, charge.tenantId, "FEE_DISCOUNTED", "PORTAL_CHARGE", charge.id, { discountId, amountMinor: given.amountMinor }, tx);
    return { amountMinor: given.amountMinor };
  });
}
const checking = (tx: TransactionClient, charge: ChargeRow) => queryOne(`select id from "PortalPayment" where "tenantId" = $1 and "chargeId" = $2 and status = 'CHECKING' limit 1`, [charge.tenantId, charge.id], tx);
/** Takes a discount or voucher off again, for the whole fee it was given on. */
export async function removeDiscount(user: PortalUser, chargeId: string, raw: unknown): Promise<void> {
  const { discountId } = parse(z.strictObject({ discountId: z.string().min(1).max(64) }), raw);
  await onCharge(user, chargeId, async (tx, charge, day, closed) => {
    // Instalments that the discount brought to nothing are "not needed"; they all come back with this.
    const rows = await lockFeeCharges(tx, charge, true);
    if (!rows.some((row) => row.id === charge.id)) throw notNow();
    const off = await takeDiscountOff(tx, rows, discountId, day, actorOf(user));
    if (!off.removed) throw new PortalError("This fee doesn't have this discount.", 409);
    closed.push(...off.closed);
    await audit(user, charge.tenantId, "FEE_DISCOUNT_REMOVED", "PORTAL_CHARGE", charge.id, { discountId }, tx);
  });
}
/** "Count it for this fee": money that needed a look. */
export async function countPayment(user: PortalUser, paymentId: string): Promise<void> {
  const tenantId = await assertPortals(user, "full");
  assertPersonDecides(user);
  await visiblePayment(undefined, user, tenantId, paymentId);
  await countReviewed(tenantId, paymentId, actorOf(user), async (tx) => { await audit(user, tenantId, "PAYMENT_COUNTED", "PORTAL_PAYMENT", paymentId, {}, tx); });
}

// ---- A link to pay one fee with ---------------------------------------------------------------------------------
/** For the person or for somebody who pays for them (a parent, a company). Whoever has it sees the fee's name and amount, and nothing else. */
export async function createPaymentLink(user: PortalUser, chargeId: string, raw: unknown): Promise<{ url: string; expiresAt: string }> {
  const tenantId = await assertPortals(user, "read"), { days } = parse(z.strictObject({ days: z.number().int().min(1).max(90).default(14) }), raw ?? {});
  const charge = await seeCharge(user, tenantId, chargeId);
  if (!outstanding(charge)) throw new PortalError("Nothing is open on this fee.", 409);
  const about = await queryOne<{ status: string }>(`select status from "PortalSubmission" where "tenantId" = $1 and id = $2`, [tenantId, charge.submissionId]);
  if (!about || isOver(about.status)) throw new PortalError("This was withdrawn or closed, so nobody can pay for it.", 409);
  const host = await queryOne<{ hostname: string }>(`select hostname from "PortalDomain" where "tenantId" = $1 and "portalId" = $2 and environment = $3 and "isMain" and status = 'CONNECTED'`, [tenantId, charge.portalId, charge.isTest ? "STAGING" : "LIVE"]);
  if (!host) throw new PortalError("This portal has no working web address yet, so there is no page to pay on.", 409);
  const token = randomBytes(24).toString("base64url");
  const row = await queryOne<{ expiresAt: Date }>(`insert into "PortalPaymentLink" (id, "tenantId", "chargeId", "tokenHash", "expiresAt", "createdBy") values ($1, $2, $3, $4, now() + make_interval(days => $5), $6) returning "expiresAt"`, [newId(), tenantId, chargeId, hashToken(token), days, user.id]);
  await audit(user, tenantId, "PAYMENT_LINK_MADE", "PORTAL_CHARGE", chargeId, { days });
  return { url: `${siteOrigin(host.hostname)}/pay/${token}`, expiresAt: row!.expiresAt.toISOString() };
}
