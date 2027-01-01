import { addMoney } from "@/lib/money-sum";
import { query } from "@/lib/db/query";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { NO_REPORT_FILTERS, andWhere, reportFilterWhere, reportRows, scopedRecordsSql, type ReportFilters } from "@/lib/server/report-scope";

// Leads and deals as the sales reports count them. Three separate questions, so a deal closed this
// month still counts this month when its lead came last year:
//   opportunities   created in the period
//   won, lost       closed in the period ("closedAt"), whenever they or their lead were created
//   conversion      of the leads created in the period, the share that has a won deal by now: one
//                   lead counts once, so it can't pass 100%
// Pipeline value is open deals only (created in the period); won value is its own figure.
// Every record the viewer can open, read in SQL with no row cap.

type ReportUser = { id: string; tenantId: string | null; teamId?: string | null; role?: any; permissionTemplates?: any[] | null };

export type ReportLead = { id: string; name: string | null; source: string | null; ownerId: string | null; createdAt: Date | string };

export type ReportDeal = {
  id: string;
  leadId: string | null;
  ownerId: string | null;
  source: string | null; // its lead's source
  amount: number | null;
  isWon: boolean;
  isClosed: boolean;
  createdInPeriod: boolean;
  closedInPeriod: boolean;
};

const isHidden = (user: ReportUser, module: "leads" | "opportunities", field: string, typeId?: string | null) =>
  fieldPermissionMap(user as any, module, typeId)[field] === "hidden";

export async function loadReportLeads(user: ReportUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<ReportLead[]> {
  return readLeads(user, filters, null);
}

// These leads only, less any the viewer can't open.
export async function loadReportLeadsByIds(user: ReportUser, ids: string[]): Promise<ReportLead[]> {
  return ids.length ? readLeads(user, NO_REPORT_FILTERS, ids) : [];
}

async function readLeads(user: ReportUser, filters: ReportFilters, ids: string[] | null): Promise<ReportLead[]> {
  if (!user.tenantId) return [];
  const leads = await scopedRecordsSql(user, "lead", filters, `id, name, source, "ownerId", "createdAt"`);
  const rows = ids
    ? await reportRows<ReportLead>(`select * from (${leads.sql}) lead where id = any($${leads.values.length + 1}::text[])`, [...leads.values, ids])
    : await reportRows<ReportLead>(leads.sql, leads.values);
  const hideSource = isHidden(user, "leads", "source");
  const hideName = isHidden(user, "leads", "name");
  if (!hideSource && !hideName) return rows;
  return rows.map((row) => ({ ...row, source: hideSource ? null : row.source, name: hideName ? null : row.name }));
}

// Deals created or closed in the period, plus every deal of the leads created in it.
export async function loadReportDeals(user: ReportUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<ReportDeal[]> {
  if (!user.tenantId) return [];
  const scoped = await scopedRecordsSql(user, "opportunity", NO_REPORT_FILTERS, `id, "leadId", "ownerId", "opportunityTypeId", "stageId", amount, "createdAt", "closedAt"`);
  const values = [...scoped.values];
  const cohort = await scopedRecordsSql(user, "lead", filters, "id", { startIndex: values.length });
  values.push(...cohort.values);
  const created = andWhere(values, await reportFilterWhere(user, "opportunity", filters, { dateExpression: '"createdAt"' }));
  const closed = andWhere(values, await reportFilterWhere(user, "opportunity", filters, { dateExpression: '"closedAt"' }));
  values.push(user.tenantId);
  const rows = await reportRows<ReportDeal & { opportunityTypeId: string | null }>(
    `with scoped_deals as (${scoped.sql}),
     flagged as (
       select *, (true${created}) as "createdInPeriod", ("closedAt" is not null${closed}) as "closedInPeriod",
              exists (select 1 from (${cohort.sql}) cohort where cohort.id = "leadId") as "cohortLead"
       from scoped_deals
     )
     select d.id, d."leadId", d."ownerId", d."opportunityTypeId", d.amount, lead.source,
            coalesce(stage."isWon", false) as "isWon", coalesce(stage."isClosed", false) as "isClosed",
            coalesce(d."createdInPeriod", false) as "createdInPeriod", coalesce(d."closedInPeriod", false) as "closedInPeriod"
     from flagged d
     left join "StageDefinition" stage on stage.id = d."stageId"
     left join "Lead" lead on lead.id = d."leadId" and lead."tenantId" = $${values.length}
     where d."createdInPeriod" or d."closedInPeriod" or d."cohortLead"`,
    values,
  );
  const hideSource = isHidden(user, "leads", "source");
  const hideAmount = new Map<string | null, boolean>();
  return rows.map((row) => {
    if (!hideAmount.has(row.opportunityTypeId)) hideAmount.set(row.opportunityTypeId, isHidden(user, "opportunities", "amount", row.opportunityTypeId));
    return { ...row, source: hideSource ? null : row.source, amount: hideAmount.get(row.opportunityTypeId) || row.amount === null ? null : Number(row.amount) };
  });
}

export type DealResults = {
  leads: number;
  leadsWithOpportunity: number;
  convertedLeads: number;
  opportunities: number;
  wonOpportunities: number;
  lostOpportunities: number;
  pipelineValue: number;
  wonValue: number;
};

export const emptyDealResults = (): DealResults => ({
  leads: 0, leadsWithOpportunity: 0, convertedLeads: 0, opportunities: 0, wonOpportunities: 0, lostOpportunities: 0, pipelineValue: 0, wonValue: 0,
});

export const conversionRates = (row: DealResults) => ({
  opportunityConversionRate: row.leads > 0 ? row.leadsWithOpportunity / row.leads : null,
  wonConversionRate: row.leads > 0 ? row.convertedLeads / row.leads : null,
});

export function addDealResults<T extends DealResults>(total: T, row: DealResults): T {
  for (const key of Object.keys(emptyDealResults()) as Array<keyof DealResults>) (total as DealResults)[key] += row[key];
  return total;
}

// Groups leads and deals by any key. `leadKey` places a lead created in the period; `dealKey`
// places a deal (null leaves it out). A lead's own conversion follows the lead's group.
export function groupDealResults(
  leads: ReportLead[],
  deals: ReportDeal[],
  leadKey: (lead: ReportLead) => string,
  dealKey: (deal: ReportDeal) => string | null,
): Map<string, DealResults> {
  const groups = new Map<string, DealResults>();
  const group = (key: string) => {
    let row = groups.get(key);
    if (!row) groups.set(key, (row = emptyDealResults()));
    return row;
  };
  const withDeal = new Set<string>();
  const converted = new Set<string>();
  for (const deal of deals) {
    if (deal.leadId) {
      withDeal.add(deal.leadId);
      if (deal.isWon) converted.add(deal.leadId);
    }
    if (!deal.createdInPeriod && !deal.closedInPeriod) continue;
    const key = dealKey(deal);
    if (key === null) continue;
    const row = group(key);
    const amount = deal.amount ?? 0;
    if (deal.createdInPeriod) {
      row.opportunities += 1;
      if (!deal.isClosed && !deal.isWon) row.pipelineValue = addMoney(row.pipelineValue, amount);
    }
    if (deal.closedInPeriod && deal.isWon) {
      row.wonOpportunities += 1;
      row.wonValue = addMoney(row.wonValue, amount);
    } else if (deal.closedInPeriod) row.lostOpportunities += 1;
  }
  for (const lead of leads) {
    const row = group(leadKey(lead));
    row.leads += 1;
    if (withDeal.has(lead.id)) row.leadsWithOpportunity += 1;
    if (converted.has(lead.id)) row.convertedLeads += 1;
  }
  return groups;
}

// Every deal of the leads created in the period, whatever the deal's own dates or owner: how far
// a group of leads got must not depend on when its deals moved.
export type LeadDeal = { id: string; leadId: string; stageId: string | null; opportunityTypeId: string | null; createdAt: Date | string; updatedAt: Date | string };

export async function loadDealsOfLeads(user: ReportUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<LeadDeal[]> {
  if (!user.tenantId) return [];
  const deals = await scopedRecordsSql(user, "opportunity", NO_REPORT_FILTERS, `id, "leadId", "stageId", "opportunityTypeId", "createdAt", "updatedAt"`);
  const leads = await scopedRecordsSql(user, "lead", filters, "id", { startIndex: deals.values.length });
  return reportRows<LeadDeal>(`select * from (${deals.sql}) deal where "leadId" in (select id from (${leads.sql}) lead)`, [...deals.values, ...leads.values]);
}
