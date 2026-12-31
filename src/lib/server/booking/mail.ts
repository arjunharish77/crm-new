import { queryOne } from "@/lib/db/query";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { logEvent } from "@/lib/server/logger";
import { activeStandIn } from "@/lib/server/stand-in";
import { pageSource, type OpenPage } from "./pages";

// Emails of a booking page. They go out the way the workspace's own emails do, under the kinds that the portals use: a
// code is sent whatever somebody's preferences say and nobody of the workspace can read it; a confirmation or reminder
// is about something the person asked for, and shows on the lead.

/** Refusals that are about the workspace and not about this one address: only those are shown to whoever asked for a code. */
const OURS = new Set(["COMMUNICATIONS_PAUSED", "REPUTATION_PAUSED", "REPUTATION_RESTRICTED", "MONTHLY_MESSAGE_LIMIT_REACHED", "PURPOSE_REQUIRED", "PURPOSE_UNKNOWN", "PURPOSE_INACTIVE", "RECIPIENT_INVALID"]);
/** A code that a blocked address didn't get counts as sent: else a stranger could find out which addresses we know. */
async function countsAsSent(mail: Mail, refused: { id?: string | null; refusal?: string }): Promise<boolean> {
  if (!mail.isCode) return false;
  const reason = refused.refusal ?? (refused.id ? (await queryOne<{ reason: string | null }>(`select "providerPayload"->>'reason' as reason from "CommunicationDeliveryEvent" where "tenantId" = $1 and "outboxId" = $2 and "eventType" = 'SUPPRESSED' order by "createdAt" desc limit 1`, [mail.tenantId, refused.id]))?.reason : null) ?? "SUPPRESSED";
  logEvent("warn", "booking_code_held", { tenantId: mail.tenantId, pageId: mail.page.id, channel: "EMAIL", reason });
  return !OURS.has(reason);
}

type Mail = { tenantId: string; page: { id: string; name: string }; to: string; subject: string; text: string; key: string; leadId?: string | null; isCode?: boolean };
async function send(mail: Mail): Promise<boolean> {
  const { tenantId, leadId } = mail, kind = mail.isCode ? "PORTAL_CODE" : "PORTAL_MESSAGE";
  try {
    // The same news twice, for example after a round that stopped half way, goes out once. A workspace's own mail server doesn't look at the key.
    if (leadId && (await queryOne(`select id from "CommunicationOutbox" where "tenantId" = $1 and channel = 'EMAIL' and "entityType" = 'LEAD' and "entityId" = $2 and "sourceType" = $3 and payload->>'bookingKey' = $4 limit 1`, [tenantId, leadId, kind, mail.key]))) return true;
    const actor = await activeStandIn(tenantId);
    if (!actor) return false;
    const result = await queueCommunicationForTenant({ id: actor, tenantId, isTenantAdmin: true, changeSource: pageSource(mail.page) } as never, {
      channel: "EMAIL", recipient: mail.to, subject: mail.subject.slice(0, 250), body: mail.text, sourceType: kind, sourceId: mail.page.id,
      ...(leadId ? { entityType: "LEAD", entityId: leadId, payload: { bookingKey: mail.key } } : {}),
      // Merged from what the visitor wrote and what is booked, never from a field of a CRM record.
      mergedFields: [], idempotencyKey: `${mail.isCode ? "portal-code" : "booking"}.${mail.key}`.slice(0, 180),
    });
    const answer = result as { status?: string; id?: string | null; refusal?: string } | null;
    return answer?.status === "SUPPRESSED" ? await countsAsSent(mail, answer) : true;
  } catch (error) {
    logEvent("error", "booking_email_failed", { tenantId, pageId: mail.page.id, kind, code: (error as { code?: string })?.code ?? (error instanceof Error ? error.message.slice(0, 80) : "ERROR") });
    return false;
  }
}

export const sendCodeMail = (page: OpenPage, id: string, to: string, code: string) => send({
  tenantId: page.tenantId, page, to, key: id, isCode: true, subject: `Your code for ${page.workspace}`,
  text: `Your code is ${code}\n\nIt works for 10 minutes, in the browser where you asked for it.\n\nIf you didn't ask for a code, you can ignore this email. Never give the code to anybody.\n\n${page.workspace}`,
});
export const sendBookingMail = (mail: Omit<Mail, "isCode">) => send(mail);
