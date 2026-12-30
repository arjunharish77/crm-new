import { z } from "zod";
import { queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { cleanVoucherCode, outstanding, VOUCHER_REFUSED } from "@/lib/portals/payments";
import { PortalError } from "../errors";
import { hashToken, type AccountRow, type SiteContext } from "../site";
import { chargesForAccount, giveDiscount, lockFeeCharges, notNow, subjectOf, voucherByCode } from "./charges";
import { chargeCols, chargeNotFound, deliverSoon, inTransaction, today, type ChargeRow } from "./common";
import { closePagesAtGateway, startPayment, type PayStart } from "./orders";
import { findOwnReceipt } from "./receipts";

// What a person on a portal can do about their own fees. Every step asks again whose fee it is: a fee, a payment or a
// receipt of somebody else, of the other side (staging or live) or of another portal "isn't there".

type Person = { site: SiteContext; account: AccountRow };
const on = ({ tenantId, portalId, isTest, origin }: SiteContext) => ({ tenantId, portalId, isTest, origin });

export async function myCharges({ site, account }: Person) {
  const charges = await chargesForAccount(site.tenantId, account.id), { staff } = account;
  if (!staff) return charges;
  // Staff never pay here; while they fill something in, they see the fees of that one.
  return charges.filter((charge) => staff.mode === "VIEW" || charge.submissionId === staff.submissionId).map((charge) => ({ ...charge, canPay: false, ...(staff.mode === "FILL" ? { receipts: [] } : {}) }));
}
async function ownCharge({ site, account }: Person, chargeId: string): Promise<ChargeRow> {
  const row = await queryOne<ChargeRow>(
    `select ${chargeCols()} from "PortalCharge" c join "PortalSubmission" s on s."tenantId" = c."tenantId" and s.id = c."submissionId" where c."tenantId" = $1 and c.id = $2 and c."portalId" = $3 and c."isTest" = $4 and (s."accountId" = $5 or s."partnerAccountId" = $5)`,
    [site.tenantId, chargeId, site.portalId, site.isTest, account.id]);
  if (!row) throw chargeNotFound();
  return row;
}
const limited = async (key: string, limit: number, windowSeconds: number, message: string) => { if (!(await checkRateLimit({ key, limit, windowSeconds })).allowed) throw new PortalError(message, 429, { code: "SLOW_DOWN" }); };

export async function payCharge(person: Person, chargeId: string, raw: unknown): Promise<PayStart> {
  await limited(`portal-pay:${person.account.id}`, 20, 600, "Too many tries in a short time. Please wait a few minutes.");
  const charge = await ownCharge(person, chargeId);
  return startPayment(on(person.site), charge.id, raw);
}
export async function applyVoucher(person: Person, chargeId: string, raw: unknown): Promise<{ amountMinor: number; currency: string }> {
  const code = cleanVoucherCode((z.object({ code: z.string().max(200) }).safeParse(raw).data ?? { code: "" }).code), { tenantId } = person.site;
  if (!code) throw new PortalError("Type the code.", 400, { fields: { code: "Type the code." } });
  // Per person and per portal: many accounts guessing together are slowed down as well.
  const slow = "Too many codes were tried. Please wait an hour and try again.";
  await limited(`portal-voucher:${person.account.id}`, 10, 3600, slow);
  await limited(`portal-vouchers:${person.site.portalId}:${person.site.isTest}`, 600, 3600, slow);
  const charge = await ownCharge(person, chargeId);
  const given = await inTransaction(tenantId, async (tx) => {
    const charges = await lockFeeCharges(tx, charge);
    if (!charges.some((row) => row.id === charge.id)) throw notNow();
    const discount = await voucherByCode(tx, tenantId, code);
    const refuse = (message: string) => new PortalError(message, 400, { fields: { code: message }, code: "VOUCHER" });
    if (!discount) throw refuse(VOUCHER_REFUSED.UNKNOWN);
    const result = await giveDiscount(tx, { discount, charges, subject: await subjectOf(tx, tenantId, charge.submissionId), day: await today(tenantId, tx), actor: { id: null, name: person.account.name || null } });
    if (result.refusal) throw refuse(result.refusal === "ALREADY" ? "This code is already used here." : result.refusal === "NOTHING_LEFT" ? "Nothing is left to take off." : VOUCHER_REFUSED[result.refusal]);
    return result;
  });
  deliverSoon(tenantId);
  void closePagesAtGateway(tenantId, given.closed).catch(() => undefined);
  return { amountMinor: given.amountMinor, currency: charge.currency };
}
export async function myReceipt({ site, account }: Person, id: string) {
  const receipt = await findOwnReceipt(site, account.id, id);
  if (!receipt) throw new PortalError("This receipt isn't here.", 404);
  return receipt;
}

// ---- A payment link: no sign-in, one fee, only its name and amount -----------------------------------------------
async function linkCharge(site: SiteContext, token: string): Promise<ChargeRow> {
  const row = /^[A-Za-z0-9_-]{32}$/.test(token) ? await runInWorkspace(site.tenantId, () => queryOne<ChargeRow>(
    `select ${chargeCols()} from "PortalPaymentLink" k join "PortalCharge" c on c."tenantId" = k."tenantId" and c.id = k."chargeId" where k."tenantId" = $1 and k."tokenHash" = $2 and k."revokedAt" is null and k."expiresAt" > now() and c."portalId" = $3 and c."isTest" = $4`,
    [site.tenantId, hashToken(token), site.portalId, site.isTest])) : null;
  if (!row) throw new PortalError("This payment link isn't valid any more. Ask for a new one.", 404);
  return row;
}
export type LinkView = { name: string; portal: string; amountMinor: number; currency: string; dueOn: string | null; isPaid: boolean; gst: boolean };
export async function openPaymentLink(site: SiteContext, token: string): Promise<LinkView> {
  const charge = await linkCharge(site, token), left = outstanding(charge);
  return { name: charge.name, portal: site.document.site.title, amountMinor: left || charge.payableMinor - charge.waivedMinor, currency: charge.currency, dueOn: charge.dueOn, isPaid: !left, gst: charge.gstOn };
}
export async function payByLink(site: SiteContext, token: string, raw: unknown): Promise<PayStart> {
  const charge = await linkCharge(site, token);
  await limited(`portal-pay-link:${charge.id}`, 20, 600, "Too many tries in a short time. Please wait a few minutes.");
  return startPayment(on(site), charge.id, raw);
}
