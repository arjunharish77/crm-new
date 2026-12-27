import { query, type Queryable } from "@/lib/db/query";
import type { FrequencyCounts } from "@/lib/whatsapp/campaigns";

// What the frequency limits of Settings › Sending rules count for a lead (owner's answer 12, 25 Dec 2026:
// one limit per lead, whichever way a WhatsApp message goes out). Both WhatsApp campaign routes read it
// from here: campaigns through the workspace's own WhatsApp account (checkLeads in marketing-whatsapp.ts)
// and everything marketing that goes through the outbox, the older provider route included
// (checkFatigueCap in communications.ts).
//
// Counted: every message the CRM queued for the lead, or for one of the lead's opportunities, in the outbox
// (any channel; campaigns and journeys can go to opportunities, owner decision, 27 Dec 2026), and the templates that
// campaigns and automations sent through the WhatsApp account. A person's own chat messages are answers,
// not marketing, and are never counted; nor is a message that failed, or one the outbox suppressed.

const NONE: FrequencyCounts = { day: 0, week: 0, month: 0, channelDay: 0 };

/**
 * For each of these leads: messages in the last day, 7 days and 30 days on every channel, and in the last
 * day on `channel` (for that channel's own daily limit). A lead with none is not in the answer.
 */
export async function leadMarketingCounts(tenantId: string, leadIds: string[], channel: string, client?: Queryable): Promise<Map<string, FrequencyCounts>> {
  const counts = new Map<string, FrequencyCounts>();
  if (!leadIds.length) return counts;
  const add = (rows: Array<{ id: string } & FrequencyCounts>) => {
    for (const row of rows) {
      const have = counts.get(row.id) ?? NONE;
      counts.set(row.id, { day: have.day + row.day, week: have.week + row.week, month: have.month + row.month, channelDay: have.channelDay + row.channelDay });
    }
  };
  add(await query<{ id: string } & FrequencyCounts>(
    `select id, count(*) filter (where "createdAt" >= now() - interval '1 day')::int as day, count(*) filter (where "createdAt" >= now() - interval '7 days')::int as week, count(*)::int as month,
            count(*) filter (where "createdAt" >= now() - interval '1 day' and channel = $3)::int as "channelDay"
       from (
         select "entityId" as id, "createdAt", channel from "CommunicationOutbox" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = any($2::text[]) and "createdAt" >= now() - interval '30 days' and status <> 'SUPPRESSED'
         union all
         select o."leadId", m."createdAt", m.channel from "Opportunity" o join "CommunicationOutbox" m on m."tenantId" = o."tenantId" and m."entityType" = 'OPPORTUNITY' and m."entityId" = o.id
          where o."tenantId" = $1 and o."leadId" = any($2::text[]) and m."createdAt" >= now() - interval '30 days' and m.status <> 'SUPPRESSED'
       ) queued group by 1`, [tenantId, leadIds, channel], client));
  // Through the WhatsApp account: a message is in a chat, and the chat is its lead's. They count towards the
  // limits over every channel, and towards WhatsApp's own daily limit.
  add(await query<{ id: string } & FrequencyCounts>(
    `select c."leadId" as id, count(*) filter (where m."occurredAt" >= now() - interval '1 day')::int as day, count(*) filter (where m."occurredAt" >= now() - interval '7 days')::int as week, count(*)::int as month,
            count(*) filter (where m."occurredAt" >= now() - interval '1 day' and $3 = 'WHATSAPP')::int as "channelDay"
       from public."WhatsAppConversation" c join public."WhatsAppMessage" m on m."tenantId" = c."tenantId" and m."conversationId" = c.id
      where c."tenantId" = $1 and c."leadId" = any($2::text[]) and m.direction = 'OUT' and m.source = 'AUTOMATION' and m.status <> 'FAILED' and m."occurredAt" >= now() - interval '30 days' group by 1`, [tenantId, leadIds, channel], client));
  return counts;
}
