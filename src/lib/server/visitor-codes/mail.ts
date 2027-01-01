import type { ChangeSource } from "@/lib/change-source";
import { queryOne } from "@/lib/db/query";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { logEvent } from "@/lib/server/logger";
import { activeStandIn } from "@/lib/server/stand-in";

// The email with a code, for booking pages, forms and portal enquiries (signing in to a portal has its own, portals/mail.ts). It is sent whatever
// somebody's preferences say, and nobody of the workspace can read it.

/** Refusals that are about the workspace and not about this one address: only those are shown to whoever asked for a code. */
const OURS = new Set(["COMMUNICATIONS_PAUSED", "REPUTATION_PAUSED", "REPUTATION_RESTRICTED", "MONTHLY_MESSAGE_LIMIT_REACHED", "PURPOSE_REQUIRED", "PURPOSE_UNKNOWN", "PURPOSE_INACTIVE", "RECIPIENT_INVALID"]);

/** `log`: the first word of its log lines. `sourceId`: the page, form or portal. `id`: the code's, so that one code is one email. `senderId`: the sender a portal chose; the workspace's usual one when it can't be used. */
export type CodeMail = { tenantId: string; workspace: string; senderId?: string | null; source: ChangeSource; sourceId: string; id: string; to: string; code: string; log: "booking" | "visitor" };

/** A code that a blocked address didn't get counts as sent: else a stranger could find out which addresses we know. */
async function countsAsSent(mail: CodeMail, refused: { id?: string | null; refusal?: string }): Promise<boolean> {
  const reason = refused.refusal ?? (refused.id ? (await queryOne<{ reason: string | null }>(`select "providerPayload"->>'reason' as reason from "CommunicationDeliveryEvent" where "tenantId" = $1 and "outboxId" = $2 and "eventType" = 'SUPPRESSED' order by "createdAt" desc limit 1`, [mail.tenantId, refused.id]))?.reason : null) ?? "SUPPRESSED";
  logEvent("warn", `${mail.log}_code_held`, { tenantId: mail.tenantId, pageId: mail.sourceId, channel: "EMAIL", reason });
  return !OURS.has(reason);
}

export async function sendVisitorCodeMail(mail: CodeMail): Promise<boolean> {
  const { tenantId, workspace, sourceId } = mail;
  try {
    const actor = await activeStandIn(tenantId);
    if (!actor) return false;
    const send = (senderId: string | null) => queueCommunicationForTenant({ id: actor, tenantId, isTenantAdmin: true, changeSource: mail.source } as never, {
      channel: "EMAIL", recipient: mail.to, subject: `Your code for ${workspace}`.slice(0, 250), sourceType: "PORTAL_CODE", sourceId,
      body: `Your code is ${mail.code}\n\nIt works for 10 minutes, in the browser where you asked for it.\n\nIf you didn't ask for a code, you can ignore this email. Never give the code to anybody.\n\n${workspace}`,
      mergedFields: [], idempotencyKey: `portal-code.${mail.id}`.slice(0, 180), ...(senderId ? { commSenderId: senderId } : {}),
    });
    const result = mail.senderId ? await send(mail.senderId).catch(() => send(null)) : await send(null);
    const answer = result as { status?: string; id?: string | null; refusal?: string } | null;
    return answer?.status === "SUPPRESSED" ? await countsAsSent(mail, answer) : true;
  } catch (error) {
    logEvent("error", `${mail.log}_email_failed`, { tenantId, pageId: sourceId, kind: "PORTAL_CODE", code: (error as { code?: string })?.code ?? (error instanceof Error ? error.message.slice(0, 80) : "ERROR") });
    return false;
  }
}
