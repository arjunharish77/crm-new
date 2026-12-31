import { queryOne } from "@/lib/db/query";
import { createUserNotification } from "@/lib/server/notifications";
import { sendPush } from "@/lib/server/push/send";
import { loadCallSettings, type CallRow } from "./store";

// What staff hear of a first call. The notification opens the offer window in the CRM at once; the push reaches a phone
// or a browser that isn't open. Neither says who the student is, unless an admin allowed the name on a locked phone.

export const NEW_LEADS_PATH = "/dashboard/call-center/new-leads";
const linkTo = (call: Pick<CallRow, "id">) => `${NEW_LEADS_PATH}?call=${encodeURIComponent(call.id)}`;

async function nameFor(call: CallRow): Promise<string | null> {
  if (!(await loadCallSettings(call.tenantId)).nameOnAlert) return null;
  return (await queryOne<{ name: string | null }>(`select name from "Lead" where "tenantId" = $1 and id = $2`, [call.tenantId, call.leadId]))?.name?.trim() || null;
}

/** The notification has the offer's id, so that it is read as soon as the offer is over. */
export async function alertOffer(call: CallRow, userId: string, offerId: string, expiresAt: Date | null, rings = false): Promise<void> {
  const booked = call.start === "BOOKED", title = rings ? "Your phone is ringing" : booked ? "Your booked call starts now" : call.tryNo ? "A lead to call again" : "New lead to call";
  await createUserNotification({
    tenantId: call.tenantId, userId, category: "CALLS", deliveryId: offerId, title, message: rings ? "Pick up to speak to a lead." : "Open the CRM to take the call.", data: { type: "FIRST_CALL", firstCallId: call.id, offerId, link: linkTo(call) },
  });
  // Their phone rings already.
  if (rings) return;
  const name = await nameFor(call);
  await sendPush(call.tenantId, userId, {
    kind: "FIRST_CALL", title, body: name ? `${name}. Open the CRM to take the call.` : "Open the CRM to take the call.", link: linkTo(call), tag: `first-call:${call.id}`, urgent: true,
    ttlSeconds: expiresAt ? Math.max(10, Math.round((expiresAt.getTime() - Date.now()) / 1000)) : 300,
  });
}

/** Nobody is free, but these people are Online and only stopped using the CRM. */
export async function alertAway(call: CallRow, userIds: string[]): Promise<void> {
  await Promise.all(userIds.slice(0, 20).map((userId) =>
    sendPush(call.tenantId, userId, { kind: "FIRST_CALL", title: "A lead is waiting for a call", body: "You are shown as away. Open the CRM to take it.", link: linkTo(call), tag: `first-call:${call.id}`, urgent: true, ttlSeconds: 300 })));
}

export async function alertManagers(call: CallRow, userIds: string[]): Promise<void> {
  const minutes = call.settings.managerAfter;
  for (const userId of userIds)
    await createUserNotification({
      tenantId: call.tenantId, userId, category: "CALLS", title: "A lead is still waiting for the first call", message: `Nobody has taken it for ${minutes} minute${minutes === 1 ? "" : "s"}. You can give it to somebody.`,
      data: { type: "FIRST_CALL_WAITING", firstCallId: call.id, link: linkTo(call) },
    });
}
