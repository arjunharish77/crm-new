import { queryOne } from "@/lib/db/query";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { logEvent } from "@/lib/server/logger";
import { activeStandIn } from "@/lib/server/stand-in";
import { sendVisitorCodeMail } from "@/lib/server/visitor-codes/mail";
import { pageSource, type OpenPage } from "./pages";

// Emails of a booking page. They go out the way the workspace's own emails do, under the kinds that the portals use: a
// code is sent whatever somebody's preferences say and nobody of the workspace can read it (visitor-codes/mail.ts); a
// confirmation or reminder is about something the person asked for, and shows on the lead.

type Mail = { tenantId: string; page: { id: string; name: string }; to: string; subject: string; text: string; key: string; leadId?: string | null };
export async function sendBookingMail(mail: Mail): Promise<boolean> {
  const { tenantId, leadId } = mail, kind = "PORTAL_MESSAGE";
  try {
    // The same news twice, for example after a round that stopped half way, goes out once. A workspace's own mail server doesn't look at the key.
    if (leadId && (await queryOne(`select id from "CommunicationOutbox" where "tenantId" = $1 and channel = 'EMAIL' and "entityType" = 'LEAD' and "entityId" = $2 and "sourceType" = $3 and payload->>'bookingKey' = $4 limit 1`, [tenantId, leadId, kind, mail.key]))) return true;
    const actor = await activeStandIn(tenantId);
    if (!actor) return false;
    const result = await queueCommunicationForTenant({ id: actor, tenantId, isTenantAdmin: true, changeSource: pageSource(mail.page) } as never, {
      channel: "EMAIL", recipient: mail.to, subject: mail.subject.slice(0, 250), body: mail.text, sourceType: kind, sourceId: mail.page.id,
      ...(leadId ? { entityType: "LEAD", entityId: leadId, payload: { bookingKey: mail.key } } : {}),
      // Merged from what the visitor wrote and what is booked, never from a field of a CRM record.
      mergedFields: [], idempotencyKey: `booking.${mail.key}`.slice(0, 180),
    });
    return (result as { status?: string } | null)?.status !== "SUPPRESSED";
  } catch (error) {
    logEvent("error", "booking_email_failed", { tenantId, pageId: mail.page.id, kind, code: (error as { code?: string })?.code ?? (error instanceof Error ? error.message.slice(0, 80) : "ERROR") });
    return false;
  }
}

export const sendCodeMail = (page: OpenPage, id: string, to: string, code: string) =>
  sendVisitorCodeMail({ tenantId: page.tenantId, workspace: page.workspace, source: pageSource(page), sourceId: page.id, id, to, code, log: "booking" });
