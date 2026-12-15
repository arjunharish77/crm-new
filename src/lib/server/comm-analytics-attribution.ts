import type { Queryable } from "@/lib/db/query";
import { ATTRIBUTION_MODEL } from "@/lib/communication-analytics/metrics";

// Communications P3 WP-3L (P3_PLAN §6.12; LEDGER P3-01 Q15): the versioned campaign attribution model
// LAST_ELIGIBLE_COMMUNICATION_CLICK v1, "attributed, not caused". Outcomes are the CRM's conversions
// (P3-I3): a lead whose status moves into a CONVERTED-category status (AuditLog diff), an opportunity
// created from a lead (the existing CONVERSION touch), an opportunity moved to a won stage. Each distinct
// conversion is credited to the latest COMMUNICATION_CLICK touch of the same lead (a human-like click on a
// campaign email; flagged clicks never get a touch) at most windowDays before it. Opens and deliveries never
// count. Used by the analytics datasets and by WP-3I's per-variant A/B tallies.

export type AttributionRange = { tenantId: string; startsAt: string; endsAt: string; filters: { campaignId: string | null; runId: string | null; windowDays: number } };

export type AttributionRow = { campaignId: string; runId: string | null; variantKey: string | null; linkKey: string | null; conversions: number; leadsConverted: number; opportunitiesCreated: number; opportunitiesWon: number; attributedValue: number | null };

/** LAST_ELIGIBLE_COMMUNICATION_CLICK v1 over conversions whose time falls in the range. */
export async function attributedConversions(tx: Queryable, range: AttributionRange): Promise<AttributionRow[]> {
  const values: unknown[] = [range.tenantId, range.startsAt, range.endsAt, range.filters.windowDays];
  const extra: string[] = [];
  if (range.filters.campaignId) { values.push(range.filters.campaignId); extra.push(`cr."campaignId" = $${values.length}`); }
  if (range.filters.runId) { values.push(range.filters.runId); extra.push(`cr."runId" = $${values.length}`); }
  const rows = (await tx.query(
    `with conv as (
       select 'OPPORTUNITY_CREATED'::text as kind, 'created:' || (t.metadata->>'opportunityId') as cid, t."recordId" as lead_id, t."occurredAt" as at, t.metadata->>'opportunityId' as opp_id
         from "MarketingAttributionTouch" t
        where t."tenantId" = $1 and t."touchType" = 'CONVERSION' and t."recordType" = 'LEAD' and t.metadata ? 'opportunityId'
          and t."occurredAt" >= $2 and t."occurredAt" < $3
       union all
       select 'OPPORTUNITY_WON', 'won:' || h."opportunityId", o."leadId", h."changedAt", h."opportunityId"
         from "OpportunityStageHistory" h
         join "StageDefinition" s on s.id = h."toStageId" and s."isWon" = true
         join "Opportunity" o on o."tenantId" = h."tenantId" and o.id = h."opportunityId"
        where h."tenantId" = $1 and h."changedAt" >= $2 and h."changedAt" < $3
       union all
       select 'LEAD_CONVERTED', 'lead:' || a."entityId", a."entityId", a."createdAt", null
         from "AuditLog" a
        where a."tenantId" = $1 and a."entityType" = 'LEAD' and a.action = 'UPDATE' and a.diff ? 'status'
          and a."createdAt" >= $2 and a."createdAt" < $3
          and crm_lead_status_category($1, a.diff->'status'->>'after') = 'CONVERTED'
          and crm_lead_status_category($1, a.diff->'status'->>'before') <> 'CONVERTED'
     ),
     first_conv as (select distinct on (cid) kind, cid, lead_id, at, opp_id from conv where cid is not null and lead_id is not null order by cid, at),
     credited as (
       select c.kind, c.cid, c.opp_id, k."campaignId", k."runId", k."variantKey", k."linkKey"
         from first_conv c
         join lateral (
           select t."campaignId", t."runId", t.metadata->>'variantKey' as "variantKey", t.metadata->>'linkKey' as "linkKey"
             from "MarketingAttributionTouch" t
            where t."tenantId" = $1 and t.channel = 'COMMUNICATION_CLICK' and t."recordType" = 'LEAD' and t."recordId" = c.lead_id
              and t."campaignId" is not null and t."trackingEventId" is not null
              and t."occurredAt" <= c.at and t."occurredAt" >= c.at - make_interval(days => $4::int)
            order by t."occurredAt" desc, t.id desc
            limit 1) k on true
     )
     select cr."campaignId", cr."runId", cr."variantKey", cr."linkKey",
            count(distinct cr.cid)::int as conversions,
            count(distinct cr.cid) filter (where cr.kind = 'LEAD_CONVERTED')::int as "leadsConverted",
            count(distinct cr.cid) filter (where cr.kind = 'OPPORTUNITY_CREATED')::int as "opportunitiesCreated",
            count(distinct cr.cid) filter (where cr.kind = 'OPPORTUNITY_WON')::int as "opportunitiesWon",
            sum(o.amount) filter (where cr.kind = 'OPPORTUNITY_WON')::float8 as "attributedValue"
       from credited cr
       left join "Opportunity" o on o."tenantId" = $1 and o.id = cr.opp_id
      ${extra.length ? `where ${extra.join(" and ")}` : ""}
      group by 1, 2, 3, 4`,
    values)).rows as AttributionRow[];
  return rows.map((row) => ({ ...row, attributedValue: row.attributedValue === null ? null : Number(row.attributedValue) }));
}


/**
 * WP-3I: distinct attributed conversions per variant of one run, for conversions from the run's creation up
 * to `until` (inclusive), credited only when the last eligible click is a click on that run's email.
 */
export async function attributedConversionsByVariantForRun(tx: Queryable, tenantId: string, runId: string, until: Date, windowDays: number = ATTRIBUTION_MODEL.windowDays): Promise<Map<string, number>> {
  const run = (await tx.query<{ createdAt: Date }>(`select "createdAt" from "MarketingCampaignRun" where "tenantId" = $1 and id = $2`, [tenantId, runId])).rows[0];
  const out = new Map<string, number>();
  if (!run) return out;
  const rows = await attributedConversions(tx, {
    tenantId, startsAt: new Date(run.createdAt).toISOString(), endsAt: new Date(until.getTime() + 1).toISOString(),
    filters: { campaignId: null, runId, windowDays },
  });
  for (const row of rows) {
    const key = row.variantKey ?? "A";
    out.set(key, (out.get(key) ?? 0) + row.conversions);
  }
  return out;
}
