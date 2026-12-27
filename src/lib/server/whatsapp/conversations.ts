import { z } from "zod";
import type { Queryable } from "@/lib/db/query";
import { displayPhone } from "@/lib/phone-client";
import { leadChatFor, replyWindow, sendErrorMessage, type MessageStatus } from "@/lib/whatsapp/rules";
import { notDownloadedMessage } from "@/lib/whatsapp/files";
import { messageCampaignTest } from "@/lib/whatsapp/campaigns";
import { createAuditLog, getLeadForTenant } from "@/lib/server/crm";
import { isLeadPhoneHiddenFor } from "@/lib/server/field-permissions";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { recordRealtimeRef } from "@/lib/server/realtime-record-refs";
import { chatScopeSql, closedLeads, inTenant, leadOpenSql, LIVE_LEAD_SQL, mayUseWhatsApp, requireWhatsApp, usesLeads, usesOpportunities, WhatsAppError, writesThroughOpportunity, type ClosedLead, type ClosedLeads, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { parseInput } from "@/lib/server/whatsapp/connections";
import { chatRecipients, CONVERSATION_COLUMNS, ensureConversation, linkLead, lockNumber, signalChat, type Conversation } from "@/lib/server/whatsapp/store";
import { chatRefusal } from "@/lib/server/whatsapp/messages";
import { numberForNewChat, numbersForPerson } from "@/lib/server/whatsapp/numbers";
import type { FieldPermissionUser } from "@/lib/field-permission-map";
import { mayBeHiddenNumber, searchableName, searchClause } from "@/lib/server/list-filters";
import { HIDDEN_EMAIL, HIDDEN_NUMBER, hideContactsInText, isFieldHidden } from "@/lib/server/record-privacy";
import { opportunityTypeSql, shownMessage, shownText } from "@/lib/server/whatsapp/shown-message";

// Reading chats. Every function first checks that the user may open the chat: through its lead (W3) or an
// opportunity of that lead (owner decision, 27 Dec 2026). With the lead itself closed to them, they get the
// student's name, phone and email, which are the opportunity's too, and never its owner or other fields: the
// chat says `leadClosed` and links to the opportunity.

const PAGE = 30;
const MESSAGES = 50;
const listInput = z.object({
  view: z.enum(["MINE", "UNREAD", "UNKNOWN", "ALL"]).default("ALL"), search: z.string().trim().max(80).default(""),
  before: z.string().datetime({ offset: true }).optional(), leadId: z.string().max(100).optional(),
}).strict();
const startInput = z.object({ leadId: z.string().min(1).max(100), numberId: z.string().min(1).max(100).optional(), opportunityId: z.string().min(1).max(100).nullish() }).strict();

// A chat as people see it: on its lead while the lead is there, on no lead once the lead was deleted.
export const CHAT_COLUMNS = CONVERSATION_COLUMNS.map((name) => (name === "leadId" ? `case when ${LIVE_LEAD_SQL} then c."leadId" end as "leadId"` : `c."${name}"`)).join(", ");

/** A chat, and whether this person can open its lead too (`leadOpen` false: they have it through an opportunity). */
export type OpenChat = Conversation & { leadOpen?: boolean };
/** `need` "write": to send in it. */
export async function requireChat(tx: Queryable, user: WhatsAppUser, id: string, lock = false, need: "read" | "write" = "read"): Promise<OpenChat> {
  const values: unknown[] = [user.tenantId, id];
  const scope = chatScopeSql(user, values, need);
  const row = (await tx.query<OpenChat>(
    `select ${CHAT_COLUMNS}, ${leadOpenSql(user, values)} as "leadOpen" from public."WhatsAppConversation" c where c."tenantId" = $1 and c.id = $2 and ${scope}${lock ? " for update of c" : ""}`, values)).rows[0];
  if (row) return row;
  // Theirs to read, through a lead or an opportunity their role can't edit: said as that, not as a missing chat.
  if (need === "write") { await requireChat(tx, user, id); throw new WhatsAppError("CHAT_READ_ONLY"); }
  throw new WhatsAppError("CHAT_NOT_FOUND");
}

// "Mine": the lead's owner; for a chat with no owner, every admin (the same people who are notified).
export const mineSql = (user: WhatsAppUser, userParam: number) =>
  `(exists (select 1 from "Lead" o where o.id = c."leadId" and o."tenantId" = $1 and o."deletedAt" is null and o."ownerId" = $${userParam})${user.isTenantAdmin
    ? ` or not exists (select 1 from "Lead" o join "User" u on u.id = o."ownerId" and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' where o.id = c."leadId" and o."tenantId" = $1 and o."deletedAt" is null)` : ""})`;
// Unread by this person. The chats of someone who no longer works here pass to the admins, and what that
// person had read stays read for them (as when a lead gets a new owner, migration 0209).
export const unreadSql = (user: WhatsAppUser, userParam: number) =>
  `(c."lastReceivedAt" is not null and not exists (select 1 from public."WhatsAppConversationRead" r where r."conversationId" = c.id and r."lastReadAt" >= c."lastReceivedAt" and (r."userId" = $${userParam}${user.isTenantAdmin
    ? ` or r."userId" = (select o."ownerId" from "Lead" o join "User" u on u.id = o."ownerId" where o.id = c."leadId" and o."tenantId" = $1 and not (u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'))` : ""})))`;

/**
 * Adds "matches what was typed" to a list of chats (alias c, with its live lead joined as ld): by the
 * lead's name, the customer's WhatsApp name or username, or the digits of their number. The chat window,
 * the inbox page and the message log share it, so what is hidden from a person can't be found in any of
 * them: names are compared without the numbers and email addresses that are hidden (a name can be one).
 */
export function addChatSearch(where: string[], values: unknown[], user: WhatsAppUser, search: string) {
  if (!search) return;
  const reader = user as FieldPermissionUser;
  const hidePhone = isLeadPhoneHiddenFor(reader);
  const digits = search.replace(/\D/g, "");
  // Someone who can't see phone numbers or addresses can't find them by searching either.
  if ((digits.length >= 4 && hidePhone) || mayBeHiddenNumber(reader, search)) { where.push("false"); return; }
  const conditions: string[] = [];
  // Nor by a hidden name: the chat then shows no name, and a search mustn't confirm one.
  if (!isFieldHidden(reader, "leads", "name")) {
    values.push(`%${search.replace(/[\\%_]/g, "\\$&")}%`);
    const like = `ilike $${values.length}`;
    conditions.push(...["ld.name", 'c."contactName"', 'c."contactUsername"'].map((column) => `${searchableName(reader, column)} ${like}`));
  }
  if (digits.length >= 4) { values.push(`%${digits}%`); conditions.push(`c."contactPhone" like $${values.length}`); }
  where.push(searchClause(conditions));
}

type ListRow = Conversation & {
  leadName: string | null; ownerName: string | null; numberPhone: string; numberName: string | null; unread: boolean; preview: string | null; previewKind: string | null; previewDirection: string | null; previewStatus: MessageStatus | null;
  /**
   * The newest message's template snapshot, source and opportunity type: its text is drawn for the person
   * asking (`shownMessage`). Not optional: a preview without them would show a hidden field's value.
   */
  previewSnapshot: unknown; previewSource: string | null; previewOpportunityTypeId: string | null;
  /** False: this person has the chat through an opportunity and can't open its lead (`leadOpenSql`). */
  leadOpen?: boolean;
};
/** A chat's newest message for its list line (the chat is alias c; the result is alias m), with what `shownMessage` needs. */
export const PREVIEW_JOIN = `left join lateral (select x.body, x.kind, x.direction, x.status, x."templateSnapshot" as snapshot, x.source, ${opportunityTypeSql("x")} as "opportunityTypeId"
          from public."WhatsAppMessage" x where x."conversationId" = c.id order by x."occurredAt" desc, x.id desc limit 1) m on true`;
export const PREVIEW_COLUMNS = `m.body as preview, m.kind as "previewKind", m.direction as "previewDirection", m.status as "previewStatus", m.snapshot as "previewSnapshot", m.source as "previewSource", m."opportunityTypeId" as "previewOpportunityTypeId"`;

export async function listChats(user: WhatsAppUser, input: unknown) {
  const filter = parseInput(listInput, input);
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const settings = await getTenantPhoneSettings(tenantId, tx);
    const hidePhone = isLeadPhoneHiddenFor(user as never);
    const values: unknown[] = [tenantId, user.id];
    const where = [`c."tenantId" = $1`, chatScopeSql(user, values), `c."lastMessageAt" is not null`];
    if (filter.view === "MINE") where.push(mineSql(user, 2));
    if (filter.view === "UNREAD") where.push(unreadSql(user, 2), mineSql(user, 2));
    if (filter.view === "UNKNOWN") where.push(`not ${LIVE_LEAD_SQL}`);
    if (filter.leadId) { values.push(filter.leadId); where.push(`c."leadId" = $${values.length}`); }
    if (filter.before) { values.push(filter.before); where.push(`c."lastMessageAt" < $${values.length}`); }
    addChatSearch(where, values, user, filter.search);
    const rows = (await tx.query<ListRow>(
      `select ${CHAT_COLUMNS}, ${leadOpenSql(user, values)} as "leadOpen", ld.name as "leadName", ow.name as "ownerName", n."displayPhone" as "numberPhone", n."verifiedName" as "numberName", (${unreadSql(user, 2)} and ${mineSql(user, 2)}) as unread,
              ${PREVIEW_COLUMNS}
         from public."WhatsAppConversation" c join public."WhatsAppNumber" n on n.id = c."numberId"
         left join "Lead" ld on ld.id = c."leadId" and ld."tenantId" = $1 and ld."deletedAt" is null left join "User" ow on ow.id = ld."ownerId" and ow."tenantId" = $1
         ${PREVIEW_JOIN}
        where ${where.join(" and ")} order by c."lastMessageAt" desc nulls last, c.id limit ${PAGE + 1}`, values)).rows;
    const closed = await closedLeads(tx, user, rows);
    return {
      chats: rows.slice(0, PAGE).map((row) => chatView(user, row, hidePhone, settings.phoneDisplayFormat, closed)), hasMore: rows.length > PAGE,
      refs: { inbox: recordRealtimeRef(tenantId, "WHATSAPP", "inbox"), mine: recordRealtimeRef(tenantId, "WHATSAPP", `user:${user.id}`) },
    };
  });
}

// Message text for one person is decided in shown-message.ts; `shownText` is still exported from here for the callers that had it.
export { shownText };

/** A name as this person may read it: a customer without a name is saved under their number, which may be hidden from them. */
export function nameInChat(user: WhatsAppUser, name: string | null | undefined) {
  const shown = hideContactsInText(user as never, name);
  return shown === HIDDEN_NUMBER || shown === HIDDEN_EMAIL ? null : shown;
}

/** For a chat whose lead is closed to this person: that it is, and the opportunity to link to and name under the student's name. */
export const closedLeadFields = (user: WhatsAppUser, closed: ClosedLead | undefined) => (closed ? {
  leadClosed: true as const, opportunityId: closed.opportunityId, opportunityTitle: isFieldHidden(user as never, "opportunities", "title", closed.typeId ?? undefined) ? null : nameInChat(user, closed.title),
} : {});

export type ChatListRow = ListRow;
/** `closed`: the chats' leads this person can't open (`closedLeads`). */
export function chatView(user: WhatsAppUser, row: ListRow, hidePhone: boolean, format: Parameters<typeof displayPhone>[1], closed: ClosedLeads) {
  const about = row.leadId ? closed.get(row.leadId) : undefined;
  const phone = row.contactPhone && !hidePhone ? displayPhone(row.contactPhone, format) : null;
  // Hidden name, owner, and numbers or emails typed in a message (23 Dec 2026).
  const nameHidden = isFieldHidden(user as never, "leads", "name");
  const ownerName = about || isFieldHidden(user as never, "leads", "ownerId") ? null : row.ownerName;
  return {
    id: row.id, leadId: row.leadId, ...closedLeadFields(user, about), ownerName, name: nameHidden ? phone || "Name hidden" : nameInChat(user, row.leadName) || nameInChat(user, row.contactName) || (row.contactUsername ? `@${row.contactUsername}` : phone) || "Unknown customer",
    phone, phoneHidden: !!row.contactPhone && hidePhone, username: nameHidden ? null : row.contactUsername, number: { id: row.numberId, phone: row.numberPhone, name: row.numberName },
    lastMessageAt: row.lastMessageAt, unread: row.unread, window: replyWindow(row.lastInboundAt),
    // The newest message's first words, as this person may read that message (a hidden field's value stays hidden here too).
    preview: { text: shownMessage(user, { body: row.preview, templateSnapshot: row.previewSnapshot, source: row.previewSource, opportunityTypeId: row.previewOpportunityTypeId }, row.leadName, about).body?.slice(0, 160) ?? null, kind: row.previewKind, direction: row.previewDirection, status: row.previewStatus },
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
      `select count(*)::int as count from (select 1 from public."WhatsAppConversation" c where c."tenantId" = $1 and ${unreadSql(user, 2)} and ${mineSql(user, 2)} and ${scope} limit 100) x`, values)).rows[0];
    // The numbers this person may start a chat from (W16), the one their new chats start from first.
    const numbers = (await numbersForPerson(tx, user, tenantId)).map((number) => ({ id: number.id, phone: number.phone, name: number.name, isDefault: number.isDefault }));
    return { unread: row?.count ?? 0, canSend: mayUseWhatsApp(user, "write", true), canUseLeads: usesLeads(user, "write"), isAdmin: user.isTenantAdmin === true, numbers, ref: recordRealtimeRef(tenantId, "WHATSAPP", `user:${user.id}`) };
  });
}

export type MessageRow = {
  id: string; direction: "IN" | "OUT"; kind: string; body: string | null; media: { fileName?: string; mimeType?: string; size?: number; state?: string; reason?: string } | null; templateSnapshot: { name?: string; buttons?: string[] } | null;
  replyToProviderId: string | null; providerMessageId: string | null; status: MessageStatus; errorCode: string | null; source: string; senderName: string | null; occurredAt: Date; deliveredAt: Date | null; readAt: Date | null;
  /** The type of the opportunity the message's blanks were read from (`opportunityTypeSql`); an opportunity's fields are hidden per type. */
  opportunityTypeId?: string | null;
};

/** A message as the chat shows it to this person. */
export function toChatMessage(user: WhatsAppUser, row: MessageRow, leadName: string | null | undefined, closed?: ClosedLead) {
  // The text and the template's parts as this person may read them: a blank filled from a field hidden from
  // them is a placeholder (owner, 26 Dec 2026), and numbers, addresses and a hidden name are taken out as before.
  const shown = shownMessage(user, row, leadName, closed);
  return {
    id: row.id, providerId: row.providerMessageId, direction: row.direction, kind: row.kind, body: shown.body, replyTo: row.replyToProviderId, status: row.status, error: sendErrorMessage(row.errorCode),
    automatic: row.source === "AUTOMATION", senderName: row.senderName, at: row.occurredAt, deliveredAt: row.deliveredAt, readAt: row.readAt,
    // Besides the name and buttons: a heading's file or place, an offer, a carousel's cards (W15). Never a storage key or a login code.
    template: shown.template,
    // Under the message: "Part of this message is hidden from you."
    ...(shown.hiddenPart ? { hiddenPart: true } : {}),
    // The campaign that sent it, by the name it had then (bulk campaigns, W11); null for every other message.
    campaign: (row.templateSnapshot as { campaign?: { name?: string } } | null)?.campaign?.name ?? null,
    // A person's test send of a campaign's message (owner's answer 13): the chat says which campaign.
    campaignTest: messageCampaignTest(row.templateSnapshot)?.name ?? null,
    file: row.media ? { name: row.media.fileName ?? null, type: row.media.mimeType ?? null, size: row.media.size ?? null, state: row.media.state ?? "PENDING", reason: notDownloadedMessage(row.media.reason) } : null,
  };
}

export async function getChat(user: WhatsAppUser, id: string, before?: { at: string; id: string } | null) {
  if (before && (!Number.isFinite(Date.parse(before.at)) || before.id.length > 100)) throw new WhatsAppError("REQUEST_INVALID");
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const conversation = await requireChat(tx, user, id);
    const settings = await getTenantPhoneSettings(tenantId, tx);
    const hidePhone = isLeadPhoneHiddenFor(user as never);
    const head = (await tx.query<ListRow>(
      `select ld.name as "leadName", ow.name as "ownerName", n."displayPhone" as "numberPhone", n."verifiedName" as "numberName", ${unreadSql(user, 2)} as unread
         from public."WhatsAppConversation" c join public."WhatsAppNumber" n on n.id = c."numberId" left join "Lead" ld on ld.id = c."leadId" and ld."tenantId" = $1 and ld."deletedAt" is null
         left join "User" ow on ow.id = ld."ownerId" and ow."tenantId" = $1 where c."tenantId" = $1 and c.id = $3`, [tenantId, user.id, id])).rows[0];
    // The place is the message itself, with its time as the database has it: the caller's time has only
    // milliseconds, which would skip or repeat messages of the same moment. It counts when the message is gone.
    const place = `(coalesce((select b."occurredAt" from public."WhatsAppMessage" b where b."tenantId" = $1 and b."conversationId" = $2 and b.id = $4), $3::timestamptz), $4)`;
    const rows = (await tx.query<MessageRow>(
      `select m.id, m.direction, m.kind, m.body, m.media, m."templateSnapshot", m."replyToProviderId", m."providerMessageId", m.status, m."errorCode", m.source, u.name as "senderName", m."occurredAt", m."deliveredAt", m."readAt",
              ${opportunityTypeSql("m")} as "opportunityTypeId"
         from public."WhatsAppMessage" m left join "User" u on u.id = m."sentBy" and u."tenantId" = $1
        where m."tenantId" = $1 and m."conversationId" = $2 ${before ? `and (m."occurredAt", m.id) < ${place}` : ""} order by m."occurredAt" desc, m.id desc limit ${MESSAGES + 1}`,
      before ? [tenantId, id, before.at, before.id] : [tenantId, id])).rows;
    const closed = await closedLeads(tx, user, [conversation]);
    // Someone who may edit only leads, or only opportunities, writes in the chats those open for them.
    const partly = usesLeads(user, "write") !== usesOpportunities(user, "write");
    const readOnly = partly && (usesLeads(user, "write") ? closed.size > 0 : !(await mayWriteIn(tx, user, id)));
    const cannot = readOnly ? new WhatsAppError("CHAT_READ_ONLY").userMessage : null;
    const [textRefusal, templateRefusal] = [await chatRefusal(tx, conversation, "TEXT"), await chatRefusal(tx, conversation, "TEMPLATE")];
    return {
      chat: chatView(user, { ...conversation, ...head, preview: null, previewKind: null, previewDirection: null, previewStatus: null, previewSnapshot: null, previewSource: null, previewOpportunityTypeId: null }, hidePhone, settings.phoneDisplayFormat, closed),
      messages: rows.slice(0, MESSAGES).reverse().map((row) => toChatMessage(user, row, head?.leadName, closed.get(conversation.leadId ?? ""))),
      hasMore: rows.length > MESSAGES,
      canText: !cannot && textRefusal === null, textRefusal: cannot ?? sendErrorMessage(textRefusal), canTemplate: !cannot && templateRefusal === null, templateRefusal: cannot ?? sendErrorMessage(templateRefusal),
      ref: recordRealtimeRef(tenantId, "WHATSAPP", id),
    };
  });
}

const mayWriteIn = (tx: Queryable, user: WhatsAppUser, id: string) => requireChat(tx, user, id, false, "write").then(() => true, (error: unknown) => {
  if (error instanceof WhatsAppError && error.code === "CHAT_READ_ONLY") return false;
  throw error;
});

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

/**
 * Opens the chat with a lead on one of our numbers, making an empty one when there is none. `opportunityId`:
 * the opportunity it is opened from; someone who can't open the lead writes to the student from there.
 */
export async function openLeadChat(user: WhatsAppUser, input: unknown): Promise<{ conversationId: string }> {
  const data = parseInput(startInput, input);
  const lead = (await getLeadForTenant(user as never, data.leadId)) as { id: string } | null;
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    if (!(lead && usesLeads(user, "write")) && !(data.opportunityId && (await writesThroughOpportunity(tx, user, data.leadId, data.opportunityId)))) throw new WhatsAppError(lead && usesLeads(user, "read") ? "NOT_ALLOWED" : "LEAD_NOT_FOUND");
    // Without a chosen number, the chat that is already going on comes first: the one with the lead's
    // number as it is now. A chat with a number the lead no longer has would send to its old owner.
    const chats = (await tx.query<{ id: string; contactPhone: string | null }>(
      `select id, "contactPhone" from public."WhatsAppConversation" where "tenantId" = $1 and "leadId" = $2 and ($3::text is null or "numberId" = $3) order by "lastMessageAt" desc nulls last, id`, [tenantId, data.leadId, data.numberId ?? null])).rows;
    const phone = await leadPhone(tx, tenantId, data.leadId);
    const existing = leadChatFor(chats, phone);
    if (existing) return { conversationId: existing.id };
    if (!phone && data.opportunityId) throw new WhatsAppError("OPPORTUNITY_HAS_NO_PHONE");
    // A new chat: from a number this person's team may use; without a choice, their team's default (W16).
    return { conversationId: (await openChatWithLead(tx, tenantId, data.leadId, await numberForNewChat(tx, user, tenantId, data.numberId ?? null))).id };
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
    // This changes the lead: Opportunities alone isn't enough.
    if (!usesLeads(user, "write")) throw new WhatsAppError("NOT_ALLOWED");
    const conversation = await requireChat(tx, user, id, true);
    if (conversation.leadId) throw new WhatsAppError("CHAT_LINKED");
    await signalChat(tx, await linkLead(tx, conversation, leadId), await chatRecipients(tx, tenantId, leadId));
    await createAuditLog(user as never, "UPDATE", "LEAD", leadId, null, null, { whatsappChatLinked: id }, tx as never);
  });
}
