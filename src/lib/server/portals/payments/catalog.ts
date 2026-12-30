import { z } from "zod";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { discountInputSchema, feeInputSchema, gstReady, paymentSettingsSchema, type DiscountInput, type FeeInput } from "@/lib/portals/payments";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { assertPortals, findPortal, isPortalAdmin, mayUsePortals, type PortalUser } from "../access";
import { PortalError, portalInputError } from "../errors";
import { DISCOUNT_COLS, FEE_COLS, type DiscountRow, type FeeRow } from "./charges";
import { assertAdmin, assertPersonDecides, audit, newId, readSettings } from "./common";

// Fees, discounts, vouchers and the workspace's payment settings. A fee that somebody already owes is never deleted, only
// put away; what they owe stays as it was.

const parse = <T extends z.ZodType>(schema: T, raw: unknown): z.output<T> => { const parsed = schema.safeParse(raw); if (!parsed.success) throw portalInputError(parsed.error); return parsed.data; };
const MOST = 1000;
async function changing<T>(user: PortalUser, work: (tx: TransactionClient, tenantId: string) => Promise<T>): Promise<T> {
  const tenantId = await assertPortals(user, "full");
  return withTransaction(user as never, (tx) => work(tx, tenantId));
}
const ofPortal = (portalId: string | null | undefined, alias: string, values: unknown[]) => (portalId ? (values.push(portalId), ` and (${alias}."portalId" is null or ${alias}."portalId" = $${values.length})`) : "");

// ---- Fees -----------------------------------------------------------------------------------------------------
export type FeeView = FeeRow & { usedBy: number; portalName: string | null };
export async function listFees(user: PortalUser, portalId: string | null) {
  const tenantId = await assertPortals(user, "read"), values: unknown[] = [tenantId], where = ofPortal(portalId, "f", values);
  const fees = await query<FeeView>(`select ${FEE_COLS}, p.name as "portalName", (select count(*)::int from "PortalCharge" c where c."tenantId" = $1 and c."feeId" = f.id and not c."isTest" and c.status <> 'CANCELLED') as "usedBy"
    from "PortalFee" f left join "Portal" p on p."tenantId" = f."tenantId" and p.id = f."portalId" where f."tenantId" = $1${where} order by f."isActive" desc, f.position, f."createdAt"`, values);
  return { fees, canChange: mayUsePortals(user, "full"), gstReady: gstReady(await readSettings(tenantId)) };
}
async function checkFee(tx: Queryable, tenantId: string, fee: FeeInput) {
  if (fee.portalId) await findPortal(tenantId, fee.portalId, tx);
  if (fee.gstOn && !gstReady(await readSettings(tenantId, tx))) throw new PortalError("Fill in the legal name, GSTIN, state and address under payment settings first. A tax invoice needs them.", 409, { fields: { gstOn: "Payment settings aren't complete." } });
}
const feeValues = (fee: FeeInput) => [fee.portalId, fee.kind, fee.name, fee.description, fee.amountMinor, fee.currency, fee.dueWhen, fee.dueWhen === "AT_STAGE" ? fee.dueStageId : null, fee.dueDays, fee.neededToSubmit, fee.holdStageId, jsonbParam(fee.instalments), jsonbParam(fee.subjects), fee.gstOn, fee.gstRateBp, fee.sac, fee.priceIncludesTax, fee.position, fee.isActive];
const FEE_WRITE = `"portalId", kind, name, description, "amountMinor", currency, "dueWhen", "dueStageId", "dueDays", "neededToSubmit", "holdStageId", instalments, subjects, "gstOn", "gstRateBp", sac, "priceIncludesTax", position, "isActive"`;
const JSONB = new Set([12, 13]);
const places = (from: number, count: number, json: Set<number>) => Array.from({ length: count }, (_, index) => `$${from + index}${json.has(index + 1) ? "::jsonb" : ""}`).join(", ");
export function createFee(user: PortalUser, raw: unknown) {
  return changing(user, async (tx, tenantId) => {
    const fee = parse(feeInputSchema, raw), id = newId();
    await checkFee(tx, tenantId, fee);
    if ((await queryOne<{ n: number }>(`select count(*)::int as n from "PortalFee" where "tenantId" = $1`, [tenantId], tx))!.n >= MOST) throw new PortalError(`There can be at most ${MOST} fees. Delete some that aren't used.`, 409);
    await execute(`insert into "PortalFee" (id, "tenantId", "createdBy", ${FEE_WRITE}) values ($1, $2, $3, ${places(4, 19, JSONB)})`, [id, tenantId, user.id, ...feeValues(fee)], tx);
    await audit(user, tenantId, "FEE_ADDED", "PORTAL_FEE", id, { name: fee.name, amountMinor: fee.amountMinor, currency: fee.currency, dueWhen: fee.dueWhen }, tx);
    return { id };
  });
}
export function changeFee(user: PortalUser, id: string, raw: unknown) {
  return changing(user, async (tx, tenantId) => {
    const fee = parse(feeInputSchema, raw), before = await queryOne<FeeRow>(`select ${FEE_COLS} from "PortalFee" f where f."tenantId" = $1 and f.id = $2 for update`, [tenantId, id], tx);
    if (!before) throw new PortalError("This fee isn't there any more.", 404);
    await checkFee(tx, tenantId, fee);
    await execute(`update "PortalFee" set (${FEE_WRITE}) = (${places(3, 19, JSONB)}), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id, ...feeValues(fee)], tx);
    await audit(user, tenantId, "FEE_CHANGED", "PORTAL_FEE", id, { before: { name: before.name, amountMinor: before.amountMinor, isActive: before.isActive }, name: fee.name, amountMinor: fee.amountMinor, currency: fee.currency, dueWhen: fee.dueWhen, isActive: fee.isActive }, tx);
    return { id };
  });
}
export function deleteFee(user: PortalUser, id: string) {
  return changing(user, async (tx, tenantId) => {
    const row = await queryOne<{ used: boolean }>(`select exists (select 1 from "PortalCharge" c where c."tenantId" = $1 and c."feeId" = f.id) as used from "PortalFee" f where f."tenantId" = $1 and f.id = $2 for update of f`, [tenantId, id], tx);
    if (!row) throw new PortalError("This fee isn't there any more.", 404);
    if (row.used) await execute(`update "PortalFee" set "isActive" = false, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id], tx);
    else await execute(`delete from "PortalFee" where "tenantId" = $1 and id = $2`, [tenantId, id], tx);
    await audit(user, tenantId, row.used ? "FEE_PUT_AWAY" : "FEE_DELETED", "PORTAL_FEE", id, {}, tx);
    return { deleted: !row.used };
  });
}

// ---- Discounts and vouchers -----------------------------------------------------------------------------------
export type DiscountView = DiscountRow & { uses: number; givenMinor: number; portalName: string | null };
export async function listDiscounts(user: PortalUser, portalId: string | null) {
  const tenantId = await assertPortals(user, "read"), values: unknown[] = [tenantId], where = ofPortal(portalId, "d", values);
  const discounts = await query<DiscountView>(
    `select ${DISCOUNT_COLS}, p.name as "portalName", coalesce(u.uses, 0)::int as uses, coalesce(u.given, 0)::float8 as "givenMinor" from "PortalDiscount" d left join "Portal" p on p."tenantId" = d."tenantId" and p.id = d."portalId"
       left join lateral (select count(distinct (x."submissionId", x."feeId")) as uses, sum(x."amountMinor") as given from "PortalDiscountUse" x join "PortalCharge" c on c."tenantId" = x."tenantId" and c.id = x."chargeId" and c.status <> 'CANCELLED' where x."tenantId" = $1 and x."discountId" = d.id and x."removedAt" is null and not x."isTest") u on true
      where d."tenantId" = $1${where} order by d."isActive" desc, d."createdAt" desc`, values);
  return { discounts, canChange: mayUsePortals(user, "full") };
}
const discountValues = (entry: DiscountInput) => [entry.portalId, entry.kind, entry.name, entry.code, entry.isAutomatic, entry.percentBp, entry.amountMinor, entry.currency, entry.maxAmountMinor, entry.validFrom, entry.validTo, entry.maxUses, entry.maxUsesPerPerson, entry.feeIds, jsonbParam(entry.subjects), entry.isActive];
const DISCOUNT_WRITE = `"portalId", kind, name, code, "isAutomatic", "percentBp", "amountMinor", currency, "maxAmountMinor", "validFrom", "validTo", "maxUses", "maxUsesPerPerson", "feeIds", subjects, "isActive"`;
async function checkDiscount(tx: Queryable, tenantId: string, entry: DiscountInput, id: string | null) {
  if (entry.portalId) await findPortal(tenantId, entry.portalId, tx);
  if (entry.feeIds.length && (await query(`select id from "PortalFee" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, entry.feeIds], tx)).length !== new Set(entry.feeIds).size) throw new PortalError("One of the chosen fees isn't there any more.", 400, { fields: { feeIds: "Choose the fees again." } });
  if (entry.code && await queryOne(`select id from "PortalDiscount" where "tenantId" = $1 and code = $2 and id is distinct from $3`, [tenantId, entry.code, id], tx)) throw new PortalError("Another voucher has this code already.", 409, { fields: { code: "Choose another code." } });
}
export function createDiscount(user: PortalUser, raw: unknown) {
  return changing(user, async (tx, tenantId) => {
    const entry = parse(discountInputSchema, raw), id = newId();
    await checkDiscount(tx, tenantId, entry, null);
    if ((await queryOne<{ n: number }>(`select count(*)::int as n from "PortalDiscount" where "tenantId" = $1`, [tenantId], tx))!.n >= MOST * 5) throw new PortalError("There are too many discounts. Delete some that aren't used.", 409);
    await execute(`insert into "PortalDiscount" (id, "tenantId", "createdBy", ${DISCOUNT_WRITE}) values ($1, $2, $3, ${places(4, 16, new Set([15]))})`, [id, tenantId, user.id, ...discountValues(entry)], tx);
    await audit(user, tenantId, "DISCOUNT_ADDED", "PORTAL_DISCOUNT", id, { name: entry.name, kind: entry.kind, percentBp: entry.percentBp, amountMinor: entry.amountMinor }, tx);
    return { id };
  });
}
export function changeDiscount(user: PortalUser, id: string, raw: unknown) {
  return changing(user, async (tx, tenantId) => {
    const entry = parse(discountInputSchema, raw);
    if (!await queryOne(`select id from "PortalDiscount" where "tenantId" = $1 and id = $2 for update`, [tenantId, id], tx)) throw new PortalError("This discount isn't there any more.", 404);
    await checkDiscount(tx, tenantId, entry, id);
    await execute(`update "PortalDiscount" set (${DISCOUNT_WRITE}) = (${places(3, 16, new Set([15]))}), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id, ...discountValues(entry)], tx);
    await audit(user, tenantId, "DISCOUNT_CHANGED", "PORTAL_DISCOUNT", id, { name: entry.name, kind: entry.kind, percentBp: entry.percentBp, amountMinor: entry.amountMinor, isActive: entry.isActive }, tx);
    return { id };
  });
}
export function deleteDiscount(user: PortalUser, id: string) {
  return changing(user, async (tx, tenantId) => {
    const row = await queryOne<{ used: boolean }>(`select exists (select 1 from "PortalDiscountUse" u where u."tenantId" = $1 and u."discountId" = d.id) as used from "PortalDiscount" d where d."tenantId" = $1 and d.id = $2 for update of d`, [tenantId, id], tx);
    if (!row) throw new PortalError("This discount isn't there any more.", 404);
    if (row.used) await execute(`update "PortalDiscount" set "isActive" = false, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id], tx);
    else await execute(`delete from "PortalDiscount" where "tenantId" = $1 and id = $2`, [tenantId, id], tx);
    await audit(user, tenantId, row.used ? "DISCOUNT_PUT_AWAY" : "DISCOUNT_DELETED", "PORTAL_DISCOUNT", id, {}, tx);
    return { deleted: !row.used };
  });
}

// ---- Settings -------------------------------------------------------------------------------------------------
export async function getPaymentSettings(user: PortalUser) {
  const tenantId = await assertPortals(user, "full"), settings = await readSettings(tenantId);
  const admins = await queryOne<{ n: number }>(`select count(*)::int as n from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and ${TENANT_ADMIN_ROLE_SQL}`, [tenantId]);
  return { settings, canChange: isPortalAdmin(user), adminCount: admins?.n ?? 0, gstReady: gstReady(settings) };
}
export async function savePaymentSettings(user: PortalUser, raw: unknown) {
  const tenantId = await assertPortals(user, "full");
  assertAdmin(user, "Only a workspace admin can change the payment settings.");
  assertPersonDecides(user);
  const input = parse(paymentSettingsSchema, raw);
  await withTransaction(user as never, async (tx) => {
    // Two kinds of document may never carry the same number, also not after their prefixes were swapped.
    const taken = await queryOne<{ kind: string }>(
      `select r.kind from "PortalReceipt" r join (values ('RECEIPT', $2), ('TAX_INVOICE', $3), ('CREDIT_NOTE', $4), ('REFUND_NOTE', $5)) as x(kind, prefix) on r.kind <> x.kind and split_part(regexp_replace(r.number, '^TEST/', ''), '/', 1) = x.prefix where r."tenantId" = $1 limit 1`,
      [tenantId, input.receiptPrefix, input.invoicePrefix, input.creditPrefix, input.refundPrefix], tx);
    if (taken) throw new PortalError("One of these prefixes was already used for another kind of document. Choose a new one, so that no two documents have the same number.", 409);
    // A fee that was put away can still be owed: its tax invoice needs the details as much.
    if (!gstReady(input) && await queryOne(`select id from "PortalFee" where "tenantId" = $1 and "gstOn" and "isActive" union all select id from "PortalCharge" where "tenantId" = $1 and "gstOn" and status in ('DUE', 'PARTLY_PAID') limit 1`, [tenantId], tx)) throw new PortalError("Some fees have GST, or somebody still owes one that has. A tax invoice needs the legal name, GSTIN, state and address.", 409, { fields: { gstin: "Needed for the fees with GST." } });
    const before = await readSettings(tenantId, tx);
    await execute(
      `insert into "PortalPaymentSettings" ("tenantId", "refundRule", "refundLimitMinor", "legalName", gstin, "stateCode", address, "receiptPrefix", "invoicePrefix", "creditPrefix", "refundPrefix", "receiptNote", "updatedBy") values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13)
       on conflict ("tenantId") do update set "refundRule" = excluded."refundRule", "refundLimitMinor" = excluded."refundLimitMinor", "legalName" = excluded."legalName", gstin = excluded.gstin, "stateCode" = excluded."stateCode", address = excluded.address, "receiptPrefix" = excluded."receiptPrefix",
         "invoicePrefix" = excluded."invoicePrefix", "creditPrefix" = excluded."creditPrefix", "refundPrefix" = excluded."refundPrefix", "receiptNote" = excluded."receiptNote", "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
      [tenantId, input.refundRule, input.refundLimitMinor, input.legalName, input.gstin, input.stateCode, jsonbParam(input.address), input.receiptPrefix, input.invoicePrefix, input.creditPrefix, input.refundPrefix, input.receiptNote, user.id], tx);
    await audit(user, tenantId, "PAYMENT_SETTINGS", "PORTAL_PAYMENT_SETTINGS", tenantId, { before: { refundRule: before.refundRule, refundLimitMinor: before.refundLimitMinor, gstin: before.gstin }, refundRule: input.refundRule, refundLimitMinor: input.refundLimitMinor, gstin: input.gstin }, tx);
  });
}
