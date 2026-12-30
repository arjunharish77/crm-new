import { assertPortals, type PortalUser } from "../access";
import { HIDDEN_NAME, hideContactsInText } from "@/lib/server/record-privacy";
import { PortalError } from "../errors";
import { isLeadNameHidden } from "../person-access";
import { listPortals } from "../store";
import { portalOptions } from "../team";
import { seeCharge } from "./desk";
import { checkPayment } from "./orders";
import { findReceipt } from "./receipts";
import { checkRefund, sendRefund, visiblePayment } from "./refunds";
import { queryOne } from "@/lib/db/query";
import type { RefundStatus } from "@/lib/portals/payments";

/** Who an invoice is for. Somebody who may not see the person's name doesn't see it, their GSTIN or their address here either. */
export const shownPayer = <T extends { name?: string | null; gstin?: string | null; address?: string | null }>(user: PortalUser, payer: T): T =>
  (isLeadNameHidden(user) ? { ...payer, name: payer.name ? HIDDEN_NAME : payer.name, gstin: null, address: null } : { ...payer, name: hideContactsInText(user as never, payer.name), address: hideContactsInText(user as never, payer.address) });
/** A receipt for staff who may open the submission it belongs to, with what is hidden from them left out of the file. */
export async function staffReceipt(user: PortalUser, id: string) {
  const tenantId = await assertPortals(user, "read"), receipt = await findReceipt(tenantId, id);
  if (!receipt) throw new PortalError("This receipt doesn't exist.", 404);
  await seeCharge(user, tenantId, receipt.chargeId);
  const { snapshot } = receipt;
  return { ...receipt, snapshot: { ...snapshot, buyer: shownPayer(user, snapshot.buyer), reason: hideContactsInText(user as never, snapshot.reason) } };
}
/** "Check with the gateway" on one payment. */
export async function checkPaymentNow(user: PortalUser, id: string): Promise<{ status: string }> {
  const tenantId = await assertPortals(user, "read"), payment = await visiblePayment(undefined, user, tenantId, id);
  if (payment.provider === "OFFLINE") throw new PortalError("This payment was written down by hand; there is no gateway to ask.", 409);
  try { await checkPayment(tenantId, id); } catch { throw new PortalError("The gateway didn't answer. Try again in a moment.", 502); }
  return { status: (await visiblePayment(undefined, user, tenantId, id)).status };
}
export async function checkRefundNow(user: PortalUser, id: string): Promise<{ status: RefundStatus }> {
  const tenantId = await assertPortals(user, "full"), find = () => queryOne<{ status: RefundStatus; paymentId: string }>(`select status, "paymentId" from "PortalRefund" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  const refund = await find();
  if (!refund) throw new PortalError("This refund doesn't exist.", 404);
  await visiblePayment(undefined, user, tenantId, refund.paymentId);
  try { await (refund.status === "SENDING" ? sendRefund(tenantId, id) : checkRefund(tenantId, id)); } catch { throw new PortalError("The gateway didn't answer. Try again in a moment.", 502); }
  return { status: (await find())!.status };
}
/** What a fee or a discount can be for: portals, and by module programmes, kinds of request and their stages. */
export async function paymentChoices(user: PortalUser) {
  await assertPortals(user, "read");
  const [{ portals }, options] = await Promise.all([listPortals(user), portalOptions(user)]);
  const brief = (rows: any[] | undefined) => (rows ?? []).map((row) => ({ id: String(row.id), name: String(row.name), ...(row.university ? { group: String(row.university) } : {}), stages: (row.allStages ?? row.stages ?? []).map((stage: any) => ({ id: String(stage.id), name: String(stage.name) })) }));
  return { portals: portals.map((portal: any) => ({ id: portal.id, name: portal.name, packKey: portal.packKey })), programmes: brief(options.programmes), opportunityTypes: brief(options.opportunityTypes) };
}
export type PaymentChoices = Awaited<ReturnType<typeof paymentChoices>>;
