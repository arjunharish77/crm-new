import { queryOne } from "@/lib/db/query";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { getRecordContactAddresses, recipientMatchesRecord } from "@/lib/server/record-contacts";
import { requireTenantId } from "@/lib/server/tenant-guard";

// A message a person types about one lead/opportunity (the list view's "Send message").
// Only the fields that make sense for that are accepted (the route used to pass the whole request
// body through, so a caller could set sourceType, provider, schedule, fallback...); only to the
// record's own address; and, when the workspace requires a second admin's approval for one-off
// sends, a non-admin's message waits for approval exactly like an AI-drafted one.
type Channel = "EMAIL" | "WHATSAPP" | "SMS";
type ManualUser = { id: string; tenantId: string | null; isTenantAdmin?: boolean | null } & Record<string, unknown>;

export async function isExternalSendApprovalRequired(tenantId: string) {
  const row = await queryOne<{ approvalRequiredForExternalSends: boolean | null }>(
    `select "approvalRequiredForExternalSends" from "AiProviderSettings" where "tenantId" = $1 limit 1`,
    [tenantId],
  );
  return row?.approvalRequiredForExternalSends === true;
}

export async function sendManualRecordMessage(user: ManualUser, body: Record<string, unknown>) {
  const tenantId = requireTenantId(user);
  const channel = String(body.channel ?? "").toUpperCase() as Channel;
  if (channel !== "EMAIL" && channel !== "WHATSAPP" && channel !== "SMS") throw new Error("INVALID_COMMUNICATION_CHANNEL");
  const entityType = String(body.entityType ?? "").toUpperCase();
  const entityId = String(body.entityId ?? "").trim();
  if ((entityType !== "LEAD" && entityType !== "OPPORTUNITY") || !entityId) throw new Error("MESSAGE_RECORD_REQUIRED");
  const text = String(body.body ?? "");
  if (!text.trim()) throw new Error("COMMUNICATION_BODY_REQUIRED");
  const recipient = String(body.recipient ?? "").trim();
  // One line: a subject can't carry a line break into the email's headers.
  const subject = String(body.subject ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || null;

  const contacts = await getRecordContactAddresses(user, entityType, entityId);
  if (!recipientMatchesRecord(channel, recipient, contacts)) throw new Error("RECIPIENT_NOT_ON_RECORD");

  if (!user.isTenantAdmin && (await isExternalSendApprovalRequired(tenantId))) {
    const { createPrivilegedActionRequest } = await import("@/lib/server/privileged-actions");
    const { id: requestId } = await createPrivilegedActionRequest(user as any, {
      tenantId,
      actionType: "AI_EXTERNAL_SEND",
      targetType: entityType,
      targetId: entityId,
      payload: { entityType, entityId, channel, recipient, subject: subject ?? undefined, body: text, source: "MANUAL" },
      reason: "One-off message (workspace requires approval)",
    });
    return { pendingApproval: true as const, requestId };
  }

  return queueCommunicationForTenant(user as any, {
    channel,
    recipient,
    subject,
    body: text,
    sourceType: "MANUAL",
    sourceId: entityId,
    entityType,
    entityId,
    // The person wrote this text, so {{snippet:key}} in it expands.
    expandSnippets: true,
  });
}
