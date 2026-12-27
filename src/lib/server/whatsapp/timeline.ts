import { query } from "@/lib/db/query";
import type { ChangeActor } from "@/lib/change-source";
import { kindName, templateTitle, type ChatMessage } from "@/lib/whatsapp/chat-types";
import { sendErrorMessage, TIMELINE_STATUS, type MessageStatus } from "@/lib/whatsapp/rules";
import { messageCampaign, messageCampaignTest } from "@/lib/whatsapp/campaigns";
import { chatScopeSql, closedLeads, inTenant, leadOpenSql, requireWhatsApp, WhatsAppError, type ClosedLead, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { toChatMessage, type MessageRow } from "@/lib/server/whatsapp/conversations";
import { opportunityTypeSql } from "@/lib/server/whatsapp/shown-message";
import type { FeedField, FeedWhatsApp } from "@/types/record-feed";

// A lead's WhatsApp messages on its Activity tab (owner, 25 Dec 2026): one entry for each message, with its
// latest status and one line of what was said. The words are read here, from the message, and only for
// someone who may read chats; an entry is as visible as its lead, like the chat itself. A message sent from an
// opportunity shows in that opportunity's Activity tab too (owner, 27 Dec 2026), also for someone who can't open
// the lead: they read it as in the chat, which that opportunity opens for them.

/** `closed`: the reader has the chat through an opportunity and can't open its lead. */
export type TimelineMessage = MessageRow & { activityId: string; conversationId: string; sentAt: Date | null; numberPhone: string; numberName: string | null; leadName: string | null; closed?: ClosedLead };

/** Whether this person may read chats now: WhatsApp is on for the workspace and their role allows it. */
async function mayReadChats(user: WhatsAppUser): Promise<boolean> {
  try {
    await inTenant(user, (tx) => requireWhatsApp(tx, user, "read"));
    return true;
  } catch (error) {
    if (error instanceof WhatsAppError) return false;
    throw error;
  }
}

/**
 * The messages behind these activities of one lead or opportunity. An activity with several messages is a day's entry
 * from before 25 Dec 2026 that hasn't been split yet: it is left out and shows its counts as it did.
 */
export async function loadTimelineMessages(user: WhatsAppUser, tenantId: string, record: { type: "LEAD" | "OPPORTUNITY"; id: string }, activityIds: string[]): Promise<{ canRead: boolean; byActivity: Map<string, TimelineMessage> }> {
  const byActivity = new Map<string, TimelineMessage>();
  if (!activityIds.length) return { canRead: false, byActivity };
  const values: unknown[] = [tenantId, record.id, activityIds];
  // On a lead's page the lead is open. On an opportunity's, the chat's own rules say what this person may read.
  const ofLead = record.type === "LEAD";
  const access = ofLead ? 'true as "leadOpen", true as "mayOpen"' : `${leadOpenSql(user, values)} as "leadOpen", ${chatScopeSql(user, values)} as "mayOpen"`;
  const rows = await query<TimelineMessage & { leadId: string; leadOpen: boolean; mayOpen: boolean }>(
    `select c."leadId", ${access}, m.id, m."activityId", m."conversationId", m.direction, m.kind, m.body, m.media, m."templateSnapshot", m."replyToProviderId", m."providerMessageId", m.status, m."errorCode", m.source,
            u.name as "senderName", m."occurredAt", m."sentAt", m."deliveredAt", m."readAt", n."displayPhone" as "numberPhone", n."verifiedName" as "numberName", l.name as "leadName",
            ${opportunityTypeSql("m")} as "opportunityTypeId"
       from public."WhatsAppConversation" c
       join public."WhatsAppMessage" m on m."tenantId" = c."tenantId" and m."conversationId" = c.id
       join public."WhatsAppNumber" n on n.id = c."numberId"
       join "Lead" l on l.id = c."leadId" and l."tenantId" = c."tenantId"
       left join "User" u on u.id = m."sentBy" and u."tenantId" = c."tenantId"
      where c."tenantId" = $1 and ${ofLead ? 'c."leadId" = $2' : `exists (select 1 from "Activity" a join "Opportunity" o on o.id = a."opportunityId" and o."tenantId" = $1 where a."tenantId" = $1 and a.id = m."activityId" and o.id = $2 and o."leadId" = c."leadId")`}
        and m."activityId" = any($3::text[])`, values);
  if (!rows.length) return { canRead: false, byActivity };
  const shared = new Set<string>();
  for (const row of rows) {
    if (byActivity.has(row.activityId)) shared.add(row.activityId);
    byActivity.set(row.activityId, row);
  }
  for (const id of shared) byActivity.delete(id);
  const canRead = byActivity.size > 0 && rows.every((row) => row.mayOpen) && (await mayReadChats(user));
  if (canRead && rows.some((row) => !row.leadOpen)) {
    const closed = await inTenant(user, (tx) => closedLeads(tx, user, rows));
    for (const row of byActivity.values()) row.closed = closed.get((row as (typeof rows)[number]).leadId);
  }
  return { canRead, byActivity };
}

const TONES: Record<MessageStatus, string> = { RECEIVED: "info", QUEUED: "warning", SENDING: "warning", ACCEPTED: "neutral", SENT: "neutral", DELIVERED: "info", READ: "success", FAILED: "danger", UNKNOWN: "warning" };

const field = (label: string, type: FeedField["type"], value: unknown): FeedField[] => (value === null || value === undefined || value === "" ? [] : [{ label, type, value }]);
const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);

/** One line for the compact entry: the text, the template's name, or what kind of file it is. */
export function timelineLine(message: Pick<ChatMessage, "kind" | "body" | "template" | "file">): string | null {
  if (message.kind === "TEMPLATE") return `Template: ${message.template?.name ? templateTitle(message.template.name) : "name not kept"}`;
  const kind = kindName(message.kind);
  const firstLine = String(message.body ?? "").split("\n").map((part) => part.trim()).find(Boolean)?.slice(0, 300) ?? null;
  if (message.file || kind) return [[kind ?? "File", message.file?.name].filter(Boolean).join(": "), firstLine].filter(Boolean).join(" · ");
  return firstLine;
}

/** What the Activity tab shows for one message. Without `canRead`, how far it got and nothing of what it said. */
export function timelineEntry(user: WhatsAppUser, row: TimelineMessage, canRead: boolean): {
  outcome: { label: string; tone: string }; excerpt: string | null; by: ChangeActor; details: FeedField[]; whatsapp?: FeedWhatsApp;
} {
  const message = toChatMessage(user, row, row.leadName, row.closed);
  const ours = row.direction === "OUT";
  // A campaign's message says which campaign (bulk campaigns, W11), with a link to it for people who can open campaigns.
  const campaign = ours ? messageCampaign(row.templateSnapshot) : null;
  // A person's test send of a campaign's message before launch (owner's answer 13): the person sent it, and the entry says of what.
  const test = ours ? messageCampaignTest(row.templateSnapshot) : null;
  const by: ChangeActor = !ours ? { text: "From the lead", href: null, kind: "MESSAGE_PROVIDER", isPerson: false }
    : campaign ? { text: `Campaign: ${campaign.name}`, href: user.isTenantAdmin === true ? `/dashboard/marketing/campaigns/${encodeURIComponent(campaign.id)}` : null, kind: "CAMPAIGN", isPerson: false }
    : row.source === "AUTOMATION" ? { text: "Automation", href: null, kind: "AUTOMATION", isPerson: false }
      : { text: `${row.senderName ?? "Someone no longer here"}${test ? ` (test of campaign: ${test.name})` : ""}`, href: null, kind: "USER", isPerson: true };
  const failed = row.status === "FAILED";
  return {
    outcome: { label: TIMELINE_STATUS[row.status], tone: TONES[row.status] },
    excerpt: canRead ? timelineLine(message) : null,
    by,
    details: [
      ...field("Direction", "TEXT", ours ? "Sent" : "Received"),
      ...(canRead ? [
        ...field("Template", "TEXT", row.kind === "TEMPLATE" && message.template?.name ? templateTitle(message.template.name) : null),
        ...field("File", "TEXT", message.file ? [kindName(row.kind) ?? "File", message.file.name].filter(Boolean).join(": ") : null),
        ...field("Message", "LONG_TEXT", message.body),
      ] : []),
      ...field(ours ? "Sent from" : "Received on", "TEXT", [row.numberPhone, row.numberName].filter(Boolean).join(" · ")),
      ...(ours ? [
        ...field("Sent by", "TEXT", by.text),
        ...field("Test of campaign", "TEXT", test?.name ?? null),
        ...field("Sent", "DATETIME", iso(row.sentAt)),
        ...field("Delivered", "DATETIME", iso(row.deliveredAt)),
        ...field("Read", "DATETIME", iso(row.readAt)),
        ...field(failed ? "Not delivered" : "Note", "TEXT", failed || row.status === "UNKNOWN" || row.status === "QUEUED" ? sendErrorMessage(row.errorCode) ?? (failed ? "WhatsApp gave no reason." : null) : null),
      ] : field("Received", "DATETIME", iso(row.occurredAt))),
    ],
    ...(canRead ? { whatsapp: { chatId: row.conversationId, message: { ...message, at: iso(message.at)!, deliveredAt: iso(message.deliveredAt), readAt: iso(message.readAt) } } } : {}),
  };
}
