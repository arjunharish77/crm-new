import type { Queryable } from "@/lib/db/query";

// "Waiting for a reply" (owner's answers 1 and 16, 25 Dec 2026). One definition, used by the inbox's list,
// its count, the waiting time on a row and the WhatsApp reports:
//
//   - Only a person's reply is an answer. A message of an automation or a campaign (source AUTOMATION) after
//     the customer wrote leaves the chat waiting.
//   - A reply that failed is not an answer. A person's reply takes the chat out of Waiting when it is stored
//     (a reply still on its way counts); if it then ends as FAILED, refused at once or reported failed later,
//     the chat waits again from the same first unanswered message, unless a later reply did go through.
//   - The wait counts from the customer's own time of their first message that reached us after the last
//     answer was written. A customer who writes again an hour later has still waited from the first message.
//
// The chat keeps the result in "waitingSince" (migration 0212), so the lists never read messages. It is
// worked out again from the chat's messages, never adjusted, so it can't drift: call syncWaiting wherever a
// customer's message is stored, a person's reply is stored, or a person's reply becomes FAILED or stops
// being FAILED. waitingSince in src/lib/whatsapp/inbox.ts states the same rule for the browser and the tests.

/**
 * An answer, on a message under `alias`: a person's reply that didn't fail. A test send of a campaign is a
 * check of the campaign, not a reply to what the customer asked (owner, 26 Dec 2026), so it isn't one.
 */
export const answerSql = (alias: string) => `${alias}.direction = 'OUT' and ${alias}.source = 'USER' and ${alias}.status <> 'FAILED' and ${alias}."templateSnapshot" -> 'campaignTest' is null`;

/** Someone is waiting for a reply in this chat. On a chat under the alias "c". */
export const WAITING_SQL = `c."waitingSince" is not null`;
/** Since when: the customer's first unanswered message. Null when nobody is waiting. On a chat under the alias "c". */
export const WAITING_SINCE_SQL = `c."waitingSince"`;

/**
 * The value from the messages of the chat under the alias "x". A customer's message is unanswered when it
 * reached us ("createdAt", written when it is stored) after the last answer was written ("occurredAt" of
 * our message): a message Meta hands over late, after we wrote, still waits.
 *
 * Both figures are filtered aggregates over the chat's own messages, found through the chat's row and read
 * through the index on ("conversationId", "occurredAt"). Written as a bare min() or max() with the
 * conditions in `where`, PostgreSQL may instead walk the whole workspace's messages in time order until one
 * of this chat turns up, and for a chat with no such message that is every message of the workspace.
 * Migration 0212 gives the chats that existed their value with this same text.
 */
const SINCE_SQL = `(select min(i."occurredAt") filter (where i.direction = 'IN' and i."createdAt" > a.at)
      from public."WhatsAppMessage" i
     cross join (select coalesce(max(s."occurredAt") filter (where ${answerSql("s")}), '-infinity'::timestamptz) as at
                   from public."WhatsAppMessage" s where s."tenantId" = x."tenantId" and s."conversationId" = x.id) a
     where i."tenantId" = x."tenantId" and i."conversationId" = x.id)`;
/** Writes the value for the chats of workspace $1 that `which` picks (on the alias "x"), where it differs from what is stored. */
const syncSql = (which: string) => `update public."WhatsAppConversation" c set "waitingSince" = v.since
    from (select x.id, ${SINCE_SQL} as since from public."WhatsAppConversation" x where x."tenantId" = $1${which}) v
   where c."tenantId" = $1 and c.id = v.id and c."waitingSince" is distinct from v.since`;

/**
 * Works out again whether this chat waits, and since when. The chat is locked first, in a statement of its
 * own: a customer's message and the failure of a reply can be stored at the same moment by two processes,
 * and whichever comes second must see what the first one wrote.
 */
export async function syncWaiting(client: Queryable, tenantId: string, conversationId: string): Promise<void> {
  const chat = (await client.query(`select 1 from public."WhatsAppConversation" c where c."tenantId" = $1 and c.id = $2 for update`, [tenantId, conversationId])).rows[0];
  if (!chat) return;
  await client.query(syncSql(` and x.id = $2`), [tenantId, conversationId]);
}

/**
 * The same for every chat of one workspace, in one statement. For rows put in place without the code that
 * stores messages (a repair, a database check's own rows); nothing in the app needs it day to day.
 */
export async function syncWaitingForWorkspace(client: Queryable, tenantId: string): Promise<void> {
  await client.query(syncSql(""), [tenantId]);
}
