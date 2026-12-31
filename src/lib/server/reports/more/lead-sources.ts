import { cents, costShare, sourceCosts } from "@/lib/server/capture/costs";
import { workspaceDay } from "@/lib/server/reports/period";
import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { GROUP_LIMIT, hiddenForTypes, ReportSql, trend, type MoreEnv, type Row } from "@/lib/server/reports/more/env";

// Lead sources (docs/crm/LEAD_SOURCES_PLAN.md): what each Meta form, Google lead form and agency sent, what became of it and
// what it cost. A source is credited with the leads it brought first; a lead that was already in the CRM counts as "already
// a lead". Opportunities are those of its new leads and those it made itself. Leads in the recycle bin aren't counted.

const CAMPAIGN = `coalesce(nullif(event.campaign->>'campaignId', ''), nullif(event.campaign->>'campaign', ''))`;
const COUNTS = `count(*)::int as received, count(*) filter (where result = 'CREATED')::int as "newLeads", count(*) filter (where result in ('UPDATED', 'UNCHANGED'))::int as again,
  count(*) filter (where status in ('REFUSED', 'FAILED'))::int as refused, count(*) filter (where status = 'WAITING')::int as waiting`;

/** What came in during the dates, one row each; test leads left out. */
function eventsSql(sql: ReportSql) {
  return `with events as materialized (
      select event.way, event."sourceId", ${CAMPAIGN} as "campaignKey", nullif(event.campaign->>'campaign', '') as "campaignName", event.status, event."leadResult" as result, event."leadId",
             case when event."opportunityResult" = 'CREATED' then event."opportunityId" end as "madeOpportunity", event."createdAt"
      from "CaptureEvent" event left join "Lead" lead on lead.id = event."leadId" and lead."tenantId" = event."tenantId"
      where event."tenantId" = ${sql.bind(sql.env.tenantId)} and event.status not in ('TEST', 'GONE') and lead."deletedAt" is null and ${sql.inPeriod(`event."createdAt"`)}
    )`;
}

async function dealsText(sql: ReportSql) {
  const { env } = sql;
  const events = eventsSql(sql), scoped = await sql.records("opportunity", `id, "leadId", "opportunityTypeId", "stageId", amount`), amount = await sql.amount("deal");
  // Somebody who may not see a type's stage can't learn from here that it was won.
  const { types, untyped } = await hiddenForTypes(env, "stageId");
  const seen = [...(types.length ? [`(deal."opportunityTypeId" is null or not (deal."opportunityTypeId" = any(${sql.bind(types, "text[]")})))`] : []), ...(untyped ? [`deal."opportunityTypeId" is not null`] : [])];
  const text = `${events}, deals as materialized (
      select deal.id, deal."leadId", ${amount} as amount, ${["coalesce(stage.\"isWon\", false)", ...seen].join(" and ")} as won
      from (${scoped}) deal left join "StageDefinition" stage on stage.id = deal."stageId" and stage."tenantId" = ${sql.bind(env.tenantId)}
    ), linked as materialized (
      select events."sourceId", events."campaignKey", deals.id, deals.amount, deals.won from events join deals on deals."leadId" = events."leadId" where events."sourceId" is not null and events.result = 'CREATED'
      union
      select events."sourceId", events."campaignKey", deals.id, deals.amount, deals.won from events join deals on deals.id = events."madeOpportunity" where events."sourceId" is not null
    )
    select 'ALL' as level, null as "sourceId", null as "campaignKey", ${DEALS} from (select distinct id, amount, won from linked) once
    union all select 'SOURCE', "sourceId", null, ${DEALS} from (select distinct "sourceId", id, amount, won from linked) once group by "sourceId"
    union all select 'CAMPAIGN', "sourceId", "campaignKey", ${DEALS} from linked where "campaignKey" is not null group by "sourceId", "campaignKey"`;
  return { text, stagesHidden: !!seen.length };
}
const DEALS = `count(*)::int as opportunities, count(*) filter (where won)::int as won, sum(amount) filter (where won)::float8 as "wonValue"`;
const NO_DEALS = { opportunities: 0, won: 0, wonValue: null };

export async function leadSourcesReport(env: MoreEnv): Promise<Row> {
  const opportunities = !!env.user.isPlatformAdmin || (await isFeatureEnabledForTenant(env.tenantId, "opportunityEnabled"));
  const [events, deals, spend] = [new ReportSql(env), new ReportSql(env), new ReportSql(env)];
  const day = events.dayOf(`"createdAt"`), eventText = eventsSql(events), dealQuery = opportunities ? await dealsText(deals) : null;
  const [from, to, today, tenant] = [spend.bind(env.filters.from, "date"), spend.bind(env.filters.to, "date"), spend.bind(workspaceDay(env.now, env.timeZone), "date"), spend.bind(env.tenantId)];
  const share = costShare(from, to, today);
  const [groups, dealRows, spendRows, costs] = await Promise.all([
    events.run(`${eventText}, days as (select *, ${day} as day from events)
      select case when grouping(way) = 0 then 'WAY' when grouping(day) = 0 then 'DAY' when grouping("campaignKey") = 0 then 'CAMPAIGN' else 'SOURCE' end as level,
             way, day, "sourceId", "campaignKey", max("campaignName") as "campaignName", ${COUNTS}
      from days group by grouping sets ((way), (day), ("sourceId"), ("sourceId", "campaignKey"))`),
    dealQuery ? deals.run(dealQuery.text) : [],
    spend.run(`select cost."sourceId", cost."campaignId" as "campaignKey", max(cost."campaignName") as "campaignName", sum(${share.amount})::float8 as spend, sum(cost.clicks)::float8 as clicks
      from "CaptureSpend" cost where cost."tenantId" = ${tenant} and cost.origin <> 'TYPED' and cost."campaignId" <> '' and ${share.falls} group by cost."sourceId", cost."campaignId"`),
    sourceCosts(env.tenantId, env.filters, env.timeZone, env.now),
  ]);
  const at = (level: string) => groups.filter((row) => row.level === level);
  const counted = ({ received, newLeads, again, refused, waiting }: Row): Row => ({ received, newLeads, again, refused, waiting });
  const none = opportunities ? NO_DEALS : {};
  const NOTHING = { received: 0, newLeads: 0, again: 0, refused: 0, waiting: 0 };
  const bySource = new Map(at("SOURCE").filter((row) => row.sourceId).map((row) => [row.sourceId as string, row]));
  const dealsOf = new Map(dealRows.map((row) => [`${row.level}:${row.sourceId ?? ""}:${row.campaignKey ?? ""}`, { opportunities: row.opportunities, won: row.won, wonValue: row.wonValue } as Row]));
  // A source that is off or removed is listed only when there is something to say about it.
  const sources = costs.filter((cost) => bySource.has(cost.sourceId) || cost.amount || (cost.isActive && !cost.removed)).map((cost): Row => ({
    ...(env.admin && !cost.removed ? { sourceId: cost.sourceId } : {}), source: cost.name, state: cost.removed ? "Removed" : cost.isActive ? "On" : "Off",
    ...counted(bySource.get(cost.sourceId) ?? NOTHING), ...(dealsOf.get(`SOURCE:${cost.sourceId}:`) ?? none), spend: cost.amount,
  })).sort((a, b) => b.newLeads - a.newLeads || b.received - a.received || String(a.source).localeCompare(String(b.source)));

  const names = new Map(costs.map((cost) => [cost.sourceId, cost.name])), campaigns = new Map<string, Row>();
  for (const row of [...at("CAMPAIGN").filter((item) => item.sourceId && item.campaignKey), ...spendRows]) {
    const key = `${row.sourceId}:${row.campaignKey}`, had = campaigns.get(key);
    campaigns.set(key, {
      source: names.get(row.sourceId) ?? null, ...NOTHING, ...(dealsOf.get(`CAMPAIGN:${key}`) ?? none), spend: null, clicks: null, ...had,
      campaign: had?.campaign ?? row.campaignName ?? `Campaign ${row.campaignKey}`, ...("spend" in row ? { campaign: row.campaignName ?? had?.campaign ?? `Campaign ${row.campaignKey}`, spend: cents(row.spend), clicks: row.clicks } : counted(row)),
    });
  }
  const allCampaigns = [...campaigns.values()].sort((a, b) => b.newLeads - a.newLeads || (b.spend ?? 0) - (a.spend ?? 0) || String(a.campaign).localeCompare(String(b.campaign)));
  const total = (key: string) => sources.reduce((all, row) => all + Number(row[key] ?? 0), 0);
  return {
    totals: { ...Object.fromEntries(Object.keys(NOTHING).map((key) => [key, total(key)])), ...(dealsOf.get("ALL::") ?? none), spend: sources.some((row) => row.spend !== null) ? cents(total("spend")) : null },
    sources,
    campaigns: allCampaigns.slice(0, GROUP_LIMIT), campaignCount: allCampaigns.length,
    ways: at("WAY").map((row): Row => ({ way: row.way, ...counted(row) })).sort((a, b) => b.received - a.received),
    trend: trend(env, at("DAY"), ["received", "newLeads"]),
    opportunities, stagesHidden: !!dealQuery?.stagesHidden,
  };
}
