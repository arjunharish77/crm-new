import { query } from "@/lib/db/query";
import { readSourceSettings, type SourceKind } from "@/lib/capture/sources";
import { workspaceDay } from "@/lib/server/reports/period";

// What each lead source cost in a period, for the reports. A cost for several days is spread evenly over them, and days
// to come aren't spent yet. A price per lead counts for the new leads that are still in the CRM; when the source had an ad
// account before, only for those after the last day that was read from it, or the same leads would be paid for twice.

export type SourceCost = { sourceId: string; name: string; kind: SourceKind; isActive: boolean; removed: boolean; leadSource: string; newLeads: number; /** Null: nothing is known about what it costs. */ amount: number | null };
export type CostPeriod = { from: string | null; to: string | null };

/** The part of a "CaptureSpend" row (alias `cost`) that falls in the dates, and which rows have one. `$from`, `$to` and `$today` are date parameters. */
export const costShare = ($from: string, $to: string, $today: string) => ({
  amount: `cost.amount * (least(cost."toDay", ${$to}, ${$today}) - greatest(cost."fromDay", ${$from}) + 1) / (cost."toDay" - cost."fromDay" + 1)`,
  falls: `cost."fromDay" <= least(${$to}, ${$today}) and (${$from} is null or cost."toDay" >= ${$from})`,
});
export const cents = (value: number) => Math.round(value * 100) / 100;

export async function sourceCosts(tenantId: string, { from, to }: CostPeriod, timeZone: string, now = new Date()): Promise<SourceCost[]> {
  const share = costShare("$2::date", "$3::date", "$4::date");
  const rows = await query<{ id: string; name: string; kind: SourceKind; isActive: boolean; removed: boolean; settings: unknown; spent: number | null; made: number; priced: number; joinedTo: string | null }>(
    `select source.id, source.name, source.kind, source."isActive", source."archivedAt" is not null as removed, source.settings, joined."intoName" as "joinedTo", spent.amount::float8 as spent, coalesce(made.leads, 0)::int as made, coalesce(made.priced, 0)::int as priced
       from "CaptureSource" source
       left join "LeadSourceName" joined on joined."tenantId" = $1 and joined.state = 'JOINED' and joined.key = lower(btrim(coalesce(nullif(source.settings ->> 'leadSource', ''), source.name)))
       left join (select cost."sourceId", sum(${share.amount}) as amount from "CaptureSpend" cost where cost."tenantId" = $1 and ${share.falls} group by cost."sourceId") spent on spent."sourceId" = source.id
       left join (select event."sourceId", count(*) as leads, count(*) filter (where account."lastDay" is null or event."createdAt" >= (account."lastDay" + 1)::timestamp at time zone $5) as priced
                   from "CaptureEvent" event left join (select "sourceId", max("toDay") as "lastDay" from "CaptureSpend" where "tenantId" = $1 and origin <> 'TYPED' group by "sourceId") account on account."sourceId" = event."sourceId"
                   join "Lead" lead on lead.id = event."leadId" and lead."tenantId" = event."tenantId" and lead."deletedAt" is null
                   where event."tenantId" = $1 and event."sourceId" is not null and event."leadResult" = 'CREATED'
                     and ($2::date is null or event."createdAt" >= ($2::date)::timestamp at time zone $5) and ($3::date is null or event."createdAt" < ($3::date + 1)::timestamp at time zone $5)
                   group by event."sourceId") made on made."sourceId" = source.id
      where source."tenantId" = $1`,
    [tenantId, from, to, workspaceDay(now, timeZone), timeZone],
  );
  return rows.map(({ id, settings: stored, spent, made, priced, joinedTo, ...row }) => {
    const settings = readSourceSettings(stored), price = settings.pricePerLead;
    return { sourceId: id, ...row, leadSource: joinedTo ?? (settings.leadSource || row.name), newLeads: made, amount: spent === null && price === null ? null : cents((spent ?? 0) + (price ?? 0) * priced) };
  });
}
