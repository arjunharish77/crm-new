import { execute, query, type Queryable } from "@/lib/db/query";

// Messages of somebody whose data is deleted. A plain delete stops at the first message that was sent: its delivery
// events, the sending service's own record of the attempt and a campaign's list all point at the row. So an email of the
// Communications service, and a campaign's message, stay as an empty row that says a message was sent and to whom no
// longer; the rest goes.

/** What stands where the address was. It can't be written to, so one that still waits is cancelled when its turn comes. */
export const FORGOTTEN_RECIPIENT = "(deleted)";

/** `where` is about "CommunicationOutbox" o; its own values start at $2. Answers with how many messages were forgotten. */
export async function forgetMessages(tenantId: string, where: string, values: unknown[], tx?: Queryable): Promise<number> {
  const messages = await query<{ id: string; stays: boolean }>(
    `select o.id, (o.dispatcher = 'COMM_SERVICE' or exists (select 1 from "MarketingCampaignRecipient" r where r."tenantId" = o."tenantId" and r."outboxId" = o.id)) as stays
       from "CommunicationOutbox" o where o."tenantId" = $1 and (${where})`, [tenantId, ...values], tx);
  const ids = (stays: boolean) => messages.filter((row) => row.stays === stays).map((row) => row.id), kept = ids(true), gone = ids(false);
  if (gone.length) {
    await execute(`delete from "CommunicationDeliveryEvent" where "tenantId" = $1 and "outboxId" = any($2::text[])`, [tenantId, gone], tx);
    await execute(`delete from "CommunicationOutbox" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, gone], tx);
  }
  if (kept.length) {
    await execute(`update "CommunicationDeliveryEvent" set "providerPayload" = '{}', "entityType" = null, "entityId" = null where "tenantId" = $1 and "outboxId" = any($2::text[])`, [tenantId, kept], tx);
    // The older path sends without looking at the address again, so a waiting one is stopped here.
    await execute(
      `update "CommunicationOutbox" set recipient = $3, subject = null, body = '', "entityType" = null, "entityId" = null, "updatedAt" = now(),
              payload = case when dispatcher = 'LEGACY' then '{}'::jsonb else payload end, error = case when dispatcher = 'LEGACY' then null else error end,
              status = case when dispatcher = 'LEGACY' and status = 'QUEUED' then 'CANCELLED' else status end
        where "tenantId" = $1 and id = any($2::text[])`, [tenantId, kept, FORGOTTEN_RECIPIENT], tx);
    // The sealed copy of what was sent: the clean-up job removes it on its next run.
    await execute(`update "CommunicationSentSnapshot" set "expiresAt" = greatest("createdAt", now()) where "tenantId" = $1 and "messageRef" = any($2::text[]) and state in ('PENDING', 'STORED') and "expiresAt" > now()`, [tenantId, kept], tx);
  }
  return messages.length;
}
