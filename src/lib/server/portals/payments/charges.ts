import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import {
  addDays, chargeParts, chargeState, chargeTodoText, discountRefusal, discountValue, feeWhen, matchesSubjects, moneyOf, outstanding, splitByWeight, type DiscountRefusal, type DiscountRule, type DueWhen, type Instalment, type Subject, type Subjects,
} from "@/lib/portals/payments";
import type { SiteCharge, SiteFee, SiteSubmission } from "@/lib/portals/site-types";
import { PortalError } from "../errors";
import { changeOf, chargeCols, newId, noteChange, reading, SYSTEM, today, writeLedger, type Actor, type ChargeRow } from "./common";

// What a submission owes. A fee makes its charges once, with the amounts as they are that day; changing the fee later
// never changes them. Everything here can be called again without doing anything twice.

export type FeeRow = {
  id: string; tenantId: string; portalId: string | null; kind: string; name: string; description: string | null; amountMinor: number; currency: string; dueWhen: DueWhen; dueStageId: string | null; dueDays: number; neededToSubmit: boolean; holdStageId: string | null;
  instalments: Instalment[]; subjects: Subjects; gstOn: boolean; gstRateBp: number; sac: string | null; priceIncludesTax: boolean; position: number; isActive: boolean;
};
export const FEE_COLS = `f.id, f."tenantId", f."portalId", f.kind, f.name, f.description, f."amountMinor"::float8 as "amountMinor", f.currency, f."dueWhen", f."dueStageId", f."dueDays", f."neededToSubmit", f."holdStageId", f.instalments, f.subjects, f."gstOn", f."gstRateBp", f.sac, f."priceIncludesTax", f.position, f."isActive"`;
export type DiscountRow = DiscountRule & { id: string; tenantId: string; kind: string; name: string; code: string | null; isAutomatic: boolean };
export const DISCOUNT_COLS = `d.id, d."tenantId", d."portalId", d.kind, d.name, d.code, d."isAutomatic", d."percentBp", d."amountMinor"::float8 as "amountMinor", d.currency, d."maxAmountMinor"::float8 as "maxAmountMinor", d."validFrom"::text as "validFrom", d."validTo"::text as "validTo", d."maxUses", d."maxUsesPerPerson", d."feeIds", d.subjects, d."isActive"`;

export type ChargedSubmission = { id: string; tenantId: string; portalId: string; accountId: string; isTest: boolean; subject: Subject };
export type ChargeTrigger = "START" | "SUBMIT" | "STAGE";

/**
 * Makes the charges that are due now. START when it is begun and whenever its subject changes: a fee that no longer fits
 * is taken back (unless something was paid) and one that fits again returns. SUBMIT when it is sent in. STAGE with the
 * stage that was reached. A fee that is due before the form opens is made at the start, like one due while it is filled in.
 */
export async function ensureCharges(tx: Queryable, submission: ChargedSubmission, trigger: ChargeTrigger, stageId?: string | null): Promise<void> {
  const { tenantId, id, subject } = submission;
  await execute(`select pg_advisory_xact_lock(hashtext('portal-charges:' || $1))`, [id], tx);
  const day = await today(tenantId, tx);
  if (trigger !== "STAGE") { await fitToSubject(tx, submission, day); await refitDiscounts(tx, submission, day); }
  const values: unknown[] = [tenantId, submission.portalId];
  const when = trigger === "START" ? `f."dueWhen" in ('BEFORE_START', 'BEFORE_SUBMIT')` : trigger === "SUBMIT" ? `f."dueWhen" in ('BEFORE_START', 'BEFORE_SUBMIT', 'AFTER_SUBMIT')` : `f."dueWhen" = 'AT_STAGE' and f."dueStageId" = $3`;
  if (trigger === "STAGE") { if (!stageId) return; values.push(stageId); }
  // A fee that was made once is never made again, also when its instalments were changed since.
  const fees = (await query<FeeRow>(`select ${FEE_COLS} from "PortalFee" f where f."tenantId" = $1 and (f."portalId" is null or f."portalId" = $2) and f."isActive" and ${when}
     and not exists (select 1 from "PortalCharge" c where c."tenantId" = $1 and c."submissionId" = $${values.push(id)} and c."feeId" = f.id) order by f.position, f."createdAt"`, values, tx)).filter((fee) => matchesSubjects(fee.subjects, subject));
  for (const fee of fees) {
    const made: ChargeRow[] = [];
    for (const part of chargeParts(fee)) {
      const dueOn = (fee.dueWhen === "BEFORE_SUBMIT" || fee.dueWhen === "BEFORE_START") && part.dueDays === 0 ? null : addDays(day, part.dueDays);
      const row = await queryOne<ChargeRow>(
        `insert into "PortalCharge" as c (id, "tenantId", "portalId", "submissionId", "accountId", "isTest", "feeId", part, kind, name, description, currency, "amountMinor", "gstOn", "gstRateBp", sac, "priceIncludesTax", "taxMinor", "payableMinor", "neededToSubmit", "holdStageId", "dueOn", "opensForm", "createdAt")
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22::date, $23, clock_timestamp()) on conflict ("submissionId", "feeId", part) do nothing returning ${chargeCols()}`,
        [newId(), tenantId, submission.portalId, id, submission.accountId, submission.isTest, fee.id, part.part, fee.kind, part.name, fee.description, fee.currency, part.amountMinor, fee.gstOn, fee.gstRateBp, fee.sac, fee.priceIncludesTax, part.taxMinor, part.payableMinor,
          fee.neededToSubmit && part.part <= 1, fee.holdStageId, dueOn, fee.dueWhen === "BEFORE_START" && part.part <= 1], tx);
      if (row) made.push(row);
    }
    if (!made.length) continue;
    for (const charge of made) await writeLedger(tx, charge, { kind: "CHARGE", amountMinor: charge.payableMinor, day });
    const automatic = await query<DiscountRow>(`select ${DISCOUNT_COLS} from "PortalDiscount" d where d."tenantId" = $1 and d."isAutomatic" and d."isActive" order by d."createdAt", d.id for update`, [tenantId], tx);
    let charges = made;
    for (const discount of automatic) charges = (await giveDiscount(tx, { discount, charges, subject, day, actor: SYSTEM })).charges;
    for (const charge of charges.filter((entry) => outstanding(entry) > 0)) await noteChange(tx, changeOf("CHARGED", charge.id, charge, { amountMinor: outstanding(charge) }));
  }
}
/**
 * Discounts that belong to one choice go and come with it, on fees nobody paid anything on: a scholarship that gives
 * itself, and a code the person typed. What staff gave stays, and what staff took off doesn't come back.
 */
async function refitDiscounts(tx: Queryable, submission: ChargedSubmission, day: string) {
  const { tenantId, subject } = submission;
  const feeIds = await query<{ feeId: string }>(`select distinct "feeId" from "PortalCharge" where "tenantId" = $1 and "submissionId" = $2 and status in ('DUE', 'WAIVED') and "paidMinor" = 0 order by 1`, [tenantId, submission.id], tx);
  if (!feeIds.length) return;
  const automatic = await query<DiscountRow>(`select ${DISCOUNT_COLS} from "PortalDiscount" d where d."tenantId" = $1 and d."isAutomatic" and d."isActive" order by d."createdAt", d.id for update`, [tenantId], tx);
  for (const { feeId } of feeIds) {
    const about = { tenantId, submissionId: submission.id, feeId };
    let charges = await lockFeeCharges(tx, about, true);
    if (!charges.length) continue;
    const uses = await query<{ discountId: string; subjects: Subjects; removed: boolean; byStaff: boolean }>(
      `select u."discountId", d.subjects, u."removedAt" is not null as removed, coalesce(case when u."removedAt" is null then u."givenBy" else u."removedBy" end is not null, false) as "byStaff" from "PortalDiscountUse" u join "PortalDiscount" d on d."tenantId" = u."tenantId" and d.id = u."discountId" where u."tenantId" = $1 and u."chargeId" = any($2::text[])`, [tenantId, charges.map((charge) => charge.id)], tx);
    for (const discountId of new Set(uses.filter((use) => !use.removed && !use.byStaff && !matchesSubjects(use.subjects, subject)).map((use) => use.discountId))) charges = (await takeDiscountOff(tx, charges, discountId, day, SYSTEM)).charges;
    const settled = new Set(uses.filter((use) => use.removed && use.byStaff).map((use) => use.discountId));
    for (const discount of automatic) {
      const due = charges.filter((charge) => charge.status === "DUE");
      if (!due.length || settled.has(discount.id)) continue;
      const given = await giveDiscount(tx, { discount, charges: due, subject, day, actor: SYSTEM });
      charges = charges.map((charge) => given.charges.find((entry) => entry.id === charge.id) ?? charge);
    }
  }
}
/** Takes one discount off every charge it is on. Pages open for the old amount are closed; the caller locked the charges. */
export async function takeDiscountOff(tx: Queryable, charges: ChargeRow[], discountId: string, day: string, actor: Actor): Promise<{ charges: ChargeRow[]; closed: string[]; removed: number }> {
  const { tenantId } = charges[0], uses = await query<{ id: string; chargeId: string; amountMinor: number }>(`select id, "chargeId", "amountMinor"::float8 as "amountMinor" from "PortalDiscountUse" where "tenantId" = $1 and "discountId" = $2 and "chargeId" = any($3::text[]) and "removedAt" is null`, [tenantId, discountId, charges.map((charge) => charge.id)], tx);
  if (!uses.length) return { charges, closed: [], removed: 0 };
  const closed = await closeOpenPayments(tx, tenantId, charges.map((charge) => charge.id)), after = new Map(charges.map((charge) => [charge.id, charge]));
  for (const use of uses) {
    const charge = after.get(use.chargeId)!;
    after.set(charge.id, await reprice(tx, charge, Math.max(0, charge.discountMinor - use.amountMinor), day, actor, { discountId, removed: true }));
    await execute(`update "PortalDiscountUse" set "removedAt" = now(), "removedBy" = $3 where "tenantId" = $1 and id = $2`, [tenantId, use.id, actor.id], tx);
  }
  return { charges: charges.map((charge) => after.get(charge.id)!), closed, removed: uses.length };
}
/** A fee for one choice doesn't stay when the person chooses another, as long as nothing was paid or is on its way. */
async function fitToSubject(tx: Queryable, submission: ChargedSubmission, day: string) {
  const rows = await query<ChargeRow & { subjects: Subjects; busy: boolean }>(
    `select ${chargeCols()}, f.subjects, exists (select 1 from "PortalPayment" p where p."tenantId" = $1 and p."chargeId" = c.id and p.status = 'CHECKING') as busy
       from "PortalCharge" c join "PortalFee" f on f."tenantId" = c."tenantId" and f.id = c."feeId" where c."tenantId" = $1 and c."submissionId" = $2 and c."paidMinor" = 0 and c.status in ('DUE', 'CANCELLED') order by c.id for update of c`, [submission.tenantId, submission.id], tx);
  for (const row of rows) {
    const fits = matchesSubjects(row.subjects, submission.subject);
    if (fits === (row.status === "DUE") || row.busy) continue;
    await execute(`update "PortalCharge" set status = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [row.tenantId, row.id, fits ? "DUE" : "CANCELLED"], tx);
    if (!fits) await closeOpenPayments(tx, submission.tenantId, [row.id]);
    await writeLedger(tx, row, { kind: fits ? "RESTORED" : "CANCELLED", amountMinor: fits ? row.payableMinor : -row.payableMinor, day, details: { why: "SUBJECT" } });
  }
}
/** A payment page that is open for an amount that no longer holds. Money that comes in on it all the same is still seen. */
export async function closeOpenPayments(tx: Queryable, tenantId: string, chargeIds: string[]): Promise<string[]> {
  const rows = await query<{ id: string }>(`update "PortalPayment" set status = 'CANCELLED', "updatedAt" = now() where "tenantId" = $1 and "chargeId" = any($2::text[]) and status in ('CREATED', 'OPEN') returning id`, [tenantId, chargeIds], tx);
  return rows.map((row) => row.id);
}

/** For a submission that is over. The pages still have to be closed at the gateway, after the commit. */
export async function closeSubmissionPayments(tx: Queryable, tenantId: string, submissionIds: string[]): Promise<string[]> {
  const charges = await query<{ id: string }>(`select id from "PortalCharge" where "tenantId" = $1 and "submissionId" = any($2::text[])`, [tenantId, submissionIds], tx);
  return charges.length ? closeOpenPayments(tx, tenantId, charges.map((charge) => charge.id)) : [];
}

/** What is still to pay of a submission that is taken out: not owed any more, in the books as well. Part-paid fees stay as they are. */
export async function cancelOpenCharges(tx: Queryable, tenantId: string, submissionIds: string[]): Promise<string[]> {
  const pages = await closeSubmissionPayments(tx, tenantId, submissionIds), day = await today(tenantId, tx);
  const rows = await query<ChargeRow>(`update "PortalCharge" c set status = 'CANCELLED', "updatedAt" = now() where c."tenantId" = $1 and c."submissionId" = any($2::text[]) and c.status = 'DUE' and c."paidMinor" = 0 returning ${chargeCols()}`, [tenantId, submissionIds], tx);
  for (const row of rows) await writeLedger(tx, row, { kind: "CANCELLED", amountMinor: -row.payableMinor, day, details: { why: "ERASED" } });
  return pages;
}

export type DiscountGiven = { charges: ChargeRow[]; refusal: DiscountRefusal | "NOTHING_LEFT" | "ALREADY" | null; amountMinor: number; closed: string[] };
/** Takes one discount off the charges of one fee. The charges and the discount are locked by the caller; nothing of the fee is paid yet. */
export async function giveDiscount(tx: Queryable, input: { discount: DiscountRow; charges: ChargeRow[]; subject: Subject; day: string; actor: Actor }): Promise<DiscountGiven> {
  const { discount, charges, day } = input, first = charges[0], tenantId = first.tenantId;
  const no = (refusal: DiscountGiven["refusal"]): DiscountGiven => ({ charges, refusal, amountMinor: 0, closed: [] });
  // A use is one fee of one submission, whatever number of instalments it has; practice uses don't count for real ones.
  const used = await queryOne<{ uses: number; own: number; here: boolean }>(
    `select count(distinct (u."submissionId", u."feeId"))::int as uses, (count(distinct (u."submissionId", u."feeId")) filter (where u."accountId" = $4))::int as own, coalesce(bool_or(u."chargeId" = any($5::text[])), false) as here
       from "PortalDiscountUse" u join "PortalCharge" c on c."tenantId" = u."tenantId" and c.id = u."chargeId" and c.status <> 'CANCELLED' where u."tenantId" = $1 and u."discountId" = $2 and u."isTest" = $3 and u."removedAt" is null`, [tenantId, discount.id, first.isTest, first.accountId, charges.map((charge) => charge.id)], tx);
  if (used!.here) return no("ALREADY");
  const refusal = discountRefusal(discount, { day, feeId: first.feeId, portalId: first.portalId, currency: first.currency, subject: input.subject, uses: used!.uses, usesByPerson: used!.own });
  if (refusal) return no(refusal);
  const amountMinor = discountValue(discount, charges.reduce((sum, charge) => sum + charge.amountMinor, 0), charges.reduce((sum, charge) => sum + charge.discountMinor, 0));
  if (amountMinor <= 0) return no("NOTHING_LEFT");
  const shares = splitByWeight(amountMinor, charges.map((charge) => charge.amountMinor - charge.discountMinor));
  const closed = await closeOpenPayments(tx, tenantId, charges.map((charge) => charge.id));
  const after: ChargeRow[] = [];
  for (const [index, charge] of charges.entries()) {
    if (shares[index] <= 0) { after.push(charge); continue; }
    after.push(await reprice(tx, charge, charge.discountMinor + shares[index], day, input.actor, { discountId: discount.id, name: discount.name }));
    await execute(`insert into "PortalDiscountUse" (id, "tenantId", "discountId", "chargeId", "submissionId", "feeId", "accountId", "isTest", "amountMinor", "givenBy", "givenByName") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [newId(), tenantId, discount.id, charge.id, charge.submissionId, charge.feeId, charge.accountId, charge.isTest, shares[index], input.actor.id, input.actor.name], tx);
  }
  return { charges: after, refusal: null, amountMinor, closed };
}
export async function reprice(tx: Queryable, charge: ChargeRow, discountMinor: number, day: string, actor: Actor, details: Record<string, unknown>): Promise<ChargeRow> {
  const money = moneyOf({ ...charge, discountMinor });
  // Nothing left to pay: the fee isn't needed any more. The other way round it is due again.
  const status = money.payableMinor === 0 ? "WAIVED" : "DUE";
  await execute(`update "PortalCharge" set "discountMinor" = $3, "taxMinor" = $4, "payableMinor" = $5, status = $6, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [charge.tenantId, charge.id, discountMinor, money.taxMinor, money.payableMinor, status], tx);
  await writeLedger(tx, charge, { kind: "DISCOUNT", amountMinor: money.payableMinor - charge.payableMinor, day, actor, details });
  return { ...charge, discountMinor, taxMinor: money.taxMinor, payableMinor: money.payableMinor, status };
}

/** A code the person typed: it goes over everything still to pay of that fee. */
export async function voucherByCode(tx: Queryable, tenantId: string, code: string) {
  return queryOne<DiscountRow>(`select ${DISCOUNT_COLS} from "PortalDiscount" d where d."tenantId" = $1 and d.code = $2 and d.kind = 'VOUCHER' for update`, [tenantId, code], tx);
}
/**
 * The charges of one fee that a discount can still go over; empty once something is paid or on its way.
 * `withNothingLeft`: those a discount brought to nothing as well, which come back when it is taken off. One that staff let go never does.
 */
export async function lockFeeCharges(tx: Queryable, charge: Pick<ChargeRow, "tenantId" | "submissionId" | "feeId">, withNothingLeft = false): Promise<ChargeRow[]> {
  const rows = await query<ChargeRow & { busy: boolean }>(
    `select ${chargeCols()}, exists (select 1 from "PortalPayment" p where p."tenantId" = $1 and p."chargeId" = c.id and p.status = 'CHECKING') as busy from "PortalCharge" c
      where c."tenantId" = $1 and c."submissionId" = $2 and c."feeId" = $3 and c.status <> 'CANCELLED' and (c.status <> 'WAIVED' or ($4 and c."waivedMinor" = 0)) order by c.part for update of c`, [charge.tenantId, charge.submissionId, charge.feeId, withNothingLeft], tx);
  return rows.some((row) => row.busy || row.paidMinor > 0 || (row.status !== "DUE" && row.status !== "WAIVED")) ? [] : rows;
}

// ---- What the coordinator's submission code asks ----------------------------------------------------------------
type SiteRow = ChargeRow & { checking: boolean; submissionStatus: string; receipts: Array<{ id: string; number: string; kind: string; issuedAt: string }> };
/** Withdrawn, or closed by staff: nobody pays for it any more. */
export const isOver = (submissionStatus: string) => submissionStatus === "WITHDRAWN" || submissionStatus === "CLOSED";
const shown = (row: SiteRow, day: string): SiteCharge => ({
  id: row.id, submissionId: row.submissionId, feeId: row.feeId, part: row.part, opensForm: row.opensForm, name: row.name, amountMinor: row.amountMinor, discountMinor: row.discountMinor, taxMinor: row.taxMinor, payableMinor: row.payableMinor - (row.status === "WAIVED" ? 0 : row.waivedMinor), paidMinor: row.paidMinor, currency: row.currency,
  dueOn: row.dueOn, state: chargeState(row, day, row.checking), needed: row.neededToSubmit, canPay: outstanding(row) > 0 && !row.checking && !isOver(row.submissionStatus),
  receipts: row.receipts.map((receipt) => ({ ...receipt, kind: receipt.kind === "REFUND_NOTE" ? "CREDIT_NOTE" : receipt.kind }) as SiteCharge["receipts"][number]),
});
// Somebody who came back from the gateway without an answer isn't asked to pay twice; after an hour they may try again.
export const CHECKING_SQL = `exists (select 1 from "PortalPayment" p where p."tenantId" = c."tenantId" and p."chargeId" = c.id and p.status = 'CHECKING' and p."createdAt" > now() - interval '60 minutes')`;
const SITE_SQL = `select ${chargeCols()}, ${CHECKING_SQL} as checking, s.status as "submissionStatus",
    coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'number', r.number, 'kind', r.kind, 'issuedAt', r."createdAt") order by r."createdAt", r.number) from "PortalReceipt" r where r."tenantId" = c."tenantId" and r."chargeId" = c.id), '[]'::jsonb) as receipts
  from "PortalCharge" c join "PortalSubmission" s on s."tenantId" = c."tenantId" and s.id = c."submissionId"`;
const SITE_ORDER = `order by c."dueOn" nulls first, c."createdAt", c.part`;

export async function chargesForSubmission(tx: Queryable | null | undefined, tenantId: string, submissionId: string): Promise<SiteCharge[]> {
  return reading(tenantId, tx, async (client) => {
    const rows = await query<SiteRow>(`${SITE_SQL} where c."tenantId" = $1 and c."submissionId" = $2 and c.status <> 'CANCELLED' ${SITE_ORDER}`, [tenantId, submissionId], client);
    if (!rows.length) return [];
    const day = await today(tenantId, client);
    return rows.map((row) => shown(row, day));
  });
}
/** Everything one person of a portal owes: their own, and what a partner filled in for others. */
export async function chargesForAccount(tenantId: string, accountId: string): Promise<SiteCharge[]> {
  return reading(tenantId, null, async (client) => {
    const rows = await query<SiteRow>(`${SITE_SQL} where c."tenantId" = $1 and (s."accountId" = $2 or s."partnerAccountId" = $2) and c.status <> 'CANCELLED' ${SITE_ORDER} limit 500`, [tenantId, accountId], client);
    const day = await today(tenantId, client);
    return rows.map((row) => shown(row, day));
  });
}
/** What has to be paid first. SUBMIT: before it can be sent in. STAGE: before it can move to `stageId`. Empty: go ahead. */
export async function unpaidNeeded(tenantId: string, submissionId: string, what: "SUBMIT" | "STAGE", stageId?: string | null, client?: Queryable): Promise<SiteCharge[]> {
  if (what === "STAGE" && !stageId) return [];
  return reading(tenantId, client, async (db) => {
    const day = await today(tenantId, db);
    // Of a fee in instalments the first has to be in, and any other whose day has come.
    const where = what === "SUBMIT" ? `c."neededToSubmit"` : `c."holdStageId" = $3 and (c.part <= 1 or c."dueOn" <= $4::date)`;
    const rows = await query<SiteRow>(`${SITE_SQL} where c."tenantId" = $1 and c."submissionId" = $2 and c.status in ('DUE', 'PARTLY_PAID') and ${where} ${SITE_ORDER}`, what === "SUBMIT" ? [tenantId, submissionId] : [tenantId, submissionId, stageId, day], db);
    return rows.map((row) => shown(row, day));
  });
}
/** For the table of fees on a page: what each costs in all, with tax. */
export async function feesForPortal(tenantId: string, portalId: string, programId?: string | null): Promise<SiteFee[]> {
  return reading(tenantId, null, async (client) => {
    const fees = await query<FeeRow>(`select ${FEE_COLS} from "PortalFee" f where f."tenantId" = $1 and (f."portalId" is null or f."portalId" = $2) and f."isActive" order by f.position, f."createdAt"`, [tenantId, portalId], client);
    return fees.filter((fee) => !programId || matchesSubjects(fee.subjects, { programId }))
      .map((fee) => ({ id: fee.id, name: fee.name, description: fee.description, amountMinor: chargeParts(fee).reduce((sum, part) => sum + part.payableMinor, 0), currency: fee.currency, when: feeWhen(fee) }));
  });
}
/** The payments each submission still waits for, for its list of things to do. */
export async function chargeTodo(tenantId: string, submissionIds: string[], client?: Queryable): Promise<Map<string, SiteSubmission["todo"]>> {
  const todo = new Map<string, SiteSubmission["todo"]>();
  if (!submissionIds.length) return todo;
  await reading(tenantId, client, async (db) => {
    const rows = await query<SiteRow>(`${SITE_SQL} where c."tenantId" = $1 and c."submissionId" = any($2::text[]) and c.status in ('DUE', 'PARTLY_PAID') ${SITE_ORDER}`, [tenantId, submissionIds], db);
    if (!rows.length) return;
    const day = await today(tenantId, db);
    for (const charge of rows.map((row) => shown(row, day))) if (charge.canPay) todo.set(charge.submissionId, [...(todo.get(charge.submissionId) ?? []), { kind: "PAYMENT", text: chargeTodoText(charge) }]);
  });
  return todo;
}
export const subjectOf = async (tx: Queryable, tenantId: string, submissionId: string): Promise<Subject> =>
  (await queryOne<{ subject: Subject }>(`select subject from "PortalSubmission" where "tenantId" = $1 and id = $2`, [tenantId, submissionId], tx))?.subject ?? {};
export const notNow = () => new PortalError("Something was already paid on this fee, or a payment is being checked. It can't be changed now.", 409);
/** When somebody's data is erased: how to reach them goes. The money records and their receipts stay, as the tax law asks. */
export const erasePayerContact = (tx: Queryable, tenantId: string, accountId: string) => execute(`update "PortalPayment" set payer = payer - 'contact', "updatedAt" = now() where "tenantId" = $1 and "accountId" = $2 and payer ? 'contact'`, [tenantId, accountId], tx);
