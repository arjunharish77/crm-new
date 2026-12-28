import { inbuiltReportOption, reportStatus } from "@/lib/report-catalog";
import { query } from "@/lib/db/query";
import { getCallReportSettings } from "@/lib/server/call-report-settings";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { getFunnelBySourceCampaignReportForTenant } from "@/lib/server/inbuilt-reports";
import type { McpCaller } from "@/lib/server/mcp/access";
import { mayReadTemplates } from "@/lib/server/mcp/drafts";
import { reportRefusal } from "@/lib/server/mcp/reports";
import { answerTable, tableRoom, type AnswerColumn } from "@/lib/server/mcp/table-answer";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { usableReportFilters, type ReportFilters } from "@/lib/server/report-scope";
import { assertReportAccess } from "@/lib/server/reports/access";
import { getMoreReportForTenant } from "@/lib/server/reports/more";
import { loadMoreEnv, ReportSql } from "@/lib/server/reports/more/env";
import { workspaceDay } from "@/lib/server/reports/period";
import { ToolError } from "@/mcp/types";

// "Which source, campaign or email template brought the most admissions?" By source and by campaign the
// figures are those of two reports of the CRM, read through the reports' own functions. By email template
// the CRM has no report: it is counted here, by the same rule and for the same people as the report
// "Opportunities influenced by campaigns" (server/reports/more/campaigns.ts).

type User = McpCaller["user"];
type Row = Record<string, any>;

export const SOURCES = "funnel_conversion_by_source_campaign";
export const INFLUENCE = "campaign_influence";
export const mayUseMarketingResults = (user: User) => [SOURCES, INFLUENCE].some((key) => reportStatus(user, key) === "open");

export type MarketingAsk = { by: "source" | "campaign" | "template"; from?: string; to?: string; owner?: string; team?: string; limit: number };

/** The same day three months earlier, or that month's last day. */
export function threeMonthsBefore(day: string) {
  const [year, month, date] = day.split("-").map(Number);
  const last = new Date(Date.UTC(year, month - 3, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 4, Math.min(date, last))).toISOString().slice(0, 10);
}

const FIGURES = ["leads", "leadsWithOpportunity", "convertedLeads", "opportunities", "wonOpportunities", "lostOpportunities", "wonValue"] as const;
/** The report's rows of one source, or of one campaign, added up: a lead and an opportunity are in one row only. */
export function addUp(rows: readonly Row[], by: "source" | "campaign") {
  const groups = new Map<string, Row>();
  for (const row of rows) {
    const group = groups.get(row[by]) ?? { name: row[by], ...Object.fromEntries(FIGURES.map((key) => [key, 0])) };
    for (const key of FIGURES) group[key] += Number(row[key] ?? 0);
    groups.set(row[by], group);
  }
  return [...groups.values()].sort((a, b) => mostWon(a.wonOpportunities, b.wonOpportunities, a, b));
}
const mostWon = (a: number, b: number, first: Row, second: Row) => b - a || Number(second.wonValue ?? 0) - Number(first.wonValue ?? 0) || String(first.name).localeCompare(String(second.name));

const FEW = 10;
const few = (won: number) => (won < FEW ? [`Only ${won} ${won === 1 ? "opportunity was" : "opportunities were"} won here, so a difference of one or two says little.`] : []);
const CREDIT_NOTE = "It shows who was reached before the opportunity closed. It is not proof that the message brought the admission.";
const CLOSED = "This account can't open the CRM's report behind this, so it can't see these results.";

const nameColumn = (label: string): AnswerColumn => ({ label });
const figure = (label: string): AnswerColumn => ({ label, isFigure: true });

const isOpen = (user: User, key: string) => reportStatus(user, key) === "open";
const reportName = (key: string) => inbuiltReportOption(key)?.label ?? key;

/** Is the campaign a lead carries kept in a field this account can't see? The CRM's report reads these keys. */
async function campaignFieldHidden(reader: User) {
  const fields = await query<{ key: string }>(`select key from "FieldDefinition" where "tenantId" = $1 and key = any($2::text[])`, [reader.tenantId, ["campaign", "utm_campaign", "lead_campaign"]]);
  return fields.some(({ key }) => isFieldHidden(reader as never, "leads", key));
}

type TemplateRow = { name: string | null; opportunities: number | null; won: number; lost: number; open: number; wonValue: number; allWon: number; reachedWon: number };

/**
 * One row for each email template, with the totals on every row; without a template one row without a name.
 * The emails are looked up by the opportunities' records, which the outbox has an index for (tenant, record type,
 * record): reading every email of a workspace takes seconds on a large one. Record types are stored in three spellings.
 */
export async function templateSql(sql: ReportSql, campaignDays: number) {
  const scoped = await sql.records("opportunity", `id, "leadId", "opportunityTypeId", "stageId", amount, "createdAt", "closedAt"`, sql.env.filters);
  const [amount, tenant, days] = [await sql.amount("deal"), sql.bind(sql.env.tenantId), sql.bind(campaignDays, "int")];
  // Every change of a template is a row of its own with the same name: together they are one template.
  const reachedBy = (spellings: string, record: string) => `
        select deals.id, deals.amount, deals.won, deals.lost, deals.open, template.name as template
        from deals join "CommunicationOutbox" message on message."tenantId" = ${tenant} and message."entityType" = any('{${spellings}}'::text[]) and message."entityId" = ${record}
        join "CommunicationTemplate" template on template."tenantId" = message."tenantId" and template.id = message."templateId"
        where message.channel = 'EMAIL' and message."sentAt" >= (select at from since)
          and message."sentAt" >= deals."createdAt" - make_interval(days => ${days}) and message."sentAt" < coalesce(deals."closedAt", 'infinity'::timestamptz)`;
  return `with deals as materialized (
        select deal.id, deal."leadId", deal."createdAt", deal."closedAt", ${amount} as amount,
               coalesce(stage."isWon", false) as won, coalesce(stage."isClosed" and not stage."isWon", false) as lost, not coalesce(stage."isClosed" or stage."isWon", false) as open
        from (${scoped}) deal left join "StageDefinition" stage on stage.id = deal."stageId"
      ), since as materialized (select min("createdAt") - make_interval(days => ${days}) as at from deals
      ), reached as materialized (${reachedBy("LEAD,Lead,lead", `deals."leadId"`)}
        union${reachedBy("OPPORTUNITY,Opportunity,opportunity", "deals.id")}
      ), totals as (
        select (select count(*)::int from deals where won) as "allWon", (select count(distinct id)::int from reached where won) as "reachedWon"
      ), groups as (
        select template as name, count(*)::int as opportunities, count(*) filter (where won)::int as won, count(*) filter (where lost)::int as lost, count(*) filter (where open)::int as open,
               coalesce(sum(amount) filter (where won), 0)::float8 as "wonValue"
        from reached group by template
      ) select groups.*, totals.* from totals left join groups on true`;
}

/** Opportunities by the email templates that reached them, counted as the campaign influence report counts campaigns. */
async function byTemplate(reader: User, wanted: ReportFilters, now = new Date()) {
  assertReportAccess(reader as any, INFLUENCE);
  await assertFeatureEnabled(reader.tenantId, "advancedReporting");
  for (const moduleKey of ["MARKETING", "OPPORTUNITIES"]) await assertTenantModule(reader as any, moduleKey);
  const filters = usableReportFilters(reader as any, INFLUENCE, wanted);
  const [env, { campaignDays }] = await Promise.all([loadMoreEnv(reader as any, INFLUENCE, filters, now), getCallReportSettings(reader.tenantId!)]);
  const sql = new ReportSql(env);
  const found = await sql.run<TemplateRow>(await templateSql(sql, campaignDays));
  return {
    rows: found.filter((row) => row.opportunities !== null).sort((a, b) => mostWon(a.won, b.won, a, b)),
    total: { won: found[0].allWon, reachedWon: found[0].reachedWon }, days: campaignDays, ignored: filters.ignored ?? [],
  };
}

/** Admissions by source, campaign or email template, most first. */
export async function marketingResults(caller: McpCaller, reader: User, ask: MarketingAsk) {
  const timeZone = await getTenantTimeZone(reader.tenantId);
  const to = ask.to ?? workspaceDay(new Date(), timeZone);
  const from = ask.from ?? threeMonthsBefore(to);
  if (from > to) throw new ToolError("from must not be after to.");
  // Whether an opportunity was won is its stage.
  if (isFieldHidden(reader as never, "opportunities", "stageId")) throw new ToolError("This account can't see the stage of opportunities, so it can't see what was won.");
  const filters: ReportFilters = { from, to, ownerIds: ask.owner ? [ask.owner === "me" ? reader.id : ask.owner] : null, teamId: ask.team ?? null };
  const hasAmount = !isFieldHidden(reader as never, "opportunities", "amount");
  const room = tableRoom();
  const table = (first: string, rows: Row[], columns: Array<[label: string, key: string]>) => {
    const shown = columns.filter(([, key]) => key !== "wonValue" || hasAmount);
    return answerTable(caller, [nameColumn(first), ...(rows.some((row) => row.channel) ? [nameColumn("Channel")] : []), ...shown.map(([label]) => figure(label))],
      rows.map((row) => [row.name, ...(rows.some((item) => item.channel) ? [row.channel ?? null] : []), ...shown.map(([, key]) => row[key] ?? 0)]), room, ask.limit);
  };
  const result = (parts: Row, notes: string[], ignored: readonly string[]) => ({
    data: {
      by: ask.by, from, to, admission: "An opportunity that was won, on the day it was closed. Applications that reached enrolled are in the report admissions_funnel.", ...parts,
      notes: [...notes, ...(ignored.length ? [`The filters ${ignored.join(" and ")} weren't used: this account can't see who owns the records.`] : [])],
    },
    count: 0,
  });
  const REACHED: Array<[string, string]> = [["Admissions", "won"], ["Value won", "wonValue"], ["Opportunities reached", "opportunities"], ["Lost", "lost"], ["Still open", "open"]];
  const NOTED: Array<[string, string]> = [["Admissions", "wonOpportunities"], ["Value won", "wonValue"], ["Leads created", "leads"], ["Leads with an opportunity", "leadsWithOpportunity"], ["Lost", "lostOpportunities"]];

  try {
    if (ask.by === "source") {
      if (!isOpen(reader, SOURCES)) throw new ToolError(CLOSED);
      if (isFieldHidden(reader as never, "leads", "source")) throw new ToolError("This account can't see where leads come from.");
      const report = await getFunnelBySourceCampaignReportForTenant(reader as any, filters);
      return result(
        { report: reportName(SOURCES), credit: "Each admission counts once, for the source of its lead.", results: table("Source", addUp(report.rows, "source"), NOTED) },
        [`"Unknown" is every lead without a source. The leads are the ones created in these dates; an admission in these dates can belong to an older lead.`, ...few(report.totals.wonOpportunities)], report.period.ignoredFilters);
    }
    if (ask.by === "campaign") {
      const [sent, noted] = [isOpen(reader, INFLUENCE), isOpen(reader, SOURCES)];
      if (!sent && !noted) throw new ToolError(CLOSED);
      const [influence, funnel] = await Promise.all([
        sent ? getMoreReportForTenant(reader as any, INFLUENCE, filters) : null,
        noted && !(await campaignFieldHidden(reader)) ? getFunnelBySourceCampaignReportForTenant(reader as any, filters) : null,
      ]);
      const campaigns = ((influence?.campaigns ?? []) as Row[]).toSorted((a, b) => mostWon(a.won, b.won, a, b));
      const marked = funnel?.campaignAvailable ? addUp(funnel.rows, "campaign") : null;
      return result({
        ...(influence ? {
          campaignsSent: {
            report: reportName(INFLUENCE), credit: `The campaign's message went to the lead or the opportunity before it was closed, and at most ${influence.influenceDays} days before it was created. Several campaigns can count the same opportunity. ${CREDIT_NOTE}`,
            admissionsReachedByAny: Number(influence.totals?.won ?? 0), results: table("Campaign", campaigns, REACHED),
          },
        } : {}),
        ...(marked ? { campaignsOnLeads: { report: reportName(SOURCES), credit: `Each admission counts once, for the campaign its lead carries: from the campaign field, or from the first visit or form that named one. "Unknown" is every lead without one.`, results: table("Campaign", marked, NOTED) } } : {}),
      }, [
        ...(influence ? few(Number(influence.totals?.won ?? 0)) : ["The campaigns the CRM sent aren't included: this account can't open that report, or it is switched off."]),
        ...(marked ? ["The two lists count in different ways. Don't add them together."] : []),
      ], influence?.period?.ignoredFilters ?? funnel?.period.ignoredFilters ?? []);
    }
    if (!isOpen(reader, INFLUENCE)) throw new ToolError(CLOSED);
    // The CRM lists its templates to the same people only.
    if (!mayReadTemplates(reader)) throw new ToolError("The CRM shows its email templates only to workspace admins and to people who make campaigns.");
    const { rows, total, days, ignored } = await byTemplate(reader, filters);
    return result(
      {
        credit: `An email made from the template was sent to the lead or the opportunity before it was closed, and at most ${days} days before it was created: the same rule as the report "${reportName(INFLUENCE)}". Several templates can count the same opportunity. ${CREDIT_NOTE}`,
        admissionsInAll: total.won, admissionsReachedByAnyTemplate: total.reachedWon, results: table("Template", rows, REACHED),
      },
      ["The CRM has no report by template; this was counted for you. It covers emails sent from the CRM with a template, not WhatsApp or SMS, and not emails written by hand.", ...few(total.reachedWon)], ignored);
  } catch (error) {
    throw reportRefusal(error);
  }
}
