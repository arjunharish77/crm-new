import { randomUUID } from "node:crypto";
import type { Queryable } from "@/lib/db/query";
import { ensureSystemActivityType, getObjectId } from "@/lib/repositories/activities-postgres";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { createUserNotification } from "@/lib/server/notifications";
import { signalRecordChanged } from "@/lib/server/realtime-record-refs";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import type { Contact } from "@/lib/whatsapp/meta-events";

// The stored side of a chat: who it is with, its lead, its place on the lead's timeline and who hears about it.
// Every function runs in the caller's transaction, already inside one workspace.

export type Conversation = {
  id: string; tenantId: string; numberId: string; contactUserId: string | null; contactPhone: string | null; contactName: string | null;
  contactUsername: string | null; leadId: string | null; optedOutAt: Date | null; lastInboundAt: Date | null; lastMessageAt: Date | null;
};
export const CONVERSATION_COLUMNS = ["id", "tenantId", "numberId", "contactUserId", "contactPhone", "contactName", "contactUsername", "leadId", "optedOutAt", "lastInboundAt", "lastMessageAt"];
const columns = (alias = "c") => CONVERSATION_COLUMNS.map((name) => `${alias}."${name}"`).join(", ");

/** Chats of one number are found and joined one at a time, so two events can't create the same chat twice. */
export async function lockNumber(client: Queryable, numberId: string) {
  await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`whatsapp-number:${numberId}`]);
}

export async function loadConversation(client: Queryable, tenantId: string, id: string, lock = false): Promise<Conversation | null> {
  return (await client.query<Conversation>(`select ${columns()} from public."WhatsAppConversation" c where c."tenantId" = $1 and c.id = $2${lock ? " for update" : ""}`, [tenantId, id])).rows[0] ?? null;
}

/** Live leads with this number. At most two are read: one is a match, two means "don't guess". */
export async function leadsWithPhone(client: Queryable, tenantId: string, phone: string | null): Promise<string[]> {
  if (!phone) return [];
  return (await client.query<{ id: string }>(
    `select id from "Lead" where "tenantId" = $1 and "deletedAt" is null and regexp_replace(phone, '[^0-9]', '', 'g') = $2 limit 2`, [tenantId, phone.replace(/\D/g, "")])).rows.map((row) => row.id);
}

/** The one live lead with this number; null when there is none, or several (never guessed). */
export async function findLeadByPhone(client: Queryable, tenantId: string, phone: string | null): Promise<string | null> {
  const ids = await leadsWithPhone(client, tenantId, phone);
  return ids.length === 1 ? ids[0] : null;
}

/**
 * A chat whose lead was deleted is a chat with someone who isn't a lead: when the customer writes again
 * it goes back to the unknown numbers (or to another lead with this number, or becomes a new lead),
 * instead of staying on a lead nobody can open.
 */
export async function unlinkDeletedLead(client: Queryable, conversation: Conversation): Promise<Conversation> {
  if (!conversation.leadId) return conversation;
  const live = (await client.query(`select 1 from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [conversation.tenantId, conversation.leadId])).rows[0];
  if (live) return conversation;
  await client.query(`update public."WhatsAppConversation" set "leadId" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [conversation.tenantId, conversation.id]);
  return { ...conversation, leadId: null };
}

/** Moves everything of one chat into another (the same customer, first known by number and then by id). */
async function joinConversations(client: Queryable, keep: Conversation, drop: Conversation): Promise<Conversation> {
  await client.query(`update public."WhatsAppMessage" set "conversationId" = $3, "updatedAt" = now() where "tenantId" = $1 and "conversationId" = $2`, [keep.tenantId, drop.id, keep.id]);
  await client.query(`update public."WhatsAppConversation" c set "lastReceivedAt" = greatest(c."lastReceivedAt", d."lastReceivedAt") from public."WhatsAppConversation" d where c."tenantId" = $1 and c.id = $2 and d."tenantId" = $1 and d.id = $3`, [keep.tenantId, keep.id, drop.id]);
  await client.query(`delete from public."WhatsAppConversation" where "tenantId" = $1 and id = $2`, [keep.tenantId, drop.id]);
  return (await client.query<Conversation>(
    `update public."WhatsAppConversation" c set "contactUserId" = coalesce(c."contactUserId", $3), "contactPhone" = coalesce(c."contactPhone", $4), "contactName" = coalesce(c."contactName", $5),
        "contactUsername" = coalesce(c."contactUsername", $6), "leadId" = coalesce(c."leadId", $7), "lastInboundAt" = greatest(c."lastInboundAt", $8), "lastMessageAt" = greatest(c."lastMessageAt", $9), "optedOutAt" = coalesce(c."optedOutAt", $10), "updatedAt" = now()
      where c."tenantId" = $1 and c.id = $2 returning ${columns()}`,
    [keep.tenantId, keep.id, drop.contactUserId, drop.contactPhone, drop.contactName, drop.contactUsername, drop.leadId, drop.lastInboundAt, drop.lastMessageAt, drop.optedOutAt])).rows[0];
}

/** Records what we now know about a chat's customer, joining another chat that turns out to be the same person. */
export async function updateContact(client: Queryable, conversation: Conversation, contact: Contact): Promise<Conversation> {
  let current = conversation;
  const others = (await client.query<Conversation>(
    `select ${columns()} from public."WhatsAppConversation" c where c."tenantId" = $1 and c."numberId" = $2 and c.id <> $3
        and ((c."contactUserId" is not null and c."contactUserId" = $4) or (c."contactPhone" is not null and c."contactPhone" = $5)) for update`,
    [current.tenantId, current.numberId, current.id, contact.userId, contact.phone])).rows;
  for (const other of others) {
    const samePerson = !other.contactUserId || !contact.userId || other.contactUserId === contact.userId;
    if (samePerson) current = await joinConversations(client, current, other);
    // The number now belongs to someone else: the earlier chat keeps its history without it.
    else await client.query(`update public."WhatsAppConversation" set "contactPhone" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [other.tenantId, other.id]);
  }
  return (await client.query<Conversation>(
    `update public."WhatsAppConversation" c set "contactUserId" = coalesce($3, c."contactUserId"), "contactPhone" = coalesce($4, c."contactPhone"), "contactName" = coalesce($5, c."contactName"),
        "contactUsername" = coalesce($6, c."contactUsername"), "updatedAt" = now()
      where c."tenantId" = $1 and c.id = $2 returning ${columns()}`,
    [current.tenantId, current.id, contact.userId, contact.phone, contact.name, contact.username])).rows[0];
}

export async function findConversation(client: Queryable, tenantId: string, numberId: string, contact: { userId: string | null; phone: string | null }): Promise<Conversation | null> {
  // The id is certain; a phone number can pass to another person, so it only matches a chat with no other id.
  return (await client.query<Conversation>(
    `select ${columns()} from public."WhatsAppConversation" c where c."tenantId" = $1 and c."numberId" = $2
        and (c."contactUserId" = $3 or (c."contactPhone" = $4 and ($3::text is null or c."contactUserId" is null)))
      order by (c."contactUserId" = $3) desc nulls last limit 1 for update`, [tenantId, numberId, contact.userId, contact.phone])).rows[0] ?? null;
}

/** The chat with this customer on this number, created when there is none. Call lockNumber first. */
export async function ensureConversation(client: Queryable, tenantId: string, numberId: string, contact: Contact, leadId: string | null = null): Promise<Conversation> {
  let conversation = await findConversation(client, tenantId, numberId, contact);
  if (!conversation) {
    if (contact.phone) await client.query(`update public."WhatsAppConversation" set "contactPhone" = null, "updatedAt" = now() where "tenantId" = $1 and "numberId" = $2 and "contactPhone" = $3`, [tenantId, numberId, contact.phone]);
    conversation = (await client.query<Conversation>(
      `insert into public."WhatsAppConversation" as c (id, "tenantId", "numberId", "contactUserId", "contactPhone", "contactName", "contactUsername", "leadId")
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning ${columns()}`,
      [randomUUID(), tenantId, numberId, contact.userId, contact.phone, contact.name, contact.username, leadId])).rows[0];
  } else conversation = await unlinkDeletedLead(client, await updateContact(client, conversation, contact));
  const link = conversation.leadId ? null : leadId ?? (await findLeadByPhone(client, tenantId, conversation.contactPhone));
  return link ? linkLead(client, conversation, link) : conversation;
}

export async function linkLead(client: Queryable, conversation: Conversation, leadId: string): Promise<Conversation> {
  await client.query(`update public."WhatsAppConversation" set "leadId" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [conversation.tenantId, conversation.id, leadId]);
  await syncTimeline(client, conversation.tenantId, conversation.id);
  return { ...conversation, leadId };
}

/**
 * The chat on its lead's timeline: one WhatsApp activity per day (workspace time zone), saying how many
 * messages went each way. The words stay in the chat, behind the chat's own permission check.
 */
export async function syncTimeline(client: Queryable, tenantId: string, conversationId: string, touched?: Date) {
  const lead = (await client.query<{ leadId: string; userId: string | null }>(
    `select l.id as "leadId", coalesce((select u.id from "User" u where u.id = l."ownerId" and u."tenantId" = $1), (select u.id from "User" u where u."tenantId" = $1 order by u."createdAt" limit 1)) as "userId"
       from public."WhatsAppConversation" c join "Lead" l on l.id = c."leadId" and l."tenantId" = $1 and l."deletedAt" is null where c."tenantId" = $1 and c.id = $2`, [tenantId, conversationId])).rows[0];
  if (!lead?.userId) return;
  const timeZone = await getTenantTimeZone(tenantId, client);
  const day = `to_char(m."occurredAt" at time zone $3, 'YYYY-MM-DD')`;
  const days = (await client.query<{ day: string }>(
    `select distinct ${day} as day from public."WhatsAppMessage" m where m."tenantId" = $1 and m."conversationId" = $2
        and (m."activityId" is null or m."occurredAt" = $4) order by 1`, [tenantId, conversationId, timeZone, touched ?? null])).rows;
  if (!days.length) return;
  const actor = { id: lead.userId, tenantId } as never;
  const typeId = await ensureSystemActivityType(actor, "WHATSAPP", client);
  const objectId = await getObjectId(actor, client);
  for (const item of days) {
    const totals = (await client.query<{ first: Date; last: Date; received: number; sent: number; failed: number; activityId: string | null }>(
      `select min(m."occurredAt") as first, max(m."occurredAt") as last, count(*) filter (where m.direction = 'IN')::int as received,
              count(*) filter (where m.direction = 'OUT' and m.status <> 'FAILED')::int as sent, count(*) filter (where m.status = 'FAILED')::int as failed,
              (select a.id from "Activity" a where a."tenantId" = $1 and a."leadId" = $5 and a.id in
                (select x."activityId" from public."WhatsAppMessage" x where x."tenantId" = $1 and x."conversationId" = $2 and to_char(x."occurredAt" at time zone $3, 'YYYY-MM-DD') = $4) limit 1) as "activityId"
         from public."WhatsAppMessage" m where m."tenantId" = $1 and m."conversationId" = $2 and ${day} = $4`, [tenantId, conversationId, timeZone, item.day, lead.leadId])).rows[0];
    const outcome = [totals.received ? `${totals.received} received` : "", totals.sent ? `${totals.sent} sent` : "", totals.failed ? `${totals.failed} not delivered` : ""].filter(Boolean).join(", ");
    let activityId = totals.activityId;
    if (activityId) {
      await client.query(
        `update "Activity" set outcome = $3, "activitySortAt" = greatest("activitySortAt", "createdAt", $4), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, activityId, outcome, totals.last]);
    } else {
      activityId = randomUUID();
      await client.query(
        `insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", outcome, "completedAt", "slaStatus", "isRecurring", "createdBy", "createdAt", "updatedAt", "activitySortAt")
         values ($1, $2, $3, $4, $5, $6, $7, 'PENDING', false, $8, $7, now(), $9)`,
        [activityId, tenantId, objectId, typeId, lead.leadId, outcome, totals.first, lead.userId, totals.last]);
    }
    await client.query(
      `update public."WhatsAppMessage" m set "activityId" = $5 where m."tenantId" = $1 and m."conversationId" = $2 and ${day} = $4 and m."activityId" is distinct from $5`,
      [tenantId, conversationId, timeZone, item.day, activityId]);
  }
}

/** Whose chat it is (W3): the lead's owner, or every workspace admin when there is no active owner. */
export async function chatRecipients(client: Queryable, tenantId: string, leadId: string | null): Promise<string[]> {
  const active = `u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'`;
  const owner = leadId ? (await client.query<{ id: string }>(`select u.id from "Lead" l join "User" u on u.id = l."ownerId" where l."tenantId" = $1 and l.id = $2 and l."deletedAt" is null and ${active}`, [tenantId, leadId])).rows : [];
  if (owner.length) return owner.map((row) => row.id);
  return (await client.query<{ id: string }>(`select u.id from "User" u join "Role" r on r.id = u."roleId" where ${active} and ${TENANT_ADMIN_ROLE_SQL}`, [tenantId])).rows.map((row) => row.id);
}

/** One unread notification per chat and person: a run of messages rings once. No message text in it. */
export async function notifyNewMessage(client: Queryable, conversation: Conversation, userIds: string[]) {
  const lead = conversation.leadId ? (await client.query<{ name: string | null }>(`select name from "Lead" where "tenantId" = $1 and id = $2`, [conversation.tenantId, conversation.leadId])).rows[0] : null;
  const from = lead?.name || conversation.contactName || "someone who isn't a lead yet";
  for (const userId of userIds) {
    const waiting = (await client.query(
      `select 1 from "Notification" where "tenantId" = $1 and "userId" = $2 and "isRead" = false and data ->> 'type' = 'WHATSAPP_MESSAGE' and data ->> 'conversationId' = $3 limit 1`,
      [conversation.tenantId, userId, conversation.id])).rows[0];
    if (waiting) continue;
    await createUserNotification({
      tenantId: conversation.tenantId, userId, category: "COMMUNICATIONS", title: "New WhatsApp message", message: `From ${from}`,
      data: { type: "WHATSAPP_MESSAGE", conversationId: conversation.id, ...(conversation.leadId ? { entityType: "LEAD", entityId: conversation.leadId } : {}) },
    }, client);
  }
}

/** Tells open screens that a chat changed (delivered when the transaction commits; carries no content). */
export async function signalChat(client: Queryable, conversation: Pick<Conversation, "id" | "tenantId" | "leadId">, userIds: string[] = []) {
  for (const entityId of [conversation.id, "inbox", ...userIds.map((id) => `user:${id}`)]) await signalRecordChanged(client, { tenantId: conversation.tenantId, entityType: "WHATSAPP", entityId });
  if (conversation.leadId) await signalRecordChanged(client, { tenantId: conversation.tenantId, entityType: "LEAD", entityId: conversation.leadId });
}
