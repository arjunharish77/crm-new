import { getCallReportSettings } from "@/lib/server/call-report-settings";
import { byMost, GROUP_LIMIT, LIST_LIMIT, loadPeople, personCells, ReportSql, type MoreEnv, type Row } from "@/lib/server/reports/more/env";

// Opportunities influenced by campaigns (#248). An opportunity is influenced by a campaign when a
// message of it was sent to the opportunity's lead (or the opportunity itself) before it closed, and
// no more days before it was created than the workspace allows (campaignDays in the report limits;
// owner decision, 23 Dec 2026: starts at 90). It says the campaign reached them, not that it
// caused anything. Several campaigns can influence one opportunity: each counts it, totals count it
// once. A campaign message's recipient row stays "queued"; its outbox row says when it went out.

// One pass, with the opportunity's own columns carried along: joining the result back to the
// opportunities makes the planner guess the sizes badly and take seconds on a large workspace.
const DEAL = `id, title, "leadId", "ownerId", "createdAt", "closedAt", amount, won, lost, open`;

async function influenceSql(sql: ReportSql, influenceDays: number) {
  const { env } = sql;
  const scoped = await sql.records("opportunity", `id, title, "leadId", "ownerId", "opportunityTypeId", "stageId", amount, "createdAt", "closedAt"`, env.filters);
  const [amount, title, tenant, days] = [await sql.amount("deal"), await sql.title("deal"), sql.bind(env.tenantId), sql.bind(influenceDays, "int")];
  const inTime = (at: string) => `${at} >= deals."createdAt" - make_interval(days => ${days}) and ${at} < coalesce(deals."closedAt", 'infinity'::timestamptz)`;
  return `with deals as materialized (
      select deal.id, ${title} as title, deal."leadId", deal."ownerId", deal."createdAt", deal."closedAt", ${amount} as amount,
             coalesce(stage."isWon", false) as won, coalesce(stage."isClosed" and not stage."isWon", false) as lost, not coalesce(stage."isClosed" or stage."isWon", false) as open
      from (${scoped}) deal left join "StageDefinition" stage on stage.id = deal."stageId"
    ), sent as materialized (
      select upper(person."entityType") as kind, person."entityId" as record, person."campaignId", message."sentAt" as at
      from "MarketingCampaignRecipient" person join "CommunicationOutbox" message on message."tenantId" = person."tenantId" and message.id = person."outboxId"
      where person."tenantId" = ${tenant} and message."sentAt" is not null
    ), touched as (
      select deals.*, sent."campaignId", sent.at, false as click from deals join sent on sent.kind = 'LEAD' and sent.record = deals."leadId" where ${inTime("sent.at")}
      union all
      select deals.*, sent."campaignId", sent.at, false from deals join sent on sent.kind = 'OPPORTUNITY' and sent.record = deals.id where ${inTime("sent.at")}
      union all
      select deals.*, touch."campaignId", touch."occurredAt", true from deals join "MarketingAttributionTouch" touch
        on touch."tenantId" = ${tenant} and touch."recordType" = 'LEAD' and touch."recordId" = deals."leadId" and touch.channel = 'COMMUNICATION_CLICK' and touch."campaignId" is not null
      where ${inTime(`touch."occurredAt"`)}
    ), influenced as (
      select ${DEAL}, "campaignId", min(at) filter (where not click) as at, bool_or(click) as clicked
      from touched group by ${DEAL}, "campaignId" having bool_or(not click)
    ), once as (select ${DEAL}, min(at) as first, count(*)::int as campaigns, bool_or(clicked) as clicked from influenced group by ${DEAL})`;
}

const COUNTS = (from: string) => `count(*)::int as opportunities, count(*) filter (where ${from}.open)::int as open, count(*) filter (where ${from}.won)::int as won, count(*) filter (where ${from}.lost)::int as lost,
  sum(${from}.amount) filter (where ${from}.open)::float8 as "openValue", sum(${from}.amount) filter (where ${from}.won)::float8 as "wonValue"`;

export async function campaignInfluence(env: MoreEnv) {
  const { campaignDays } = await getCallReportSettings(env.tenantId);
  const [totals, campaigns, top] = [new ReportSql(env), new ReportSql(env), new ReportSql(env)];
  const [totalText, campaignText, topText] = [await influenceSql(totals, campaignDays), await influenceSql(campaigns, campaignDays), await influenceSql(top, campaignDays)];
  const [tenant, limit] = [campaigns.bind(env.tenantId), top.bind(LIST_LIMIT, "int")];
  const [groups, rows, records] = await Promise.all([
    totals.run(`${totalText}
      select grouping("ownerId") as "all", "ownerId", ${COUNTS("once")}, count(*) filter (where first <= "createdAt")::int as "createdAfter", count(*) filter (where clicked)::int as clicked,
             (select count(*)::int from deals) as "allOpportunities"
      from once group by grouping sets ((), ("ownerId"))`),
    campaigns.run(`${campaignText}
      select campaign.id, campaign.name, campaign.channel, campaign.engine, ${COUNTS("influenced")},
             count(*) filter (where influenced.at <= influenced."createdAt")::int as "createdAfter", count(*) filter (where influenced.clicked)::int as clicked
      from influenced join "MarketingCampaign" campaign on campaign.id = influenced."campaignId" and campaign."tenantId" = ${tenant}
      group by campaign.id, campaign.name, campaign.channel, campaign.engine`),
    top.runTitled(`${topText} select id, title, "ownerId", amount::float8 as amount, won, lost, "createdAt", "closedAt", campaigns, clicked from once order by amount desc nulls last, id limit ${limit}`),
  ]);
  const people = await loadPeople(env, [...groups, ...records].map((row) => row.ownerId));
  const { all: _all, ownerId: _owner, ...total } = groups.find((row) => Number(row.all) === 1) ?? { opportunities: 0, allOpportunities: 0 };
  return {
    influenceDays: campaignDays,
    totals: total as Row,
    // The link to the campaign's own page is for admins; others may not be able to open it.
    campaigns: rows.map(({ id, engine, ...row }): Row => ({ ...(env.admin ? { campaignId: id, engine } : {}), ...row })).sort(byMost("opportunities", "name")).slice(0, GROUP_LIMIT),
    people: groups.filter((row) => Number(row.all) === 0).map(({ all: _a, ownerId, allOpportunities: _b, ...row }): Row => ({ ...personCells(people, ownerId), ...row })).sort(byMost("opportunities")),
    records: records.map(({ id, ownerId, won, lost, ...row }): Row => ({ opportunityId: id, ...row, ...personCells(people, ownerId), result: won ? "Won" : lost ? "Lost" : "Open" })),
  };
}
