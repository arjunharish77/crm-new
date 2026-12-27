import { randomUUID } from "node:crypto";
import { contactFlagsOf } from "@/lib/contact-flags";
import { withTransaction } from "@/lib/db/transaction";
import { phoneKey } from "@/lib/phone";
import { PRIVACY_DO_NOT_CONTACT_REASON } from "@/lib/privacy-requests";
import { addTenantSuppression } from "@/lib/server/comm-preferences";
import { normalizeRecipientForHash } from "@/lib/server/comm-suppression";
import { getPhoneInputCountry } from "@/lib/server/phone";

/**
 * Owner decision 27 Dec 2026: a privacy deletion keeps the person's "don't contact". The switches on the lead go
 * with the lead, so what they block is first written to the lists by address: email to the suppression list,
 * the phone number to the list of each channel. Only the address, the channel and a fixed reason are kept.
 * An entry that is there already stays (a STOP reply keeps its reason, so START still lifts it); one that would
 * run out doesn't any more, and a reason someone typed for a call block is replaced, as it can hold anything.
 * Returns how many channels stay blocked because of the lead's own switches.
 */
export async function keepDoNotContact(user: { id: string }, tenantId: string, lead: Record<string, any>, opportunityIds: string[]): Promise<number> {
  const flags = contactFlagsOf(lead);
  return withTransaction({ id: user.id, tenantId }, async (tx) => {
    let kept = 0;
    const recipient = flags.doNotEmail ? normalizeRecipientForHash(lead.email) : null;
    if (recipient) {
      await addTenantSuppression(tx, { tenantId, recipient, reason: "MANUAL", source: "SYSTEM", note: PRIVACY_DO_NOT_CONTACT_REASON, createdBy: user.id });
      kept += 1;
    }

    const phone = lead.phone ? phoneKey(lead.phone, await getPhoneInputCountry(tenantId, lead.phone, tx)) : null;
    if (!phone) return kept;
    // For calls the older opt-out on the record counts as well; for the other channels it became the switch (0197).
    const noCalls = flags.doNotCall || !!(await tx.query(
      `select 1 from "CommunicationConsent" where "tenantId" = $1 and channel = 'PHONE' and status = 'OPTED_OUT'
         and (("entityType" = 'LEAD' and "entityId" = $2) or ("entityType" = 'OPPORTUNITY' and "entityId" = any($3::text[]))) limit 1`,
      [tenantId, lead.id, opportunityIds])).rows.length;
    for (const [channel, blocked] of [["PHONE", noCalls], ["SMS", flags.doNotSms], ["WHATSAPP", flags.doNotWhatsapp]] as const) {
      if (!blocked) continue;
      await tx.query(
        `insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") values ($1, $2, $3, $4, $5, now())
         on conflict ("tenantId", channel, address) do update set "expiresAt" = null`,
        [randomUUID(), tenantId, channel, phone, PRIVACY_DO_NOT_CONTACT_REASON]);
      kept += 1;
    }
    await tx.query(
      `update "CommunicationSuppression" set reason = $3 where "tenantId" = $1 and channel = 'PHONE' and regexp_replace(address, '[^0-9]', '', 'g') = $2`,
      [tenantId, phone.replace(/\D/g, ""), PRIVACY_DO_NOT_CONTACT_REASON]);
    return kept;
  });
}
