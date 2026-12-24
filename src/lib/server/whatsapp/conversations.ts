import { z } from "zod";
import type { Queryable } from "@/lib/db/query";
import { canUseModule } from "@/lib/module-access";
import { displayPhone } from "@/lib/phone-client";
import { leadChatFor, replyWindow, sendErrorMessage, type MessageStatus } from "@/lib/whatsapp/rules";
import { notDownloadedMessage } from "@/lib/whatsapp/files";
import { createAuditLog, getLeadForTenant } from "@/lib/server/crm";
import { isLeadPhoneHiddenFor } from "@/lib/server/field-permissions";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { recordRealtimeRef } from "@/lib/server/realtime-record-refs";
import { chatScopeSql, inTenant, LIVE_LEAD_SQL, requireWhatsApp, WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { parseInput } from "@/lib/server/whatsapp/connections";
import { chatRecipients, CONVERSATION_COLUMNS, ensureConversation, linkLead, lockNumber, signalChat, type Conversation } from "@/lib/server/whatsapp/store";
import { chatRefusal } from "@/lib/server/whatsapp/messages";
import { HIDDEN_NAME, hideLeadInText, isFieldHidden } from "@/lib/server/record-privacy";

// Reading chats. Every function first checks that the user may open the chat's lead (W3).

const PAGE = 30;
const MESSAGES = 50;
const listInput = z.object({
  view: z.enum(["MINE", "UNREAD", "UNKNOWN", "ALL"]).default("ALL"), search: z.string().trim().max(80).default(""),
  before: z.string().datetime({ offset: true }).optional(), leadId: z.string().max(100).optional(),
}).strict();
const startInput = z.object({ leadId: z.string().min(1).max(100), numberId: z.string().min(1).max(100).optional() }).strict();

// A chat as people see it: on its lead while the lead is there, on no lead once the lead was deleted.
const CHAT_COLUMNS = CONVERSATION_COLUMNS.map((name) => (name === "leadId" ? `case when ${LIVE_LEAD_SQL} then c."leadId" end as "leadId"` : `c."${name}"`)).join(", ");

export async function requireChat(tx: Queryable, user: WhatsAppUser, id: string, lock = false): Promise<Conversation> {
  const values: unknown[] = [user.tenantId, id];
  const scope = chatScopeSql(user, values);
  const row = (await tx.query<Conversation>(
    `select ${CHAT_COLUMNS} from public."WhatsAppConversation" c where c."tenantId" = $1 and c.id = $2 and ${scope}${lock ? " for update of c" : ""}`, values)).rows[0];
  if (!row) throw new WhatsAppError("CHAT_NOT_FOUND");
  return row;
}

// "Mine": the lead's owner; for a chat with no owner, every admin (the same people who are notified).
const mineSql = (user: WhatsAppUser, userParam: number) =>
  `(exists (select 1 from "Lead" o where o.id = c."leadId" and o."tenantId" = $1 and o."deletedAt" is null and o."ownerId" = $${userParam})${user.isTenantAdmin
    ? ` or not exists (select 1 from "Lead" o join "User" u on u.id = o."ownerId" and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' where o.id = c."leadId" and o."tenantId" = $1 and o."deletedAt" is null)` : ""})`;
const unreadSql = (userParam: number) =>
  `(c."lastReceivedAt" is not null and not exists (select 1 from public."WhatsAppConversationRead" r where r."conversationId" = c.id and r."userId" = $${userParam} and r."lastReadAt" >= c."lastReceivedAt"))`;

type ListRow = Conversation & { leadName: string | null; ownerName: string | null; numberPhone: string; numberName: string | null; unread: boolean; preview: string | null; previewKind: string | null; previewDirection: string | null; previewStatus: MessageStatus | null };

export async function listChats(user: WhatsAppUser, input: unknown) {
  const filter = parseInput(listInput, input);
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const settings = await getTenantPhoneSettings(tenantId, tx);
    const hidePhone = isLeadPhoneHiddenFor(user as never);
    const nameHidden = isFieldHidden(user as never, "leads", "name");
    const values: unknown[] = [tenantId, user.id];
    const where = [`c."tenantId" = $1`, chatScopeSql(user, values), `c."lastMessageAt" is not null`];
    if (filter.view === "MINE") where.push(mineSql(user, 2));
    if (filter.view === "UNREAD") where.push(unreadSql(2), mineSql(user, 2));
    if (filter.view === "UNKNOWN") where.push(`not ${LIVE_LEAD_SQL}`);
    if (filter.leadId) { values.push(filter.leadId); where.push(`c."leadId" = $${values.length}`); }
    if (filter.before) { values.push(filter.before); where.push(`c."lastMessageAt" < $${values.length}`); }
    if (filter.search) {
      values.push(`%${filter.search.replace(/[\\%_]/g, "\\$&")}%`);
      const like = `ilike $${values.length}`;
      const digits = filter.search.replace(/\D/g, "");
      let phone = "";
      // Someone who can't see phone numbers can't find them by searching either (a name can be a number).
      if (digits.length >= 4 && hidePhone) where.push("false");
      if (digits.length >= 4 && !hidePhone) { values.push(`%${digits}%`); phone = ` or c."contactPhone" like $${values.length}`; }
      // Nor by a hidden name: the chat then shows no name, and a search mustn't confirm one.
      if (nameHidden) where.push(phone ? `($${values.length - 1}::text is null${phone})` : `($${values.length}::text is null)`);
      else where.push(`(ld.name ${like} or c."contactName" ${like} or c."contactUsername" ${like}${phone})`);
    }
    const rows = (await tx.query<ListRow>(
      `select ${CHAT_COLUMNS}, ld.name as "leadName", ow.name as "ownerName", n."displayPhone" as "numberPhone", n."verifiedName" as "numberName", (${unreadSql(2)} and ${mineSql(user, 2)}) as unread,
              m.body as preview, m.kind as "previewKind", m.direction as "previewDirection", m.status as "previewStatus"
         from public."WhatsAppConversation" c join public."WhatsAppNumber" n on n.id = c."numberId"
         left join "Lead" ld on ld.id = c."leadId" and ld."tenantId" = $1 and ld."deletedAt" is null left join "User" ow on ow.id = ld."ownerId" and ow."tenantId" = $1
         left join lateral (select body, kind, direction, status from public."WhatsAppMessage" x where x."conversationId" = c.id order by x."occurredAt" desc, x.id desc limit 1) m on true
        where ${where.join(" and ")} order by c."lastMessageAt" desc, c.id limit ${PAGE + 1}`, values)).rows;
    return {
      chats: rows.slice(0, PAGE).map((row) => chatView(user, row, hidePhone, settings.phoneDisplayFormat)), hasMore: rows.length > PAGE,
      refs: { inbox: recordRealtimeRef(tenantId, "WHATSAPP", "inbox"), mine: recordRealtimeRef(tenantId, "WHATSAPP", `user:${user.id}`) },
    };
  });
}

/**
 * Message text for this person: without numbers and addresses they may not see, and without the lead's
 * name where names are hidden. A template says "Hi Asha", so the first name is taken out as well as the
 * whole one (as a word of its own, never from inside another word).
 */
export function shownText<T extends string | null | undefined>(user: WhatsAppUser, text: T, leadName: string | null | undefined): T {
  const shown = hideLeadInText(user as never, text, leadName);
  const first = leadName?.trim().split(/\s+/)[0] ?? "";
  if (!shown || first.length < 2 || !isFieldHidden(user as never, "leads", "name")) return shown;
  return shown.replace(new RegExp(`(?<![\\p{L}\\p{N}])${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "gu"), HIDDEN_NAME) as T;
}

export type ChatListRow = ListRow;
export function chatView(user: WhatsAppUser, row: ListRow, hidePhone: boolean, format: Parameters<typeof displayPhone>[1]) {
  const phone = row.contactPhone && !hidePhone ? displayPhone(row.contactPhone, format) : null;
  // Hidden name, owner, and numbers or emails typed in a message (23 Dec 2026).
  const nameHidden = isFieldHidden(user as never, "leads", "name");
  const ownerName = isFieldHidden(user as never, "leads", "ownerId") ? null : row.ownerName;
  return {
    id: row.id, leadId: row.leadId, ownerName, name: nameHidden ? phone || "Name hidden" : row.leadName || row.contactName || (row.contactUsername ? `@${row.contactUsername}` : phone) || "Unknown customer",
    phone, phoneHidden: !!row.contactPhone && hidePhone, username: nameHidden ? null : row.contactUsername, number: { id: row.numberId, phone: row.numberPhone, name: row.numberName },
    lastMessageAt: row.lastMessageAt, unread: row.unread, window: replyWindow(row.lastInboundAt),
    preview: { text: shownText(user, row.preview, row.leadName)?.slice(0, 160) ?? null, kind: row.previewKind, direction: row.previewDirection, status: row.previewStatus },
  };
}

/** The chat button: unread chats that are this user's, and the numbers to write from. Every page asks, so "off" is an answer, not an error. */
export async function chatButton(user: WhatsAppUser) {
  try {
    return { enabled: true as const, ...(await unreadChats(user)) };
  } catch (error) {
    if (error instanceof WhatsAppError && (error.code === "WHATSAPP_OFF" || error.code === "NOT_ALLOWED")) return { enabled: false as const };
    throw error;
  }
}

export async function unreadChats(user: WhatsAppUser) {
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const values: unknown[] = [tenantId, user.id];
    const scope = chatScopeSql(user, values);
    const row = (await tx.query<{ count: number }>(
      `select count(*)::int as count from (select 1 from public."WhatsAppConversation" c where c."tenantId" = $1 and ${unreadSql(2)} and ${mineSql(user, 2)} and ${scope} limit 100) x`, values)).rows[0];
    const numbers = (await tx.query(
      `select n.id, n."displayPhone" as phone, n."verifiedName" as name, n."isDefault" from public."WhatsAppNumber" n join public."WhatsAppConnection" c on c.id = n."connectionId" and c.status = 'ACTIVE'
        where n."tenantId" = $1 and n."isActive" order by n."isDefault" desc, n."createdAt", n."displayPhone"`, [tenantId])).rows;
    return { unread: row?.count ?? 0, canSend: canUseModule(user as never, "leads", "write"), isAdmin: user.isTenantAdmin === true, numbers, ref: recordRealtimeRef(tenantId, "WHATSAPP", `user:${user.id}`) };
  });
}

type MessageRow = {
  id: string; direction: "IN" | "OUT"; kind: string; body: string | null; media: { fileName?: string; mimeType?: string; size?: number; state?: string; reason?: string } | null; templateSnapshot: { name?: string; buttons?: string[] } | null;
  replyToProviderId: string | null; providerMessageId: string | null; status: MessageStatus; errorCode: string | null; source: string; senderName: string | null; occurredAt: Date; deliveredAt: Date | null; readAt: Date | null;
};

export async function getChat(user: WhatsAppUser, id: string, before?: { at: string; id: string } | null) {
  if (before && (!Number.isFinite(Date.parse(before.at)) || before.id.length > 100)) throw new WhatsAppError("REQUEST_INVALID");
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const conversation = await requireChat(tx, user, id);
    const settings = await getTenantPhoneSettings(tenantId, tx);
    const hidePhone = isLeadPhoneHiddenFor(user as never);
    const head = (await tx.query<ListRow>(
      `select ld.name as "leadName", ow.name as "ownerName", n."displayPhone" as "numberPhone", n."verifiedName" as "numberName", ${unreadSql(2)} as unread
         from public."WhatsAppConversation" c join public."WhatsAppNumber" n on n.id = c."numberId" left join "Lead" ld on ld.id = c."leadId" and ld."tenantId" = $1 and ld."deletedAt" is null
         left join "User" ow on ow.id = ld."ownerId" and ow."tenantId" = $1 where c."tenantId" = $1 and c.id = $3`, [tenantId, user.id, id])).rows[0];
    const rows = (await tx.query<MessageRow>(
      `select m.id, m.direction, m.kind, m.body, m.media, m."templateSnapshot", m."replyToProviderId", m."providerMessageId", m.status, m."errorCode", m.source, u.name as "senderName", m."occurredAt", m."deliveredAt", m."readAt"
         from public."WhatsAppMessage" m left join "User" u on u.id = m."sentBy" and u."tenantId" = $1
        where m."tenantId" = $1 and m."conversationId" = $2 ${before ? `and (m."occurredAt", m.id) < ($3::timestamptz, $4)` : ""} order by m."occurredAt" desc, m.id desc limit ${MESSAGES + 1}`,
      before ? [tenantId, id, before.at, before.id] : [tenantId, id])).rows;
    const [textRefusal, templateRefusal] = [await chatRefusal(tx, conversation, "TEXT"), await chatRefusal(tx, conversation, "TEMPLATE")];
    return {
      chat: chatView(user, { ...conversation, ...head, preview: null, previewKind: null, previewDirection: null, previewStatus: null }, hidePhone, settings.phoneDisplayFormat),
      messages: rows.slice(0, MESSAGES).reverse().map((row) => ({
        id: row.id, providerId: row.providerMessageId, direction: row.direction, kind: row.kind, body: shownText(user, row.body, head?.leadName), replyTo: row.replyToProviderId, status: row.status, error: sendErrorMessage(row.errorCode),
        automatic: row.source === "AUTOMATION", senderName: row.senderName, at: row.occurredAt, deliveredAt: row.deliveredAt, readAt: row.readAt,
        template: row.templateSnapshot ? { name: row.templateSnapshot.name ?? null, buttons: row.templateSnapshot.buttons ?? [] } : null,
        file: row.media ? { name: row.media.fileName ?? null, type: row.media.mimeType ?? null, size: row.media.size ?? null, state: row.media.state ?? "PENDING", reason: notDownloadedMessage(row.media.reason) } : null,
      })),
      hasMore: rows.length > MESSAGES,
      canText: textRefusal === null, textRefusal: sendErrorMessage(textRefusal), canTemplate: templateRefusal === null, templateRefusal: sendErrorMessage(templateRefusal),
      ref: recordRealtimeRef(tenantId, "WHATSAPP", id),
    };
  });
}

export async function markChatRead(user: WhatsAppUser, id: string) {
  await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const conversation = await requireChat(tx, user, id);
    if (!conversation.lastInboundAt) return;
    // Copied inside the database: a JavaScript date would lose the microseconds and leave the chat unread.
    await tx.query(
      `insert into public."WhatsAppConversationRead" ("tenantId", "conversationId", "userId", "lastReadAt")
       select "tenantId", id, $3, "lastReceivedAt" from public."WhatsAppConversation" where "tenantId" = $1 and id = $2 and "lastReceivedAt" is not null
       on conflict ("conversationId", "userId") do update set "lastReadAt" = greatest("WhatsAppConversationRead"."lastReadAt", excluded."lastReadAt")`, [tenantId, id, user.id]);
    await tx.query(
      `update "Notification" set "isRead" = true, "readAt" = now() where "tenantId" = $1 and "userId" = $2 and "isRead" = false and data ->> 'type' = 'WHATSAPP_MESSAGE' and data ->> 'conversationId' = $3`, [tenantId, user.id, id]);
  });
}

/** Opens the chat with a lead on one of our numbers, making an empty one when there is none. */
export async function openLeadChat(user: WhatsAppUser, input: unknown): Promise<{ conversationId: string }> {
  const data = parseInput(startInput, input);
  const lead = (await getLeadForTenant(user as never, data.leadId)) as { id: string } | null;
  if (!lead) throw new WhatsAppError("LEAD_NOT_FOUND");
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    // Without a chosen number, the chat that is already going on comes first: the one with the lead's
    // number as it is now. A chat with a number the lead no longer has would send to its old owner.
    const chats = (await tx.query<{ id: string; contactPhone: string | null }>(
      `select id, "contactPhone" from public."WhatsAppConversation" where "tenantId" = $1 and "leadId" = $2 and ($3::text is null or "numberId" = $3) order by "lastMessageAt" desc nulls last, id`, [tenantId, lead.id, data.numberId ?? null])).rows;
    const existing = leadChatFor(chats, await leadPhone(tx, tenantId, lead.id));
    if (existing) return { conversationId: existing.id };
    return { conversationId: (await openChatWithLead(tx, tenantId, lead.id, data.numberId ?? null)).id };
  });
}

/** The lead's number as it is now, when WhatsApp can be sent to it; else null. */
async function leadPhone(tx: Queryable, tenantId: string, leadId: string): Promise<string | null> {
  const phone = (await tx.query<{ phone: string | null }>(`select phone from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null and "phoneReviewReason" is null`, [tenantId, leadId])).rows[0]?.phone;
  return phone && /^\+[0-9]{6,15}$/.test(phone) ? phone : null;
}

export async function openChatWithLead(tx: Queryable, tenantId: string, leadId: string, numberId: string | null): Promise<Conversation> {
  const number = (await tx.query<{ id: string }>(
    `select n.id from public."WhatsAppNumber" n join public."WhatsAppConnection" c on c.id = n."connectionId" and c.status = 'ACTIVE' where n."tenantId" = $1 and n."isActive" and ($2::text is null and n."isDefault" or n.id = $2)`, [tenantId, numberId])).rows[0];
  if (!number) throw new WhatsAppError("NO_NUMBER");
  const phone = await leadPhone(tx, tenantId, leadId);
  if (!phone) throw new WhatsAppError("LEAD_HAS_NO_PHONE");
  await lockNumber(tx, number.id);
  const conversation = await ensureConversation(tx, tenantId, number.id, { userId: null, phone, name: null, username: null }, leadId);
  // Two leads can share a phone number: the chat stays with the lead it already belongs to.
  if (conversation.leadId !== leadId) throw new WhatsAppError("CHAT_LINKED");
  return conversation;
}

/** Gives a chat from an unknown number to a lead the user can open. */
export async function linkChat(user: WhatsAppUser, id: string, input: unknown) {
  const { leadId } = parseInput(z.object({ leadId: z.string().min(1).max(100) }).strict(), input);
  if (!(await getLeadForTenant(user as never, leadId))) throw new WhatsAppError("LEAD_NOT_FOUND");
  await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    const conversation = await requireChat(tx, user, id, true);
    if (conversation.leadId) throw new WhatsAppError("CHAT_LINKED");
    await signalChat(tx, await linkLead(tx, conversation, leadId), await chatRecipients(tx, tenantId, leadId));
    await createAuditLog(user as never, "UPDATE", "LEAD", leadId, null, null, { whatsappChatLinked: id }, tx as never);
  });
}
