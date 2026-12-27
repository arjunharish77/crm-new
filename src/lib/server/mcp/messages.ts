import { query, queryOne } from "@/lib/db/query";
import { htmlToText } from "@/lib/communication-html/html-text";
import { REDACTED_UNSUBSCRIBE_LINK } from "@/lib/communication-snapshots/format";
import { entryPointLabel, latestActivityWord, messageActivityOutcome, timelineReason } from "@/lib/communication-timeline/events";
import { scrubRecipientLinks } from "@/lib/communication-timeline/preview";
import { statusDisplay } from "@/lib/display/status";
import { canUseModule } from "@/lib/module-access";
import { buildWhere as buildActivityWhere } from "@/lib/repositories/activities-postgres";
import { aboutClosedLead } from "@/lib/server/closed-numbers";
import { getMessageHistoryForUser, MessageHistoryError } from "@/lib/server/comm-message-history";
import { assertRecordVisibleForUser } from "@/lib/server/crm";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import type { McpCaller } from "@/lib/server/mcp/access";
import { isContactKey } from "@/lib/server/mcp/hide";
import { canOpenLinked } from "@/lib/server/open-links";
import { hiddenFieldsOf, isFieldHidden, visibleAddress } from "@/lib/server/record-privacy";
import { heldMessageColumn } from "@/lib/server/merged-fields";
import { closedLeads, inTenant, requireWhatsApp, WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { toChatMessage, type MessageRow } from "@/lib/server/whatsapp/conversations";
import { opportunityTypeSql, shownText } from "@/lib/server/whatsapp/shown-message";
import { kindName, templateTitle, type ChatMessage } from "@/lib/whatsapp/chat-types";
import { TIMELINE_STATUS } from "@/lib/whatsapp/rules";
import { cut } from "@/mcp/inputs";
import { ToolError } from "@/mcp/types";

// The messages of one lead or opportunity for AI apps: emails, SMS and WhatsApp in one list. Each function
// first proves that this person can open the record, then shows only messages the CRM's own pages show them.
// The content of an email from the workspace's own domain exists only in its sealed copy, and is read through
// the CRM's history window (getMessageHistoryForUser), never here.

type User = McpCaller["user"];
export type RecordType = "LEAD" | "OPPORTUNITY";
export type Channel = "EMAIL" | "WHATSAPP" | "SMS";

/** Throws RECORD_NOT_FOUND unless this person can open the record, with its module's level and switch. */
export async function proveRecord(user: User, type: RecordType, id: string) {
  if (type === "OPPORTUNITY") await assertFeatureEnabled(user.tenantId, "opportunityEnabled");
  await assertRecordVisibleForUser(user as never, type, id);
}

export async function canOpenRecord(user: User, type: RecordType, id: string | null | undefined): Promise<boolean> {
  if (!id) return false;
  try {
    await proveRecord(user, type, id);
    return true;
  } catch (error) {
    if (error instanceof Error && (error.message === "RECORD_NOT_FOUND" || error.message.startsWith("FEATURE_DISABLED"))) return false;
    throw error;
  }
}

/** The CRM's WhatsApp refusals as this server says them. A chat that is missing and one that isn't theirs read the same. */
export function whatsAppRefusal(error: unknown): unknown {
  if (!(error instanceof WhatsAppError)) return error;
  if (error.code === "WHATSAPP_OFF") return new Error("MODULE_DISABLED");
  if (error.code === "NOT_ALLOWED") return new Error("FORBIDDEN");
  return error.code === "CHAT_NOT_FOUND" ? new Error("CHAT_NOT_FOUND") : new ToolError(error.userMessage);
}

/** Null when this person may read chats now, else why not. */
async function chatsRefusal(user: User): Promise<unknown> {
  try {
    await inTenant(user as unknown as WhatsAppUser, (tx) => requireWhatsApp(tx, user as unknown as WhatsAppUser, "read"));
    return null;
  } catch (error) {
    if (error instanceof WhatsAppError) return whatsAppRefusal(error);
    throw error;
  }
}

// Written messages were filled from the record's fields, and an email doesn't say which. So where the account
// has hidden fields beyond what is taken out of any text (numbers, addresses, the lead's name), the words of
// emails and SMS are held back as a whole. (A WhatsApp template knows its blanks and hides only those.)
const TAKEN_OUT_OF_TEXT = new Set(["phone", "email", "name"]);
export function messageTextHeldBack(user: User): boolean {
  return hiddenFieldsOf(user as never, "leads").some((field) => !TAKEN_OUT_OF_TEXT.has(field)) || hiddenFieldsOf(user as never, "opportunities").length > 0 || isFieldHidden(user as never, "activities", "notes");
}
export const HELD_BACK = "The text is left out: some of the record's fields are hidden from this account, and the message may contain them.";

// Links that act for the customer: open and click tracking (its own token), and the unsubscribe page.
const CUSTOMER_LINK = /https?:\/\/[^\s"'<>]*\/(?:t\/[oc]|unsubscribe|preferences)\/[^\s"'<>]*/g;
export const withoutCustomerLinks = (text: string) => (scrubRecipientLinks(text) ?? "").replace(CUSTOMER_LINK, REDACTED_UNSUBSCRIBE_LINK);

/** Text as this person may read it. Cut only after hiding: half a number would no longer be recognised as one. */
export function messageText(user: User, text: string | null | undefined, leadName: string | null, length: number): string | null {
  if (!text) return null;
  const plain = /<[a-z!/][^>]*>/i.test(text) ? htmlToText(text) : text;
  const shown = shownText(user as unknown as WhatsAppUser, withoutCustomerLinks(plain), leadName).trim();
  return cut(shown, length);
}

type OutboxRow = {
  id: string; channel: string; recipient: string | null; subject: string | null; body: string | null; status: string; deliveryState: string | null; dispatcher: string | null; error: string | null;
  createdAt: Date; sentAt: Date | null; entryPoint: string | null; sourceType: string | null; sender: string | null; latestEventType: string | null; latestEventAt: Date | null; leadName: string | null; heldBack: boolean;
};
const OUTBOX_COLUMNS = `o.id, o.channel, o.recipient, o.subject, o.body, o.status, o."deliveryState", o.dispatcher, o.error, o."createdAt", o."sentAt", o."entryPoint", o."sourceType",
  case when coalesce(o."actorKind", 'USER') = 'USER' and coalesce(o."sourceType", '') not in ('AUTOMATION', 'MARKETING_CAMPAIGN') then nullif(btrim(u.name), '') end as sender, a."latestEventType", a."latestEventAt", l.name as "leadName"`;
const OUTBOX_JOINS = `left join "User" u on u.id = o."createdBy" and u."tenantId" = o."tenantId" left join "Activity" a on a.id = o."activityId" and a."tenantId" = o."tenantId"
  left join "Opportunity" op on op."tenantId" = o."tenantId" and upper(o."entityType") = 'OPPORTUNITY' and op.id = o."entityId"
  left join "Lead" l on l."tenantId" = o."tenantId" and l.id = case when upper(o."entityType") = 'LEAD' then o."entityId" else op."leadId" end`;
const SENT_BY: Record<string, string> = { AUTOMATION: "Workflow", MARKETING_CAMPAIGN: "Campaign", MARKETING_CAMPAIGN_TEST: "Campaign test" };

/**
 * The sent emails and SMS (and WhatsApp from before the chats) of one record that the CRM shows this person:
 * the ones with an activity they may see, or, for one without an activity, with a delivery event on the record.
 */
function outboxOfRecord(user: User, type: RecordType, recordId: string, channel: Channel | undefined, values: unknown[]) {
  const scope = buildActivityWhere(user as never, null);
  const shift = values.length;
  values.push(...scope.values);
  const p = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const [tenant, record, kind] = [p(user.tenantId), p(recordId), p(type)];
  const activity = scope.sql.replace(/\$(\d+)/g, (_match, index) => `$${Number(index) + shift}`);
  return `o."tenantId" = ${tenant} and upper(o."entityType") = ${kind} and o."entityId" = ${record}${channel ? ` and upper(o.channel) = ${p(channel)}` : ""} and case
    when o."activityId" is not null then o."activityId" in (select id from "Activity" ${activity} and "${type === "LEAD" ? "leadId" : "opportunityId"}" = ${record})
    else exists (select 1 from "CommunicationDeliveryEvent" e where e."tenantId" = ${tenant} and e."outboxId" = o.id and upper(e."entityType") = ${kind} and e."entityId" = ${record}) end`;
}

const isAboutClosedLead = async (user: User, type: string, id: string) => (await aboutClosedLead(user as never, [type === "LEAD" ? { leadId: id } : { opportunityId: id }]))[0];

const own = (row: Pick<OutboxRow, "dispatcher">) => row.dispatcher === "COMM_SERVICE";

/** The wide rule above, and the CRM's own rule for this message (merged-fields.ts). */
const textHeldBack = (user: User, row: Pick<OutboxRow, "heldBack">) => messageTextHeldBack(user) || row.heldBack;

/** `closed`: the message went to a lead whose phone and email this person may not have (closed-numbers.ts). */
function outboxShape(user: User, row: OutboxRow, length: number, closed: boolean) {
  const held = textHeldBack(user, row);
  const outcome = own(row) ? messageActivityOutcome(row) : row.status;
  const text = held || own(row) ? null : messageText(user, row.body, row.leadName, length);
  return {
    id: row.id, channel: String(row.channel).toUpperCase(), direction: "SENT", at: row.createdAt, sentAt: row.sentAt, status: statusDisplay("delivery", outcome).label,
    latest: row.latestEventType ? { what: latestActivityWord(row.latestEventType), at: row.latestEventAt } : null,
    problem: ["FAILED", "SUPPRESSED", "CANCELLED", "EXPIRED"].includes(row.status) ? timelineReason(row.error) : null,
    recipient: closed ? null : visibleAddress(user as never, row.recipient), subject: held ? null : messageText(user, row.subject, row.leadName, 300), text,
    by: row.sender?.includes("@") ? null : row.sender, sentBy: entryPointLabel(row.entryPoint) ?? SENT_BY[String(row.sourceType ?? "")] ?? null, textLeftOut: held ? HELD_BACK : null,
  };
}

/** One WhatsApp message as the chat shows it to this person (never a file's storage key or a login code). */
export function chatMessageShape(message: ChatMessage, length: number) {
  const body = message.body ?? null;
  return {
    id: message.id, direction: message.direction === "IN" ? "RECEIVED" : "SENT", at: message.at, status: TIMELINE_STATUS[message.status], problem: message.status === "FAILED" ? message.error : null,
    kind: message.kind === "TEXT" || message.kind === "REPLY" ? null : message.kind === "TEMPLATE" ? `Template${message.template?.name ? `: ${templateTitle(message.template.name)}` : ""}` : kindName(message.kind) ?? "Other",
    text: cut(body, length), file: message.file?.name ?? null,
    by: message.senderName?.includes("@") ? null : message.senderName, sentBy: message.campaign ? `Campaign: ${message.campaign}` : message.automatic ? "Automation" : null,
    partHidden: message.hiddenPart ? "Part of this message is hidden from this account." : null,
  };
}

/** The messages of one record, newest first. */
export async function listRecordMessages(user: User, input: { type: RecordType; recordId: string; channel?: Channel; page: number; limit: number }) {
  await proveRecord(user, input.type, input.recordId);
  if (!canUseModule(user as never, "activities", "read")) throw new Error("FORBIDDEN");
  // A chat belongs to a lead; an opportunity has its lead's (owner, 27 Dec 2026: it has the student's phone itself).
  // Asked for by name, a closed WhatsApp is said; otherwise its messages just aren't there.
  const wanted = !input.channel || input.channel === "WHATSAPP";
  const refusal = wanted ? await chatsRefusal(user) : null;
  if (refusal && input.channel === "WHATSAPP") throw refusal;

  const leadId = input.type === "LEAD" ? input.recordId : wanted && !refusal
    ? (await queryOne<{ leadId: string | null }>(`select op."leadId" from "Opportunity" op join "Lead" l on l.id = op."leadId" and l."tenantId" = op."tenantId" and l."deletedAt" is null where op."tenantId" = $1 and op.id = $2`, [user.tenantId, input.recordId]))?.leadId ?? null
    : null;
  const values: unknown[] = [];
  const parts = [`select 'OUTBOX' as source, o.id, o."createdAt" as at from "CommunicationOutbox" o where ${outboxOfRecord(user, input.type, input.recordId, input.channel, values)}`];
  if (wanted && !refusal && leadId) {
    values.push(user.tenantId, leadId);
    parts.push(`select 'CHAT', m.id, m."occurredAt" from public."WhatsAppConversation" c join public."WhatsAppMessage" m on m."tenantId" = c."tenantId" and m."conversationId" = c.id
      where c."tenantId" = $${values.length - 1} and c."leadId" = $${values.length}`);
  }
  const all = parts.join(" union all ");
  const [counted, rows] = await Promise.all([
    queryOne<{ total: number }>(`select count(*)::int as total from (${all}) found`, values),
    query<{ source: "OUTBOX" | "CHAT"; id: string }>(`select source, id from (${all}) found order by at desc, id desc limit $${values.length + 1} offset $${values.length + 2}`, [...values, input.limit, (input.page - 1) * input.limit]),
  ]);
  const idsOf = (source: string) => rows.filter((row) => row.source === source).map((row) => row.id);
  const [sent, chat] = await Promise.all([
    query<OutboxRow>(`select ${OUTBOX_COLUMNS}, ${heldMessageColumn(user as never)} from "CommunicationOutbox" o ${OUTBOX_JOINS} where o."tenantId" = $1 and o.id = any($2::text[])`, [user.tenantId, idsOf("OUTBOX")]),
    query<MessageRow & { conversationId: string; leadName: string | null }>(
      `select m.id, m."conversationId", m.direction, m.kind, m.body, m.media, m."templateSnapshot", m."replyToProviderId", m."providerMessageId", m.status, m."errorCode", m.source, u.name as "senderName",
              m."occurredAt", m."deliveredAt", m."readAt", l.name as "leadName", ${opportunityTypeSql("m")} as "opportunityTypeId"
         from public."WhatsAppMessage" m join public."WhatsAppConversation" c on c.id = m."conversationId" and c."tenantId" = m."tenantId" join "Lead" l on l.id = c."leadId" and l."tenantId" = c."tenantId"
         left join "User" u on u.id = m."sentBy" and u."tenantId" = m."tenantId"
        where m."tenantId" = $1 and m.id = any($2::text[]) and c."leadId" = $3`, [user.tenantId, idsOf("CHAT"), leadId]),
  ]);
  const closed = !!sent.length && (await isAboutClosedLead(user, input.type, input.recordId));
  const shapes = new Map<string, Record<string, unknown>>();
  for (const row of sent) shapes.set(`OUTBOX${row.id}`, { ...outboxShape(user, row, 500, closed), openWith: "get_message" });
  // What a template took from a closed lead's other fields stays hidden, as in the chat itself.
  const person = user as unknown as WhatsAppUser;
  const closedLead = chat.length && !(await canOpenLinked(user as never, "LEAD", leadId)) ? (await inTenant(person, (tx) => closedLeads(tx, person, [{ leadId, leadOpen: false }]))).get(leadId!) : undefined;
  for (const row of chat) {
    const shape = chatMessageShape(toChatMessage(person, row, row.leadName, closedLead) as unknown as ChatMessage, 500);
    shapes.set(`CHAT${row.id}`, { ...shape, channel: "WHATSAPP", chatId: row.conversationId, openWith: "read_chat" });
  }
  return { total: counted?.total ?? 0, messages: rows.flatMap((row): Array<Record<string, unknown>> => { const shape = shapes.get(row.source + row.id); return shape ? [shape] : []; }) };
}

const UNAVAILABLE: Record<string, string> = {
  EXPIRED: "The copy of this email is no longer kept.", PENDING: "The copy of this email isn't ready yet.", MISSING: "There is no copy of this email.",
};

/** One sent email or SMS with its text. Missing, of a record they can't open, and of no record at all read the same. */
export async function readRecordMessage(user: User, id: string) {
  const missing = new Error("MESSAGE_NOT_FOUND");
  const found = await queryOne<{ type: string | null; recordId: string | null }>(`select upper("entityType") as type, "entityId" as "recordId" from "CommunicationOutbox" where "tenantId" = $1 and id = $2`, [user.tenantId, id]);
  if (!found?.recordId || (found.type !== "LEAD" && found.type !== "OPPORTUNITY")) throw missing;
  if (!canUseModule(user as never, "activities", "read") || !(await canOpenRecord(user, found.type, found.recordId))) throw missing;
  const values: unknown[] = [];
  const where = outboxOfRecord(user, found.type, found.recordId, undefined, values);
  const row = await queryOne<OutboxRow>(`select ${OUTBOX_COLUMNS}, ${heldMessageColumn(user as never)} from "CommunicationOutbox" o ${OUTBOX_JOINS} where ${where} and o.id = $${values.length + 1}`, [...values, id]);
  if (!row) throw missing;
  const message: Record<string, unknown> = outboxShape(user, row, 20_000, await isAboutClosedLead(user, found.type, found.recordId));
  if (own(row)) {
    const history = await getMessageHistoryForUser(user as never, id).catch((error) => { throw error instanceof MessageHistoryError ? missing : error; });
    message.history = history.events.slice(0, 50).map((event) => ({ what: event.label, at: event.at, reason: event.reason }));
    if (!textHeldBack(user, row)) {
      const content = history.content;
      if (content.available) {
        message.subject = messageText(user, content.subject, row.leadName, 300);
        // The text part as it was sent; an email without one is read from its page.
        message.text = messageText(user, content.text ?? htmlToText(content.previewDocument?.replace(/^[\s\S]*?<body>/, "") ?? ""), row.leadName, 20_000);
      } else message.textLeftOut = UNAVAILABLE[content.reason] ?? "The copy of this email can't be opened.";
    }
  }
  return { message, type: found.type, recordId: found.recordId };
}

/**
 * The labels of activity custom fields that hold a number or an address, whatever they are called: the
 * record's timeline gives a value by its label only, so the field's key and type are looked up here.
 */
export async function activityContactLabels(user: User): Promise<Set<string>> {
  const rows = await query<{ key: string; label: string; type: string }>(
    `select fd.key, fd.label, fd.type from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
      where fd."tenantId" = $1 and od.name = 'activity' and fd."isCustom" = true`, [user.tenantId]);
  return new Set(rows.filter((row) => ["PHONE", "EMAIL"].includes(String(row.type).toUpperCase()) || isContactKey(row.key) || isContactKey(row.label)).map((row) => row.label));
}
