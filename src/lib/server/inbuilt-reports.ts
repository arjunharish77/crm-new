import { addMoney } from "@/lib/money-sum";
import { notFirstCaptureSql } from "@/lib/capture/rules";
import { redactForLog } from "@/lib/log-redaction";
import { isModelScoringEnabled } from "@/lib/server/platform-modules";
import { phoneKey } from "@/lib/phone";
import { oneSpelling, sameSource } from "@/lib/source-match";
import { cents, sourceCosts } from "@/lib/server/capture/costs";
import { COUNTS_AS_RUN_SQL } from "@/lib/server/ai-contact-hold";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { listOpportunityTypesForTenant } from "@/lib/server/crm";
import { query as pgQuery, queryOne as pgQueryOne, queryAsSystem as pgQueryAsSystem, executeAsSystem as pgExecuteAsSystem } from "@/lib/db/query";
import { randomUUID } from "crypto";
import { DEFAULT_SERVER_TIME_ZONE } from "@/lib/timezone";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { canOpenEveryCase } from "@/lib/server/case-access";
import { recordAccessLevel } from "@/lib/server/record-scope";
import {
  NO_REPORT_FILTERS,
  listAllLeadsForReport,
  listAllOpportunitiesForReport,
  andWhere,
  dateRangeWhere,
  reportRows,
  scopedRecordsSql,
  usableReportFilters,
  type ReportFilters,
} from "@/lib/server/report-scope";
import { REPORT_ROW_LIMIT, ReportTooLargeError } from "@/lib/server/report-too-large";
import { assertReportAccess, canSeePayoutFigures, canSeeSpendFigures } from "@/lib/server/reports/access";
import { visiblePeople } from "@/lib/server/reports/people";
import { loadReportActivities, type ReportActivity } from "@/lib/server/reports/activities";
import {
  addDealResults,
  conversionRates,
  emptyDealResults,
  groupDealResults,
  loadDealsOfLeads,
  loadReportDeals,
  loadReportLeads,
  loadReportLeadsByIds,
  type DealResults,
  type ReportDeal,
  type ReportLead,
} from "@/lib/server/reports/deals";
import { DEFAULT_FIRST_RESPONSE_MINUTES, DEFAULT_GOOD_CONVERSATION_SECONDS } from "@/lib/call-report-settings";
import { callResult, callSeconds, isFinishedCall, isTalkTimeOnly } from "@/lib/server/reports/calls/definitions";
import { loadCallRows, loadPersonCalls, type PersonCalls } from "@/lib/server/reports/calls/shared";
import {
  firstResponseLimitMinutes,
  isLateResponse,
  loadFirstResponses,
  loadWorkingHoursByUser,
  measureFirstResponses,
  NO_FIRST_RESPONSES,
  type FirstResponseData,
  type FirstResponseInfo,
} from "@/lib/server/reports/first-response";
import {
  addDays,
  bucketOf,
  bucketsBetween,
  comparisonRanges,
  reportPeriod,
  startOfWorkspaceDay,
  workspaceDay,
  type PeriodComparisonPreset,
  type ReportPeriod,
} from "@/lib/server/reports/period";
import { loadPeriodMetrics, type PeriodMetrics } from "@/lib/server/reports/period-metrics";
import { loadStageFunnel, type FunnelByStageRow } from "@/lib/server/reports/stage-funnel";
import { hideContactsInText, hideContactsInValue, isFieldHidden } from "@/lib/server/record-privacy";
import { personName } from "@/lib/person-name";

export type { FunnelByStageRow, PeriodComparisonPreset };

type TenantUser = {
  id: string;
  tenantId: string | null;
  name?: string | null;
  email?: string | null;
  teamId?: string | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[] | null;
  recordScopeActorId?: string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  hasReports?: boolean | null;
};

// Every report says which dates it covers (reports/period.ts).
type WithPeriod<T> = T & { period: ReportPeriod };

// Round-2 plan wave 3 (B1): every matching record, not a capped page, with the report filter bar's
// date/owner/team applied in the query (report-scope.ts). Same row shape as the record lists.
// Adds to the list under a key without copying it: copying took minutes on a very large workspace.
function addTo<T>(lists: Map<string, T[]>, key: string, value: T) {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

const opportunitiesFor = async (user: TenantUser, filters: ReportFilters) => ({ data: await listAllOpportunitiesForReport(user, filters) });

export type FunnelByStageReport = {
  reportKey: "funnel_conversion_by_stage";
  generatedAt: string;
  opportunityTypeId: string | null; // null: every type, stages with the same name together
  opportunityTypes: Array<{ id: string; name: string }>;
  totalOpportunities: number;
  totalValue: number;
  openValue: number;
  wonValue: number;
  lostValue: number;
  rows: FunnelByStageRow[];
};

export type FunnelBySourceCampaignRow = DealResults & {
  source: string;
  campaign: string;
  opportunityConversionRate: number | null;
  wonConversionRate: number | null;
};

export type FunnelBySourceCampaignReport = {
  reportKey: "funnel_conversion_by_source_campaign";
  generatedAt: string;
  campaignFieldFound: boolean;
  campaignAvailable: boolean; // false: no record here has a campaign, so the column says nothing
  totals: DealResults;
  rows: FunnelBySourceCampaignRow[];
};

export type RepPerformanceRow = {
  repId: string;
  repName: string;
  leadsOwned: number; // created in the period
  convertedLeads: number; // of those, the ones with a won deal by now
  opportunitiesOwned: number; // created in the period
  wonOpportunities: number; // closed in the period
  lostOpportunities: number;
  wonValue: number;
  activitiesCreated: number; // logged by them; voice bot calls are nobody's
  callsCreated: number;
  connectedCalls: number | null; // null when the workspace has no call log (Telephony is off)
  dispositions: number;
  conversionRate: number | null; // convertedLeads / leadsOwned
  respondedLeads: number;
  pendingLeads: number;
  lateFirstResponses: number;
  avgFirstResponseMinutes: number | null;
};

export type RepPerformanceReport = {
  reportKey: "rep_performance";
  generatedAt: string;
  firstResponse: FirstResponseInfo;
  thresholdMinutes: number; // a first response is late after this long
  botCalls: number;
  rows: RepPerformanceRow[];
};

export type SlaResponseBreachRow = {
  ownerId: string;
  ownerName: string;
  totalLeads: number;
  respondedLeads: number;
  pendingLeads: number;
  avgFirstResponseMinutes: number | null;
  responseBreaches: number;
  activitySlaBreaches: number;
  breachRate: number | null;
};

export type SlaResponseBreachReport = {
  reportKey: "sla_response_breaches";
  generatedAt: string;
  thresholdHours: number;
  thresholdMinutes: number;
  firstResponse: FirstResponseInfo;
  totals: {
    totalLeads: number;
    respondedLeads: number;
    pendingLeads: number;
    responseBreaches: number;
    activitySlaBreaches: number;
  };
  rows: SlaResponseBreachRow[];
};

export type TaskSlaPerformanceRow = {
  ownerId: string;
  ownerName: string;
  teamId: string | null;
  teamName: string | null;
  totalTasks: number;
  openTasks: number;
  firstActionBreaches: number;
  completionBreaches: number;
  completionMet: number;
  breachRate: number | null;
};

export type TaskSlaPerformanceModuleRow = {
  module: "LEAD" | "OPPORTUNITY" | "ACTIVITY" | "STANDALONE";
  totalTasks: number;
  completionBreaches: number;
  completionMet: number;
};

export type TaskSlaPerformanceReport = {
  reportKey: "task_sla_performance";
  generatedAt: string;
  totals: {
    totalTasks: number;
    firstActionBreaches: number;
    completionBreaches: number;
    completionMet: number;
  };
  rows: TaskSlaPerformanceRow[];
  byModule: TaskSlaPerformanceModuleRow[];
};

export type AutomationPerformanceRow = {
  automationId: string;
  automationName: string;
  isActive: boolean;
  totalRuns: number;
  completed: number;
  failed: number;
  waiting: number;
  skipped: number;
  successRate: number | null;
  avgDurationMinutes: number | null;
};

export type AutomationPerformanceReport = {
  reportKey: "automation_performance";
  generatedAt: string;
  totals: {
    totalRuns: number;
    completed: number;
    failed: number;
    waiting: number;
  };
  rows: AutomationPerformanceRow[];
};

export type DistributionFairnessRow = {
  userId: string;
  userName: string;
  totalAssigned: number;
  leadAssigned: number;
  opportunityAssigned: number;
  deviationFromMean: number;
};

export type DistributionFairnessReport = {
  reportKey: "distribution_fairness";
  generatedAt: string;
  totals: {
    totalAssignments: number;
    totalUsers: number;
    meanPerUser: number;
  };
  rows: DistributionFairnessRow[];
};

export type SplitTestVariantRow = {
  automationId: string;
  automationName: string;
  nodeId: string;
  variant: string;
  executions: number;
  percentOfTotal: number;
  completed: number;
  completionRate: number | null;
};

export type SplitTestPerformanceReport = {
  reportKey: "split_test_performance";
  generatedAt: string;
  totals: {
    totalSplitNodes: number;
    totalExecutions: number;
  };
  rows: SplitTestVariantRow[];
};

export type FormDropOffRow = {
  formId: string;
  formName: string;
  tabId: string;
  tabIndex: number;
  tabLabel: string;
  sessions: number;
  dropOffFromPrevious: number | null;
  dropOffRate: number | null;
};

export type FormCompletionRow = {
  formId: string;
  formName: string;
  sessions: number;
  submissionsWithProgress: number;
  submissionsWithoutProgress: number;
  completionRate: number | null; // submissionsWithProgress / sessions
};

export type FormDropOffReport = {
  reportKey: "form_drop_off";
  generatedAt: string;
  totals: {
    totalForms: number;
    totalSessions: number;
    totalSubmissions: number;
    submissionsWithProgress: number;
    submissionsWithoutProgress: number;
  };
  forms: FormCompletionRow[];
  rows: FormDropOffRow[];
};

export type LeadSourceRoiRow = DealResults & {
  source: string;
  // Only while spend is recorded per source (spendAvailable); left out, not shown as empty columns.
  spend?: number | null;
  roi?: number | null;
  opportunityConversionRate: number | null;
  wonConversionRate: number | null;
};

export type LeadSourceRoiReport = {
  reportKey: "lead_source_roi";
  generatedAt: string;
  spendAvailable: boolean;
  /** A person or team is chosen: costs belong to the whole workspace, so they are left out. */
  spendLeftOut?: boolean;
  rows: LeadSourceRoiRow[];
};

export type ReassignmentImpactRow = {
  bucket: string;
  assignmentEventCountMin: number;
  assignmentEventCountMax: number | null;
  leads: number;
  leadsWithOpportunity: number;
  convertedLeads: number;
  opportunities: number;
  wonOpportunities: number;
  lostOpportunities: number;
  responseBreaches: number;
  avgFirstResponseMinutes: number | null;
  opportunityConversionRate: number | null;
  wonConversionRate: number | null;
  responseBreachRate: number | null;
};

export type ReassignmentImpactReport = {
  reportKey: "reassignment_impact";
  generatedAt: string;
  thresholdHours: number;
  thresholdMinutes: number;
  firstResponse: FirstResponseInfo;
  totals: {
    leads: number;
    opportunities: number;
    wonOpportunities: number;
    responseBreaches: number;
  };
  rows: ReassignmentImpactRow[];
};

export type ActivityCallVolumeTrendRow = {
  periodStart: string; // YYYY-MM-DD in the workspace's time zone, both days included
  periodEnd: string;
  activities: number;
  calls: number;
  dispositions: number;
  botCalls: number;
  completed: number;
  overdue: number;
  byType: Record<string, number>;
};

export type ActivityCallVolumeTrendReport = {
  reportKey: "activity_call_volume_trends";
  generatedAt: string;
  grain: "day" | "week" | "month";
  totals: { activities: number; calls: number; dispositions: number; botCalls: number; completed: number; overdue: number };
  rows: ActivityCallVolumeTrendRow[];
};

export type CommissionPayoutPartnerRow = {
  partnerId: string;
  partnerName: string;
  ledgerEntries: number;
  earnedCommission: number;
  correctionCredits: number;
  correctionDebits: number;
  netCommission: number;
  draftPayout: number;
  approvedPayout: number;
  invoicedPayout: number;
  paidPayout: number;
  invoiceTotal: number;
};

export type CommissionPayoutSummaryReport = {
  reportKey: "commission_payout_summary";
  generatedAt: string;
  partnerScoped: boolean;
  totals: {
    ledgerEntries: number;
    earnedCommission: number;
    correctionCredits: number;
    correctionDebits: number;
    netCommission: number;
    draftPayout: number;
    approvedPayout: number;
    invoicedPayout: number;
    paidPayout: number;
    invoiceTotal: number;
  };
  payoutStatusCounts: Record<string, number>;
  recentCycles: Array<{
    id: string;
    cycleLabel: string;
    startDate: string;
    endDate: string;
    status: string;
  }>;
  rows: CommissionPayoutPartnerRow[];
};

export type CohortStageProgress = {
  stageId: string;
  stageName: string;
  opportunityTypeId: string | null;
  opportunityTypeName: string | null;
  order: number;
  leadsReached: number;
  reachRate: number | null;
  avgDaysFromEntry: number | null;
};

// Gap checklist Module 17, item 11 (cohort explorer): cohorts were only ever bucketed by
// created-date grain. `CohortDimension` widens that to source/campaign/score-band/owner, reusing
// the exact same stage-progression precomputation -- only the bucketing key changes.
export type CohortDimension = "CREATED_DATE" | "SOURCE" | "CAMPAIGN" | "SCORE_BAND" | "OWNER" | "SALES_GROUP" | "TEAM";

// Score bands mean nothing while model scoring is switched off (M-3).
export function availableCohortDimensions(): CohortDimension[] {
  const all: CohortDimension[] = ["CREATED_DATE", "SOURCE", "CAMPAIGN", "SCORE_BAND", "OWNER", "SALES_GROUP", "TEAM"];
  return all.filter((dimension) => dimension !== "SCORE_BAND" || isModelScoringEnabled());
}

export type CohortReportRow = {
  cohortKey: string;
  cohortLabel: string;
  // Only populated for dimension === "CREATED_DATE" -- other dimensions have no natural
  // date range, so these stay null rather than showing a misleading date-shaped string.
  cohortStart: string | null;
  cohortEnd: string | null;
  leads: number;
  opportunities: number;
  stages: CohortStageProgress[];
};

export type CohortReport = {
  reportKey: "cohort_funnel_progression";
  generatedAt: string;
  dimension: CohortDimension;
  availableDimensions: CohortDimension[];
  grain: "week" | "month";
  rows: CohortReportRow[];
};

export type DataQualityIssue = {
  type: string;
  label: string;
  count: number;
  sampleLeadIds: string[];
  sampleRecords: Array<{ id: string; name: string | null; recordType: "LEAD" | "OPPORTUNITY" }>;
};

export type DataQualityReport = {
  reportKey: "data_quality";
  generatedAt: string;
  staleDays: number;
  staleDefinition: string;
  totals: {
    totalLeads: number;
    duplicateEmailGroups: number;
    duplicatePhoneGroups: number;
    duplicateLeads: number;
    staleLeads: number;
    missingRequiredFieldLeads: number;
    missingOwner: number;
    missingEmail: number;
    missingPhone: number;
    invalidUtmTouches: number;
    slaBreaches: number;
    opportunitiesMissingStageRequiredFields: number;
  };
  issues: DataQualityIssue[];
};

// How far deals get, stage by stage (reports/stage-funnel.ts). Won and lost deals count by the day
// they closed, open ones by the day they were created.
export async function getFunnelByStageReportForTenant(
  user: TenantUser,
  filters: ReportFilters = NO_REPORT_FILTERS,
  opportunityTypeId: string | null = null,
): Promise<WithPeriod<FunnelByStageReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "funnel_conversion_by_stage");
  filters = usableReportFilters(user, "funnel_conversion_by_stage", filters);
  const funnel = await loadStageFunnel(user, filters, opportunityTypeId);
  return { reportKey: "funnel_conversion_by_stage", generatedAt: new Date().toISOString(), period: reportPeriod(filters), opportunityTypeId, ...funnel };
}

export async function getFunnelBySourceCampaignReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<FunnelBySourceCampaignReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "funnel_conversion_by_source_campaign");
  filters = usableReportFilters(user, "funnel_conversion_by_source_campaign", filters);
  const [leads, deals, campaignLookup] = await Promise.all([loadReportLeads(user, filters), loadReportDeals(user, filters), getLeadCampaignLookup(user)]);
  return {
    ...calculateFunnelBySourceCampaignReport(leads, deals, campaignLookup.valuesByLeadId, campaignLookup.fieldFound, new Date()),
    period: reportPeriod(filters),
  };
}

// --- Funnel Explorer (gap checklist Module 17, item 12) ---
// Adds stage aging, drop-off (with a best-effort reason), re-entry detection, and segment
// comparison on top of the flat stage-conversion table `calculateFunnelByStageReport` computes.
// "Lead-to-opportunity-to-application-to-enrollment" as 4 distinct stages is NOT built -- there
// is no Application/Enrollment schema anywhere in this codebase (Module 12's Product Catalog is
// unbuilt), so this stays scoped to the Opportunity pipeline's own stages, same as every other
// funnel report in this file.
export type FunnelExplorerSegmentDimension = "SOURCE" | "OWNER" | "OPPORTUNITY_TYPE" | "PARTNER";

export type FunnelExplorerReport = {
  reportKey: "funnel_explorer";
  generatedAt: string;
  segmentDimension: FunnelExplorerSegmentDimension;
  stageAging: Array<{ stageId: string | null; stageName: string; order: number; openCount: number; avgDaysInStage: number | null; maxDaysInStage: number | null }>;
  dropOff: Array<{ stageId: string | null; stageName: string; order: number; lostCount: number; topReasons: Array<{ reason: string; count: number }> }>;
  reEntryCount: number;
  segments: Array<{ segment: string; totalOpportunities: number; wonCount: number; wonRate: number | null }>;
};

export function calculateFunnelExplorerReport(
  opportunities: any[],
  stageHistory: any[],
  reasonLostByOpportunityId: Map<string, string>,
  segmentByOpportunityId: Map<string, string>,
  segmentDimension: FunnelExplorerSegmentDimension,
  generatedAt: Date
): FunnelExplorerReport {
  const historyByOpportunity = new Map<string, any[]>();
  for (const history of stageHistory) {
    const list = historyByOpportunity.get(history.opportunityId) ?? [];
    list.push(history);
    historyByOpportunity.set(history.opportunityId, list);
  }
  for (const list of historyByOpportunity.values()) {
    list.sort((a, b) => new Date(a.changedAt).getTime() - new Date(b.changedAt).getTime());
  }

  const agingByStage = new Map<string, { stageId: string | null; stageName: string; order: number; openCount: number; days: number[] }>();
  const dropOffByStage = new Map<string, { stageId: string | null; stageName: string; order: number; lostCount: number; reasons: Map<string, number> }>();
  const segmentBuckets = new Map<string, { total: number; won: number }>();
  let reEntryCount = 0;

  for (const opportunity of opportunities) {
    const stageId = opportunity.stage?.id ?? opportunity.stageId ?? null;
    const stageName = opportunity.stage?.name ?? "Unassigned";
    const order = opportunity.stage?.order ?? Number.MAX_SAFE_INTEGER;
    const isWon = Boolean(opportunity.stage?.isWon);
    const isClosed = Boolean(opportunity.stage?.isClosed);
    const key = stageId ?? stageName;
    const history = historyByOpportunity.get(opportunity.id) ?? [];

    if (!isClosed) {
      const lastEntry = [...history].reverse().find((entry) => entry.toStageId === stageId);
      const enteredAt = lastEntry ? new Date(lastEntry.changedAt) : new Date(opportunity.createdAt);
      const days = (generatedAt.getTime() - enteredAt.getTime()) / (24 * 60 * 60 * 1000);
      const bucket = agingByStage.get(key) ?? { stageId, stageName, order, openCount: 0, days: [] as number[] };
      bucket.openCount += 1;
      if (Number.isFinite(days) && days >= 0) bucket.days.push(days);
      agingByStage.set(key, bucket);
    }

    if (isClosed && !isWon) {
      const bucket = dropOffByStage.get(key) ?? { stageId, stageName, order, lostCount: 0, reasons: new Map<string, number>() };
      bucket.lostCount += 1;
      // The reason chosen from the stage's list, else the one given with a call's outcome.
      const reason = history.findLast((entry) => entry.toStageId === stageId)?.reason?.trim() || reasonLostByOpportunityId.get(opportunity.id);
      if (reason) bucket.reasons.set(reason, (bucket.reasons.get(reason) ?? 0) + 1);
      dropOffByStage.set(key, bucket);
    }

    // Re-entry: a stage reappearing in an opportunity's ordered history means it moved
    // backward (or was reset) and re-entered a stage it had already passed through.
    const seenStages = new Set<string>();
    for (const entry of history) {
      if (!entry.toStageId) continue;
      if (seenStages.has(entry.toStageId)) {
        reEntryCount += 1;
        break;
      }
      seenStages.add(entry.toStageId);
    }

    const segment = segmentByOpportunityId.get(opportunity.id) ?? "Unknown";
    const segmentBucket = segmentBuckets.get(segment) ?? { total: 0, won: 0 };
    segmentBucket.total += 1;
    if (isWon) segmentBucket.won += 1;
    segmentBuckets.set(segment, segmentBucket);
  }

  return {
    reportKey: "funnel_explorer",
    generatedAt: generatedAt.toISOString(),
    segmentDimension,
    stageAging: [...agingByStage.values()]
      .sort((a, b) => a.order - b.order)
      .map(({ days, ...rest }) => ({
        ...rest,
        avgDaysInStage: days.length ? Math.round((days.reduce((sum, value) => sum + value, 0) / days.length) * 10) / 10 : null,
        maxDaysInStage: days.length ? Math.round(days.reduce((most, value) => Math.max(most, value), 0) * 10) / 10 : null,
      })),
    dropOff: [...dropOffByStage.values()]
      .sort((a, b) => a.order - b.order)
      .map(({ reasons, ...rest }) => ({
        ...rest,
        topReasons: [...reasons.entries()]
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 5),
      })),
    reEntryCount,
    segments: [...segmentBuckets.entries()]
      .map(([segment, bucket]) => ({
        segment,
        totalOpportunities: bucket.total,
        wonCount: bucket.won,
        wonRate: bucket.total > 0 ? Math.round((bucket.won / bucket.total) * 10000) / 10000 : null,
      }))
      .sort((a, b) => b.totalOpportunities - a.totalOpportunities),
  };
}

// Reads facts about many records, 5,000 of them at a time.
async function readByIds<T>(ids: string[], read: (ids: string[]) => Promise<T[]>): Promise<T[]> {
  const rows: T[] = [];
  for (let index = 0; index < ids.length; index += 5000) for (const row of await read(ids.slice(index, index + 5000))) rows.push(row);
  return rows;
}

/** Each lead's source, "Website" and "website " under one name. */
function sourceByLead(leads: Array<{ id: string; source?: string | null }>): Map<string, string> {
  const name = oneSpelling(leads.map((lead) => lead.source));
  return new Map(leads.map((lead) => [lead.id, name(lead.source) ?? "Unknown"]));
}

// The source of each opportunity's lead; a lead the viewer can't open is left out.
async function leadSourcesOf(user: TenantUser, opportunities: any[]): Promise<Map<string, string>> {
  const leadIds = [...new Set(opportunities.map((opportunity) => opportunity.leadId).filter(Boolean))] as string[];
  return sourceByLead(await readByIds(leadIds, (ids) => loadReportLeadsByIds(user, ids)));
}

// The partner who last earned commission on each opportunity.
async function partnerNamesByOpportunity(user: TenantUser, opportunityIds: string[]): Promise<Map<string, string>> {
  if (!user.tenantId) return new Map();
  const rows = await readByIds(opportunityIds, (ids) => pgQuery<{ opportunityId: string; partnerName: string }>(
    `select cl."opportunityId", coalesce(pp."legalBusinessName", u.name, u.email, cl."partnerId") as "partnerName"
     from (
       select distinct on ("opportunityId") "opportunityId", "partnerId"
       from "CommissionLedger"
       where "tenantId" = $1 and "opportunityId" = any($2::text[])
       order by "opportunityId", "createdAt" desc
     ) cl
     left join "User" u on u.id = cl."partnerId"
     left join "PartnerProfile" pp on pp."userId" = cl."partnerId"`,
    [user.tenantId, ids],
  ));
  return new Map(rows.map((row) => [row.opportunityId, row.partnerName]));
}

export async function getFunnelExplorerForTenant(
  user: TenantUser,
  segmentDimension: FunnelExplorerSegmentDimension = "SOURCE",
  filters: ReportFilters = NO_REPORT_FILTERS,
): Promise<WithPeriod<FunnelExplorerReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "funnel_explorer");
  filters = usableReportFilters(user, "funnel_explorer", filters);
  const [opportunities, opportunityTypes, users] = await Promise.all([
    opportunitiesFor(user, filters),
    listOpportunityTypesForTenant(user),
    listTenantUsers(user),
  ]);
  const opportunityIds = opportunities.data.map((opportunity: any) => opportunity.id);
  const stageHistory = await listOpportunityStageHistoryForTenant(user, opportunityIds);

  const reasonLostByOpportunityId = new Map<string, string>();
  if (user.tenantId && opportunityIds.length) {
    const rows = await readByIds(opportunityIds, (ids) => pgQuery<{ opportunityId: string; reasonLost: string }>(
      `select distinct on ("opportunityId") "opportunityId", "reasonLost"
       from "CallDisposition"
       where "tenantId" = $1 and "opportunityId" = any($2::text[]) and "reasonLost" is not null
       order by "opportunityId", "createdAt" desc`,
      [user.tenantId, ids],
    ));
    for (const row of rows) reasonLostByOpportunityId.set(row.opportunityId, row.reasonLost);
  }

  // Whenever the lead was created: a deal's source doesn't depend on the dates.
  const leadSourceById = segmentDimension === "SOURCE" ? await leadSourcesOf(user, opportunities.data) : new Map<string, string>();
  const userNameById = new Map(users.map((u: any) => [u.id, personName(u, u.id)]));
  const typeNameById = new Map(opportunityTypes.map((type: any) => [type.id, type.name]));

  // Gap checklist Module 17, item 8 ("segmentation and comparison tools" -- "partners").
  // There is no direct partnerId on Opportunity -- partner association is a derived fact from
  // `CommissionLedger` (populated when commission is earned on a won deal), which is why this
  // dimension only ever resolves a partner for opportunities that have already generated a
  // commission entry; everything else falls into "No Partner". `CommissionLedger.partnerId`
  // references `User.id` directly (confirmed via its FK constraint) -- a materially different
  // convention from `Payout.partnerId`, which references `PartnerProfile.id` instead. Getting
  // this wrong would have silently resolved every partner name to "Unknown".
  const partnerNameByOpportunityId = segmentDimension === "PARTNER" ? await partnerNamesByOpportunity(user, opportunityIds) : new Map<string, string>();

  const segmentByOpportunityId = new Map<string, string>();
  for (const opportunity of opportunities.data) {
    let segment = "Unknown";
    if (segmentDimension === "SOURCE") segment = (opportunity.leadId && leadSourceById.get(opportunity.leadId)) || "Unknown";
    else if (segmentDimension === "OWNER") segment = (opportunity.ownerId && userNameById.get(opportunity.ownerId)) || "Unassigned";
    else if (segmentDimension === "OPPORTUNITY_TYPE") segment = (opportunity.opportunityTypeId && typeNameById.get(opportunity.opportunityTypeId)) || "Unknown";
    else if (segmentDimension === "PARTNER") segment = partnerNameByOpportunityId.get(opportunity.id) || "No Partner";
    segmentByOpportunityId.set(opportunity.id, segment);
  }

  return {
    ...calculateFunnelExplorerReport(opportunities.data, stageHistory, reasonLostByOpportunityId, segmentByOpportunityId, segmentDimension, new Date()),
    period: reportPeriod(filters),
  };
}

// --- Segment Comparison (gap checklist Module 17, item 8's own core remaining gap: "a user
// picking any two arbitrary segments and diffing them side by side" -- the cohort/funnel
// explorers above already bucket by these same dimensions, but always as one full breakdown,
// never as a direct two-segment diff). Deliberately allows comparing across mismatched
// dimensions/levels (e.g. a LEAD SOURCE segment vs. an OPPORTUNITY PARTNER segment), per
// explicit user direction -- the common metric set below (recordCount/wonCount/wonRate/
// avgDealValue) is what stays meaningful regardless of which level or dimension a segment
// came from, unlike the segment's own internal fields which differ by level. ---
export type ComparisonLevel = "LEAD" | "OPPORTUNITY";
export const LEAD_COMPARISON_DIMENSIONS = ["SOURCE", "CAMPAIGN", "SCORE_BAND", "OWNER"] as const;
export const OPPORTUNITY_COMPARISON_DIMENSIONS = ["SOURCE", "OWNER", "OPPORTUNITY_TYPE", "PARTNER", "STAGE"] as const;

// Score bands mean nothing while model scoring is switched off (M-3).
export function availableLeadComparisonDimensions(): string[] {
  return LEAD_COMPARISON_DIMENSIONS.filter((dimension) => dimension !== "SCORE_BAND" || isModelScoringEnabled());
}

export type ComparisonSegmentInput = {
  level: ComparisonLevel;
  dimension: string;
  value: string;
};

export type ComparisonSegmentResult = ComparisonSegmentInput & {
  recordCount: number;
  wonCount: number;
  wonRate: number | null;
  avgDealValue: number | null;
};

export type SegmentComparisonReport = {
  reportKey: "segment_comparison";
  generatedAt: string;
  availableDimensions: { LEAD: string[]; OPPORTUNITY: string[] };
  segments: [ComparisonSegmentResult, ComparisonSegmentResult];
};

async function resolveLeadDimensionMap(user: TenantUser, dimension: string, leads: any[], users: any[]): Promise<Map<string, string>> {
  if (dimension === "SOURCE") return sourceByLead(leads);
  if (dimension === "CAMPAIGN") {
    const campaignLookup = await getLeadCampaignLookup(user);
    return new Map(leads.map((lead: any) => [lead.id, campaignLookup.valuesByLeadId.get(lead.id) || "Unknown"]));
  }
  if (dimension === "SCORE_BAND") {
    const scoreRows = user.tenantId
      ? await pgQuery<{ recordId: string; scoreBand: string }>(
          `select distinct on ("recordId") "recordId", "scoreBand"
           from "RecordScore"
           where "tenantId" = $1 and "recordType" = 'LEAD'
           order by "recordId", "calculatedAt" desc`,
          [user.tenantId],
        )
      : [];
    const scoreBandByLeadId = new Map(scoreRows.map((row) => [row.recordId, row.scoreBand]));
    return new Map(leads.map((lead: any) => [lead.id, scoreBandByLeadId.get(lead.id) || "Unscored"]));
  }
  if (dimension === "OWNER") {
    const nameById = new Map(users.map((u: any) => [u.id, personName(u, u.id)]));
    return new Map(leads.map((lead: any) => [lead.id, lead.ownerId ? nameById.get(lead.ownerId) ?? lead.ownerId : "Unassigned"]));
  }
  throw new Error(`Unsupported lead comparison dimension: ${dimension}`);
}

async function resolveOpportunityDimensionMap(
  user: TenantUser,
  dimension: string,
  opportunities: any[],
  opportunityTypes: any[],
  users: any[],
): Promise<Map<string, string>> {
  if (dimension === "STAGE") return new Map(opportunities.map((o: any) => [o.id, o.stage?.name || "Unassigned"]));
  if (dimension === "OWNER") {
    const nameById = new Map(users.map((u: any) => [u.id, personName(u, u.id)]));
    return new Map(opportunities.map((o: any) => [o.id, o.ownerId ? nameById.get(o.ownerId) ?? "Unassigned" : "Unassigned"]));
  }
  if (dimension === "OPPORTUNITY_TYPE") {
    const typeNameById = new Map(opportunityTypes.map((t: any) => [t.id, t.name]));
    return new Map(opportunities.map((o: any) => [o.id, o.opportunityTypeId ? typeNameById.get(o.opportunityTypeId) ?? "Unknown" : "Unknown"]));
  }
  if (dimension === "SOURCE") {
    const leadSourceById = await leadSourcesOf(user, opportunities);
    return new Map(opportunities.map((o: any) => [o.id, o.leadId ? leadSourceById.get(o.leadId) ?? "Unknown" : "Unknown"]));
  }
  if (dimension === "PARTNER") {
    // Same CommissionLedger resolution as the funnel explorer's own PARTNER dimension -- see
    // that function's comment for the schema facts behind this join.
    const partnerNameByOpportunityId = await partnerNamesByOpportunity(user, opportunities.map((o: any) => o.id));
    return new Map(opportunities.map((o: any) => [o.id, partnerNameByOpportunityId.get(o.id) || "No Partner"]));
  }
  throw new Error(`Unsupported opportunity comparison dimension: ${dimension}`);
}

const inSegment = ({ dimension, value }: ComparisonSegmentInput, actual: string) => (dimension === "SOURCE" ? sameSource(actual, value) : actual === value);

async function resolveComparisonSegment(
  user: TenantUser,
  segment: ComparisonSegmentInput,
  leads: ReportLead[],
  leadDeals: ReportDeal[],
  opportunities: any[],
  opportunityTypes: any[],
  users: any[],
): Promise<ComparisonSegmentResult> {
  if (segment.level === "LEAD") {
    if (!availableLeadComparisonDimensions().includes(segment.dimension)) {
      throw new Error(`Unsupported lead comparison dimension: ${segment.dimension}`);
    }
    const dimensionValueByLeadId = await resolveLeadDimensionMap(user, segment.dimension, leads, users);
    const matchingLeads = leads.filter((lead: any) => inSegment(segment, dimensionValueByLeadId.get(lead.id) ?? "Unknown"));
    // A lead "won" if it has a won deal by now, whenever that deal was created or closed.
    const matchingIds = new Set(matchingLeads.map((lead) => lead.id));
    const wonDeals = leadDeals.filter((deal) => deal.isWon && deal.leadId && matchingIds.has(deal.leadId));
    const wonCount = new Set(wonDeals.map((deal) => deal.leadId)).size;
    const recordCount = matchingLeads.length;
    return {
      ...segment,
      recordCount,
      wonCount,
      wonRate: recordCount ? Math.round((wonCount / recordCount) * 10000) / 10000 : null,
      avgDealValue: wonDeals.length ? Math.round((wonDeals.reduce((sum, deal) => sum + (deal.amount ?? 0), 0) / wonDeals.length) * 100) / 100 : null,
    };
  }

  if (!(OPPORTUNITY_COMPARISON_DIMENSIONS as readonly string[]).includes(segment.dimension)) {
    throw new Error(`Unsupported opportunity comparison dimension: ${segment.dimension}`);
  }
  const dimensionValueByOpportunityId = await resolveOpportunityDimensionMap(user, segment.dimension, opportunities, opportunityTypes, users);
  const matching = opportunities.filter((o: any) => inSegment(segment, dimensionValueByOpportunityId.get(o.id) ?? "Unknown"));
  const won = matching.filter((o: any) => o.stage?.isWon);
  return {
    ...segment,
    recordCount: matching.length,
    wonCount: won.length,
    wonRate: matching.length ? Math.round((won.length / matching.length) * 10000) / 10000 : null,
    avgDealValue: won.length ? Math.round((won.reduce((sum: number, o: any) => sum + Number(o.amount ?? 0), 0) / won.length) * 100) / 100 : null,
  };
}

export async function getSegmentComparisonReportForTenant(
  user: TenantUser,
  segmentA: ComparisonSegmentInput,
  segmentB: ComparisonSegmentInput,
  filters: ReportFilters = NO_REPORT_FILTERS,
): Promise<WithPeriod<SegmentComparisonReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "segment_comparison");
  filters = usableReportFilters(user, "segment_comparison", filters);
  const [leads, leadDeals, opportunities, opportunityTypes, users] = await Promise.all([
    loadReportLeads(user, filters),
    loadReportDeals(user, filters),
    opportunitiesFor(user, filters),
    listOpportunityTypesForTenant(user),
    listTenantUsers(user),
  ]);

  const [resultA, resultB] = await Promise.all([
    resolveComparisonSegment(user, segmentA, leads, leadDeals, opportunities.data, opportunityTypes, users),
    resolveComparisonSegment(user, segmentB, leads, leadDeals, opportunities.data, opportunityTypes, users),
  ]);

  return {
    reportKey: "segment_comparison",
    generatedAt: new Date().toISOString(),
    period: reportPeriod(filters),
    availableDimensions: { LEAD: availableLeadComparisonDimensions(), OPPORTUNITY: [...OPPORTUNITY_COMPARISON_DIMENSIONS] },
    segments: [resultA, resultB],
  };
}

// --- Anomaly Detection (gap checklist Module 17, item 9). Per explicit user direction: all 7
// named domains at once, sharing one rolling-average ± standard-deviation baseline/threshold
// method rather than a bespoke heuristic per domain. Each domain is reduced to one daily count
// (or daily average, for scoring drift) over a trailing window; the baseline is the mean/stddev
// of every day in the window EXCEPT the most recent one, and the most recent day is flagged
// anomalous when it falls `ANOMALY_STD_DEV_THRESHOLD` standard deviations outside that baseline
// in either direction. ---
export type AnomalyDomain =
  | "LEAD_VOLUME"
  | "CONVERSIONS"
  | "SLA_BREACHES"
  | "PAYOUT_AMOUNT"
  | "CAMPAIGN_PERFORMANCE"
  | "SCORING_DRIFT"
  | "SERVICE_BACKLOG";

export type AnomalySeriesPoint = { date: string; value: number };

export type AnomalyDomainResult = {
  domain: AnomalyDomain;
  series: AnomalySeriesPoint[];
  baselineMean: number;
  baselineStdDev: number;
  latestValue: number;
  latestDate: string | null;
  isAnomaly: boolean;
  direction: "SPIKE" | "DROP" | null;
  deviationInStdDevs: number;
};

export type AnomalyDetectionReport = {
  reportKey: "anomaly_detection";
  generatedAt: string;
  windowDays: number;
  domains: AnomalyDomainResult[];
};

const ANOMALY_WINDOW_DAYS = 15; // 14 baseline days + the 1 evaluated ("today") day
const ANOMALY_STD_DEV_THRESHOLD = 2;

// Pure -- unit-testable without a DB. `series` must already be dense (one point per calendar
// day, gaps 0-filled) and end with the day being evaluated.
export function detectAnomalyFromDailySeries(domain: AnomalyDomain, series: AnomalySeriesPoint[]): AnomalyDomainResult {
  const latest = series[series.length - 1];
  if (series.length < 3) {
    // Not enough history to establish a meaningful baseline -- report the series, not a verdict.
    return {
      domain, series, baselineMean: 0, baselineStdDev: 0,
      latestValue: latest?.value ?? 0, latestDate: latest?.date ?? null,
      isAnomaly: false, direction: null, deviationInStdDevs: 0,
    };
  }
  const baselinePoints = series.slice(0, -1);
  const mean = baselinePoints.reduce((sum, point) => sum + point.value, 0) / baselinePoints.length;
  const variance = baselinePoints.reduce((sum, point) => sum + (point.value - mean) ** 2, 0) / baselinePoints.length;
  const stdDev = Math.sqrt(variance);
  // A zero-variance baseline (every prior day identical) can't express "how many standard
  // deviations away" -- but that doesn't mean nothing changed: any departure from a perfectly
  // flat baseline is still a real anomaly (e.g. 14 days flat at 10, then a sudden 100), just one
  // this metric can't quantify in stddev terms. deviationInStdDevs stays 0 in that case (there's
  // no meaningful number to report), while isAnomaly/direction still reflect the real change.
  const deviation = stdDev > 0 ? (latest.value - mean) / stdDev : 0;
  const isAnomaly = stdDev > 0 ? Math.abs(deviation) >= ANOMALY_STD_DEV_THRESHOLD : latest.value !== mean;
  return {
    domain,
    series,
    baselineMean: Math.round(mean * 100) / 100,
    baselineStdDev: Math.round(stdDev * 100) / 100,
    latestValue: latest.value,
    latestDate: latest.date,
    isAnomaly,
    direction: isAnomaly ? (latest.value > mean ? "SPIKE" : "DROP") : null,
    deviationInStdDevs: Math.round(deviation * 100) / 100,
  };
}

// Dense-fills a sparse day->value row list into exactly `windowDays` consecutive calendar days
// ending "today" (UTC calendar days). Deliberately UTC, not server-local time: a real bug
// caught while writing this function's own test -- this dev/test environment's local timezone
// is Asia/Calcutta (UTC+5:30), and using local-time `setHours`/`setDate` while reading the
// result back via `toISOString()` (always UTC) shifted every bucketed day by up to 24 hours,
// exactly the kind of "correct on a UTC server, silently wrong on a non-UTC machine" bug this
// whole method needs to not depend on. Postgres's own `date_trunc('day', ...)` below runs in
// the DB session's timezone (UTC in this setup), so UTC on both sides keeps them consistent --
// not tenant-timezone-aware, same documented limitation every other date-bucketed report in
// this file already carries.
// Round-2 plan B19: callers now pass the workspace's time zone and bucket in SQL with the same
// zone, so a day is the workspace's calendar day; UTC stays the default for direct callers.
export function fillDailySeries(rows: Array<{ day: string; value: number | string }>, windowDays: number, now: Date, timeZone = "UTC"): AnomalySeriesPoint[] {
  const byDay = new Map(rows.map((row) => [String(row.day).slice(0, 10), Number(row.value)]));
  return dayKeysEndingToday(windowDays, now, timeZone).map((key) => ({ date: key, value: byDay.get(key) ?? 0 }));
}

// `count` consecutive calendar days ending today in `timeZone`, as YYYY-MM-DD (oldest first).
function dayKeysEndingToday(count: number, now: Date, timeZone: string) {
  const today = workspaceDay(now, timeZone);
  return Array.from({ length: count }, (_, index) => addDays(today, index - count + 1));
}

// Daily totals for a time series, bucketed by the workspace's calendar day (B19). `build` writes
// the query, using `bind` for values and `scoped` to embed a record CTE that follows the
// viewer's record access and the owner/team filters (report-scope.ts).
async function dailySeries(
  user: TenantUser,
  filters: ReportFilters,
  build: (helpers: {
    bind: (value: unknown) => string;
    scoped: (kind: "lead" | "opportunity" | "activity" | "task" | "case", columns: string) => Promise<string>;
    day: (column: string) => string;
  }) => Promise<string>,
) {
  const values: unknown[] = [];
  const bind = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };
  const scopeFilters = { ...filters, from: null, to: null };
  const scoped = async (kind: "lead" | "opportunity" | "activity" | "task" | "case", columns: string) => {
    const part = await scopedRecordsSql(user, kind, scopeFilters, columns, { startIndex: values.length });
    values.push(...part.values);
    return part.sql;
  };
  const tz = bind(await getTenantTimeZone(user.tenantId));
  const day = (column: string) => `to_char((${column} at time zone ${tz})::date, 'YYYY-MM-DD')`;
  const sql = await build({ bind, scoped, day });
  return pgQuery<{ day: string; value: string }>(sql, values);
}

export async function getAnomalyDetectionReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<AnomalyDetectionReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "anomaly_detection");
  filters = usableReportFilters(user, "anomaly_detection", filters);
  const now = new Date();

  // Round-2 plan wave 3 (decision 1): record series follow the viewer's record access and the
  // owner/team filter; workspace-level series (payouts, marketing) appear only for all-access
  // viewers with no owner/team filter. Days are the workspace's calendar days (B19).
  const timeZone = await getTenantTimeZone(user.tenantId);
  const days = dayKeysEndingToday(ANOMALY_WINDOW_DAYS, now, timeZone);
  const firstDay = days[0];
  const period = reportPeriod(filters, { owner: true, team: true }, { from: firstDay, to: days[days.length - 1] }, `This report always looks at the last ${ANOMALY_WINDOW_DAYS} days.`);
  if (!user.tenantId) return { reportKey: "anomaly_detection", generatedAt: now.toISOString(), windowDays: ANOMALY_WINDOW_DAYS, period, domains: [] };
  const workspaceWide = recordAccessLevel(user) === "ALL" && !filters.ownerIds && !filters.teamId;
  const since = (column: string, bind: (value: unknown) => string, tz: string) => `${column} >= (${bind(firstDay)}::date::timestamp at time zone ${tz})`;
  const tzOf = (bind: (value: unknown) => string) => bind(timeZone);
  const showPayouts = workspaceWide && canSeePayoutFigures(user);
  const showScoring = isModelScoringEnabled();
  const noRows = Promise.resolve([] as Array<{ day: string; value: string }>);

  const [leadRows, wonRows, slaRows, payoutRows, campaignRows, scoreRows, caseCreatedRows, caseResolvedRows] = await Promise.all([
    dailySeries(user, filters, async ({ bind, scoped, day }) =>
      `select ${day('"createdAt"')} as day, count(*)::int as value from (${await scoped("lead", '"createdAt"')}) l where ${since('"createdAt"', bind, tzOf(bind))} group by 1`),
    dailySeries(user, filters, async ({ bind, scoped, day }) =>
      // Deals won, by the day they closed (not every move into a won stage: a reopened deal was counted twice).
      `select ${day('"closedAt"')} as day, count(*)::int as value from (${await scoped("opportunity", '"closedAt", "stageId"')}) o
       join "StageDefinition" s on s.id = o."stageId" and s."isWon" where ${since('"closedAt"', bind, tzOf(bind))} group by 1`),
    dailySeries(user, filters, async ({ bind, scoped, day }) =>
      `select ${day('"dueAt"')} as day, count(*)::int as value from (${await scoped("activity", '"dueAt", "slaStatus"')}) a
       where "slaStatus" = 'BREACHED' and ${since('"dueAt"', bind, tzOf(bind))} group by 1`),
    showPayouts
      ? dailySeries(user, filters, async ({ bind, day }) =>
          `select ${day('"createdAt"')} as day, coalesce(sum("commissionAmount"), 0)::float as value
           from "CommissionLedger" where "tenantId" = ${bind(user.tenantId)} and "entryType" = 'EARNED' and ${since('"createdAt"', bind, tzOf(bind))} group by 1`)
      : noRows,
    workspaceWide
      ? dailySeries(user, filters, async ({ bind, day }) =>
          `select ${day('"occurredAt"')} as day, count(*)::int as value
           from "MarketingAttributionTouch" where "tenantId" = ${bind(user.tenantId)} and "touchType" = 'CONVERSION' and ${since('"occurredAt"', bind, tzOf(bind))} group by 1`)
      : noRows,
    showScoring
      ? dailySeries(user, filters, async ({ bind, scoped, day }) =>
          `select ${day('"calculatedAt"')} as day, coalesce(avg("conversionProbability"), 0)::float as value
           from "RecordScore" where "tenantId" = ${bind(user.tenantId)} and ${since('"calculatedAt"', bind, tzOf(bind))}
           ${workspaceWide ? "" : `and ("recordId" in (select id from (${await scoped("lead", "id")}) l) or "recordId" in (select id from (${await scoped("opportunity", "id")}) o))`}
           group by 1`)
      : noRows,
    dailySeries(user, filters, async ({ bind, scoped, day }) =>
      `select ${day('"createdAt"')} as day, count(*)::int as value from (${await scoped("case", '"createdAt"')}) c where ${since('"createdAt"', bind, tzOf(bind))} group by 1`),
    dailySeries(user, filters, async ({ bind, scoped, day }) =>
      `select ${day('"resolvedAt"')} as day, count(*)::int as value from (${await scoped("case", '"resolvedAt"')}) c
       where "resolvedAt" is not null and ${since('"resolvedAt"', bind, tzOf(bind))} group by 1`),
  ]);

  // Service backlog growth = cases created minus cases resolved, per day -- a real proxy for
  // "is the backlog growing or shrinking," not a snapshot open-case count (reconstructing a
  // true point-in-time open count would need full status-transition history, which doesn't
  // exist as its own table here). Telephony call volume is deliberately NOT folded into this
  // domain: TelephonyCallLog logs completed calls, not a pending queue, so it has no real
  // "backlog" concept of its own to combine with case backlog -- the checklist's combined
  // "telephony/case backlog" naming is honored by scope (this is the one domain covering both
  // service-desk surfaces named there), not by literally blending two incompatible signals.
  const createdByDay = new Map(caseCreatedRows.map((row) => [row.day.slice(0, 10), Number(row.value)]));
  const resolvedByDay = new Map(caseResolvedRows.map((row) => [row.day.slice(0, 10), Number(row.value)]));
  const backlogRows = [...new Set([...createdByDay.keys(), ...resolvedByDay.keys()])].map((day) => ({
    day,
    value: (createdByDay.get(day) ?? 0) - (resolvedByDay.get(day) ?? 0),
  }));

  const series = (rows: Array<{ day: string; value: number | string }>) => fillDailySeries(rows, ANOMALY_WINDOW_DAYS, now, timeZone);
  const domains: AnomalyDomainResult[] = [
    detectAnomalyFromDailySeries("LEAD_VOLUME", series(leadRows)),
    detectAnomalyFromDailySeries("CONVERSIONS", series(wonRows)),
    detectAnomalyFromDailySeries("SLA_BREACHES", series(slaRows)),
    ...(showPayouts ? [detectAnomalyFromDailySeries("PAYOUT_AMOUNT", series(payoutRows))] : []),
    ...(workspaceWide ? [detectAnomalyFromDailySeries("CAMPAIGN_PERFORMANCE", series(campaignRows))] : []),
    ...(showScoring ? [detectAnomalyFromDailySeries("SCORING_DRIFT", series(scoreRows))] : []),
    detectAnomalyFromDailySeries("SERVICE_BACKLOG", series(backlogRows)),
  ];

  return { reportKey: "anomaly_detection", generatedAt: now.toISOString(), windowDays: ANOMALY_WINDOW_DAYS, period, domains };
}

// --- Forecasting-lite (gap checklist Module 17, item 10). Per explicit user direction: all 4
// buildable domains at once (expected applications/enrollments/projected fee collection stay
// unbuilt -- no Application/Product Catalog schema exists anywhere, Module 12), using a linear
// regression trend projection (not a simple moving average, also per user direction). Reuses
// `fillDailySeries` from the anomaly-detection work above -- same dense-daily-series shape,
// just a longer history window and a trend fit instead of a baseline-deviation check. ---
export type ForecastDomain = "CAMPAIGN_VOLUME" | "TASK_BACKLOG" | "SLA_BREACH_RISK" | "PARTNER_PAYOUT_PROJECTION";

export type ForecastPoint = { date: string; value: number };

export type ForecastDomainResult = {
  domain: ForecastDomain;
  history: ForecastPoint[];
  forecast: ForecastPoint[];
  slope: number;
  intercept: number;
};

export type ForecastReport = {
  reportKey: "forecast";
  generatedAt: string;
  historyDays: number;
  horizonDays: number;
  domains: ForecastDomainResult[];
};

const FORECAST_HISTORY_DAYS = 30;
const FORECAST_HORIZON_DAYS = 7;

// Pure ordinary-least-squares fit over evenly-spaced points (x = 0..n-1), then projects
// `horizonDays` points beyond the series. Projected values are clamped to >= 0 -- none of these
// 4 domains (volume/backlog/risk/payout counts) can be meaningfully negative, and an
// unclamped downward trend would otherwise happily project a negative count.
export function projectLinearTrend(history: ForecastPoint[], horizonDays: number): { forecast: ForecastPoint[]; slope: number; intercept: number } {
  const n = history.length;
  if (n < 2 || horizonDays <= 0) return { forecast: [], slope: 0, intercept: history[0]?.value ?? 0 };

  const meanX = (n - 1) / 2;
  const meanY = history.reduce((sum, point) => sum + point.value, 0) / n;
  let numerator = 0;
  let denominator = 0;
  history.forEach((point, x) => {
    numerator += (x - meanX) * (point.value - meanY);
    denominator += (x - meanX) ** 2;
  });
  const slope = denominator !== 0 ? numerator / denominator : 0;
  const intercept = meanY - slope * meanX;

  const lastDate = new Date(`${history[n - 1].date}T00:00:00.000Z`);
  const forecast: ForecastPoint[] = [];
  for (let step = 1; step <= horizonDays; step++) {
    const x = n - 1 + step;
    const projected = Math.max(0, Math.round((intercept + slope * x) * 100) / 100);
    const date = new Date(lastDate);
    date.setUTCDate(date.getUTCDate() + step);
    forecast.push({ date: date.toISOString().slice(0, 10), value: projected });
  }
  return { forecast, slope: Math.round(slope * 10000) / 10000, intercept: Math.round(intercept * 100) / 100 };
}

function buildForecastDomain(domain: ForecastDomain, history: ForecastPoint[]): ForecastDomainResult {
  const { forecast, slope, intercept } = projectLinearTrend(history, FORECAST_HORIZON_DAYS);
  return { domain, history, forecast, slope, intercept };
}

export async function getForecastReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<ForecastReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "forecast");
  filters = usableReportFilters(user, "forecast", filters);
  const now = new Date();

  // Same rules as anomaly detection: record series follow record access and the owner/team
  // filter; campaign volume and partner payouts only for all-access viewers with no such filter.
  const timeZone = await getTenantTimeZone(user.tenantId);
  const days = dayKeysEndingToday(FORECAST_HISTORY_DAYS, now, timeZone);
  const firstDay = days[0];
  const period = reportPeriod(filters, { owner: true, team: true }, { from: firstDay, to: days[days.length - 1] }, `This report always uses the last ${FORECAST_HISTORY_DAYS} days.`);
  if (!user.tenantId) return { reportKey: "forecast", generatedAt: now.toISOString(), historyDays: FORECAST_HISTORY_DAYS, horizonDays: FORECAST_HORIZON_DAYS, period, domains: [] };
  const workspaceWide = recordAccessLevel(user) === "ALL" && !filters.ownerIds && !filters.teamId;
  const since = (column: string, bind: (value: unknown) => string) => `${column} >= (${bind(firstDay)}::date::timestamp at time zone ${bind(timeZone)})`;
  const showPayouts = workspaceWide && canSeePayoutFigures(user);
  const noRows = Promise.resolve([] as Array<{ day: string; value: string }>);

  const [campaignRows, taskCreatedRows, taskCompletedRows, slaRows, payoutRows] = await Promise.all([
    workspaceWide
      ? dailySeries(user, filters, async ({ bind, day }) =>
          `select ${day('"occurredAt"')} as day, count(*)::int as value
           from "MarketingAttributionTouch" where "tenantId" = ${bind(user.tenantId)} and "touchType" = 'TOUCH' and ${since('"occurredAt"', bind)} group by 1`)
      : noRows,
    dailySeries(user, filters, async ({ bind, scoped, day }) =>
      `select ${day('"createdAt"')} as day, count(*)::int as value from (${await scoped("task", '"createdAt"')}) t where ${since('"createdAt"', bind)} group by 1`),
    dailySeries(user, filters, async ({ bind, scoped, day }) =>
      `select ${day('"completedAt"')} as day, count(*)::int as value from (${await scoped("task", '"completedAt"')}) t
       where "completedAt" is not null and ${since('"completedAt"', bind)} group by 1`),
    dailySeries(user, filters, async ({ bind, scoped, day }) =>
      `select ${day('"dueAt"')} as day, count(*)::int as value from (${await scoped("activity", '"dueAt", "slaStatus"')}) a
       where "slaStatus" = 'BREACHED' and ${since('"dueAt"', bind)} group by 1`),
    showPayouts
      ? dailySeries(user, filters, async ({ bind, day }) =>
          `select ${day('"createdAt"')} as day, coalesce(sum("commissionAmount"), 0)::float as value
           from "CommissionLedger" where "tenantId" = ${bind(user.tenantId)} and "entryType" = 'EARNED' and ${since('"createdAt"', bind)} group by 1`)
      : noRows,
  ]);

  // Task backlog growth = created minus completed, per day -- same "growth, not snapshot" proxy
  // anomaly detection's SERVICE_BACKLOG domain already uses for Case, for the same reason
  // (no full status-transition history table exists to reconstruct a true point-in-time count).
  const createdByDay = new Map(taskCreatedRows.map((row) => [row.day.slice(0, 10), Number(row.value)]));
  const completedByDay = new Map(taskCompletedRows.map((row) => [row.day.slice(0, 10), Number(row.value)]));
  const taskBacklogRows = [...new Set([...createdByDay.keys(), ...completedByDay.keys()])].map((day) => ({
    day,
    value: (createdByDay.get(day) ?? 0) - (completedByDay.get(day) ?? 0),
  }));

  const series = (rows: Array<{ day: string; value: number | string }>) => fillDailySeries(rows, FORECAST_HISTORY_DAYS, now, timeZone);
  const domains: ForecastDomainResult[] = [
    ...(workspaceWide ? [buildForecastDomain("CAMPAIGN_VOLUME", series(campaignRows))] : []),
    buildForecastDomain("TASK_BACKLOG", series(taskBacklogRows)),
    buildForecastDomain("SLA_BREACH_RISK", series(slaRows)),
    ...(showPayouts ? [buildForecastDomain("PARTNER_PAYOUT_PROJECTION", series(payoutRows))] : []),
  ];

  return { reportKey: "forecast", generatedAt: now.toISOString(), historyDays: FORECAST_HISTORY_DAYS, horizonDays: FORECAST_HORIZON_DAYS, period, domains };
}

// --- Executive Scorecard (gap checklist Module 17, item 12). Per explicit user direction: one
// single combined scorecard (not per-persona surfaces), aggregating the 8 buildable areas into
// one glanceable page rather than a from-scratch analytics engine -- the underlying data for
// all 8 already exists as separate, real inbuilt reports (built across this and earlier
// passes); this just pulls a handful of key metrics out of each into one shape. "Admissions
// summary" (the 9th named area) stays excluded -- no Application schema exists to summarize
// admissions from (Module 12). For admins and roles that see all records (Q4); the commission and
// payout sections need Payouts access as well. A section whose module is off is left out.
export type ExecutiveScorecardMetric = { label: string; value: unknown };
export type ExecutiveScorecardSection = { key: string; label: string; period: ReportPeriod; metrics: ExecutiveScorecardMetric[] };
export type ExecutiveScorecardReport = {
  reportKey: "executive_scorecard";
  generatedAt: string;
  sections: ExecutiveScorecardSection[];
};

async function unlessModuleIsOff<T>(load: Promise<T>): Promise<T | null> {
  try {
    return await load;
  } catch (error) {
    if (error instanceof Error && /^(MODULE|FEATURE)_DISABLED/.test(error.message)) return null;
    throw error;
  }
}

export async function getExecutiveScorecardReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<ExecutiveScorecardReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "executive_scorecard");
  filters = usableReportFilters(user, "executive_scorecard", filters);
  const now = new Date().toISOString();
  const period = reportPeriod(filters);
  if (!user.tenantId) return { reportKey: "executive_scorecard", generatedAt: now, period, sections: [] };

  const [campaignRoi, repPerformance, payoutSummary, telephony, caseAnalytics, dataQuality] = await Promise.all([
    unlessModuleIsOff(getCampaignRoiReportForTenant(user, filters)),
    getRepPerformanceReportForTenant(user, filters),
    canSeePayoutFigures(user) ? getCommissionPayoutSummaryReportForTenant(user, filters) : null,
    unlessModuleIsOff(getTelephonyCallPerformanceReportForTenant(user, filters)),
    getCaseAnalyticsReportForTenant(user, filters),
    getDataQualityReportForTenant(user, DEFAULT_STALE_DAYS, filters),
  ]);
  const sections: ExecutiveScorecardSection[] = [];
  const round = (value: number) => Math.round(value * 100) / 100;

  if (campaignRoi) {
    const total = (key: string) => round(campaignRoi.journeys.reduce((sum: number, journey: any) => sum + Number(journey[key] ?? 0), 0));
    sections.push({
      key: "marketing_roi",
      label: "Marketing ROI",
      period: campaignRoi.period,
      metrics: [
        { label: "Journeys tracked", value: campaignRoi.journeys.length },
        ...(campaignRoi.spendAvailable ? [{ label: "Total spend", value: total("actualSpend") }] : []),
        { label: "Total attributed revenue", value: total("attributedRevenue") },
      ],
    });
  }
  sections.push({
    key: "counselor_productivity",
    label: "Counselor / Rep Productivity",
    period: repPerformance.period,
    metrics: [
      { label: "Reps tracked", value: repPerformance.rows.filter((row) => row.repId !== "unassigned").length },
      { label: "Won opportunities (all reps)", value: repPerformance.rows.reduce((sum, row) => sum + row.wonOpportunities, 0) },
      { label: "Activities created (all reps)", value: repPerformance.rows.reduce((sum, row) => sum + row.activitiesCreated, 0) },
    ],
  });
  if (payoutSummary) {
    sections.push(
      {
        key: "partner_performance",
        label: "Partner Performance",
        period: payoutSummary.period,
        metrics: [
          { label: "Net commission", value: payoutSummary.totals.netCommission },
          { label: "Ledger entries", value: payoutSummary.totals.ledgerEntries },
        ],
      },
      {
        key: "payout_exposure",
        label: "Payout Exposure",
        period: payoutSummary.period,
        metrics: [
          { label: "Draft payout", value: payoutSummary.totals.draftPayout },
          { label: "Approved payout", value: payoutSummary.totals.approvedPayout },
          { label: "Invoiced payout", value: payoutSummary.totals.invoicedPayout },
          { label: "Paid payout", value: payoutSummary.totals.paidPayout },
        ],
      },
    );
  }
  if (isModelScoringEnabled()) {
    // Dynamic import, matching this file's own getScopeCostSummary/marketing-cost.ts pattern --
    // avoids a static dependency on self-learning-scoring.ts just for this one call.
    const { listScoringModelVersionsForTenant } = await import("@/lib/server/self-learning-scoring");
    const scoringModels = await listScoringModelVersionsForTenant(user).catch(() => [] as any[]);
    const promoted = scoringModels.flatMap((model: any) => (model.versions ?? []).filter((version: any) => version.status === "PROMOTED"));
    sections.push({
      key: "scoring_quality",
      label: "Scoring Quality",
      period: reportPeriod(filters, {}),
      metrics: [
        { label: "Scoring models", value: scoringModels.length },
        { label: "Promoted model versions", value: promoted.length },
      ],
    });
  }
  sections.push({
    key: "service_case_sla",
    label: "Service / Case SLA",
    period: caseAnalytics.period,
    metrics: [
      { label: "Open cases", value: caseAnalytics.totals.openCases },
      { label: "First response breached", value: caseAnalytics.totals.firstResponseBreached },
      { label: "Resolution breached", value: caseAnalytics.totals.resolutionBreached },
      { label: "Reopen rate", value: caseAnalytics.totals.reopenRate },
    ],
  });
  if (telephony) {
    sections.push({
      key: "telephony_performance",
      label: "Telephony Performance",
      period: telephony.period,
      metrics: [
        { label: "Total calls", value: telephony.totals.totalCalls },
        { label: "Answer rate", value: telephony.totals.answerRate },
        { label: "Avg duration (seconds)", value: telephony.totals.avgDurationSeconds },
      ],
    });
  }
  sections.push({
    key: "data_quality",
    label: "Data Quality",
    period: dataQuality.period,
    metrics: [
      { label: "Duplicate leads", value: dataQuality.totals.duplicateLeads },
      { label: `Stale leads (${dataQuality.staleDays}+ days)`, value: dataQuality.totals.staleLeads },
      { label: "Missing owner", value: dataQuality.totals.missingOwner },
      { label: "SLA breaches", value: dataQuality.totals.slaBreaches },
    ],
  });

  return { reportKey: "executive_scorecard", generatedAt: now, period, sections };
}

// --- Period Comparison (gap checklist Module 17, item 8's "segmentation and comparison
// tools" -- specifically the "time periods" comparison, the one named sub-item with no
// equivalent anywhere else in this file: the cohort/funnel explorers above compare by
// source/campaign/score-band/owner/opportunity-type, never by two arbitrary date ranges). ---
export type PeriodComparisonBucket = PeriodMetrics & {
  start: string;
  end: string;
  winRate: number | null; // won / (won + lost), of the deals closed in the period
};

export type PeriodComparisonReport = {
  reportKey: "period_comparison";
  generatedAt: string;
  preset: PeriodComparisonPreset;
  elapsedDays: number; // days of the current period so far, today included
  current: PeriodComparisonBucket;
  previous: PeriodComparisonBucket; // the previous period up to the same point
  previousFull: PeriodComparisonBucket; // the whole previous period
  // Percent change, current vs. previous (e.g. 25 means +25%). Null when the previous period's
  // value was 0 (no baseline to compute a percentage against, including a 0 -> 0 change) or an
  // underlying rate itself couldn't be computed (see winRate on each bucket).
  percentChange: Record<keyof PeriodMetrics | "winRate", number | null>;
};

// Null when there's no baseline to compute a percentage against (previous === 0) -- rather
// than fabricating an infinite or arbitrary growth rate for a "0 -> N" change.
function percentChange(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / previous) * 10000) / 100;
}

export function calculatePeriodComparisonReport(
  preset: PeriodComparisonPreset,
  ranges: ReturnType<typeof comparisonRanges>,
  metrics: { current: PeriodMetrics; previous: PeriodMetrics; previousFull: PeriodMetrics },
  generatedAt: Date,
): PeriodComparisonReport {
  const bucket = (key: "current" | "previous" | "previousFull"): PeriodComparisonBucket => {
    const closed = metrics[key].opportunitiesWon + metrics[key].opportunitiesLost;
    return {
      start: ranges[key].start.toISOString(),
      end: ranges[key].end.toISOString(),
      ...metrics[key],
      winRate: closed > 0 ? Math.round((metrics[key].opportunitiesWon / closed) * 10000) / 10000 : null,
    };
  };
  const current = bucket("current");
  const previous = bucket("previous");
  const change = (key: keyof PeriodMetrics) => percentChange(current[key], previous[key]);
  return {
    reportKey: "period_comparison",
    generatedAt: generatedAt.toISOString(),
    preset,
    elapsedDays: ranges.elapsedDays,
    current,
    previous,
    previousFull: bucket("previousFull"),
    percentChange: {
      leadsCreated: change("leadsCreated"),
      opportunitiesCreated: change("opportunitiesCreated"),
      opportunitiesWon: change("opportunitiesWon"),
      opportunitiesLost: change("opportunitiesLost"),
      wonValue: change("wonValue"),
      winRate: current.winRate !== null && previous.winRate !== null ? percentChange(current.winRate, previous.winRate) : null,
    },
  };
}

export async function getPeriodComparisonReportForTenant(
  user: TenantUser,
  preset: PeriodComparisonPreset = "THIS_MONTH_VS_LAST",
  filters: ReportFilters = NO_REPORT_FILTERS,
): Promise<WithPeriod<PeriodComparisonReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "period_comparison");
  filters = usableReportFilters(user, "period_comparison", filters);
  const now = new Date();
  const timeZone = await getTenantTimeZone(user.tenantId);
  const ranges = comparisonRanges(preset, now, timeZone);
  const [current, previous, previousFull] = await loadPeriodMetrics(user, [ranges.current, ranges.previous, ranges.previousFull], filters);
  return {
    ...calculatePeriodComparisonReport(preset, ranges, { current, previous, previousFull }, now),
    period: reportPeriod(
      filters,
      { owner: true, team: true },
      { from: workspaceDay(ranges.current.start, timeZone), to: workspaceDay(now, timeZone) },
      "This report compares fixed periods. The dates you chose don't apply.",
    ),
  };
}

// First responses to the leads in the period, and the working hours to measure them in.
async function firstResponseData(user: TenantUser, filters: ReportFilters, users: any[]): Promise<FirstResponseData> {
  const [responses, hoursByUser] = await Promise.all([loadFirstResponses(user, filters), loadWorkingHoursByUser(user.tenantId, users)]);
  return { responses, hoursByUser };
}

// Calls and dispositions as the counsellor reports count them. Without Telephony there is no call
// log, and the call activities people logged are counted instead.
async function personCallsIfTracked(user: TenantUser, filters: ReportFilters) {
  if (!user.tenantId) return null;
  const tracked = await unlessModuleIsOff(assertTenantModule(user, "TELEPHONY").then(() => true));
  return tracked ? loadPersonCalls(user, filters) : null;
}

export async function getRepPerformanceReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<RepPerformanceReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "rep_performance");
  filters = usableReportFilters(user, "rep_performance", filters);
  const [leads, deals, activities, users, limit, calls] = await Promise.all([
    loadReportLeads(user, filters),
    loadReportDeals(user, filters),
    loadReportActivities(user, filters),
    listTenantUsers(user),
    firstResponseLimitMinutes(user.tenantId),
    personCallsIfTracked(user, filters),
  ]);
  const report = calculateRepPerformanceReport(leads, deals, activities, users, new Date(), await firstResponseData(user, filters, users), { limitMinutes: limit, calls });
  // A counsellor sees their own performance, and that of anyone below them. Records shared with them,
  // or activities others logged on their leads, would otherwise bring in partial rows for colleagues.
  const people = recordAccessLevel(user) === "OWN" ? await visiblePeople(user) : null;
  if (people) report.rows = report.rows.filter((row) => people.has(row.repId));
  return { ...report, period: reportPeriod(filters) };
}

// Gap checklist Module 17's "embedded analytics surfaces" sub-item ("partner/counselor/team
// mini dashboards") -- the Rep Performance rows of one team's members, so both screens agree.
export async function getTeamPerformanceForTenant(user: TenantUser, memberUserIds: string[], filters: ReportFilters = NO_REPORT_FILTERS) {
  const report = await getRepPerformanceReportForTenant(user, filters);
  const memberIdSet = new Set(memberUserIds);
  const rows = report.rows.filter((row) => memberIdSet.has(row.repId));
  const totals = {
    leadsOwned: 0, convertedLeads: 0, opportunitiesOwned: 0, wonOpportunities: 0, lostOpportunities: 0, wonValue: 0,
    activitiesCreated: 0, callsCreated: 0, connectedCalls: 0, dispositions: 0, respondedLeads: 0, pendingLeads: 0, lateFirstResponses: 0,
  };
  for (const row of rows) for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += row[key] ?? 0;
  return { rows, totals, period: report.period, firstResponse: report.firstResponse, thresholdMinutes: report.thresholdMinutes };
}

export async function getSlaResponseBreachReportForTenant(
  user: TenantUser,
  thresholdHours?: number, // this run only; otherwise the workspace's own limit
  filters: ReportFilters = NO_REPORT_FILTERS,
): Promise<WithPeriod<SlaResponseBreachReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "sla_response_breaches");
  filters = usableReportFilters(user, "sla_response_breaches", filters);
  const [leads, activities, users] = await Promise.all([
    loadReportLeads(user, filters),
    loadReportActivities(user, filters),
    listTenantUsers(user),
  ]);
  return {
    ...calculateSlaResponseBreachReport(leads, activities, users, (await firstResponseLimitMinutes(user.tenantId, thresholdHours)) / 60, new Date(), await firstResponseData(user, filters, users)),
    period: reportPeriod(filters),
  };
}

export async function getTaskSlaPerformanceReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<TaskSlaPerformanceReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "task_sla_performance");
  if (!user.tenantId) {
    return { reportKey: "task_sla_performance", generatedAt: new Date().toISOString(), period: reportPeriod(filters), totals: { totalTasks: 0, firstActionBreaches: 0, completionBreaches: 0, completionMet: 0 }, rows: [], byModule: [] };
  }

  // Round-2 plan wave 3: every task the viewer can see (own / team / all, as the task list) with
  // the filter bar applied -- it read the newest 1,000 tasks of the whole workspace before.
  const scopedTasks = await scopedRecordsSql(
    user,
    "task",
    filters,
    `"id", "ownerId", "priority", "status", "leadId", "opportunityId", "activityId",
     "dueAt", "slaTarget", "firstActionSlaTarget", "firstActionAt", "slaStatus", "completedAt", "createdAt"`,
  );
  const [tasks, users] = await Promise.all([reportRows<any>(scopedTasks.sql, scopedTasks.values), listTenantUsers(user)]);

  const teamIds = [...new Set(users.map((row: any) => row.teamId).filter(Boolean))];
  const teamNameById = new Map<string, string>();
  if (teamIds.length > 0) {
    // Team.id is a uuid; comparing it with a text[] failed ("uuid = text"), so this report errored for everyone.
    const teams = await pgQuery<any>('select id::text as id, name from "Team" where "tenantId" = $1 and id::text = any($2::text[])', [user.tenantId, teamIds]);
    teams.forEach((team: any) => teamNameById.set(team.id, team.name));
  }

  return { ...calculateTaskSlaPerformanceReport(tasks, users, teamNameById, new Date()), period: reportPeriod(filters) };
}

export async function getAutomationPerformanceReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<AutomationPerformanceReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "automation_performance");
  const period = reportPeriod(filters, { dates: true }, null, "Automation runs belong to the workspace, not to a person.");
  if (!user.tenantId) {
    return { reportKey: "automation_performance", generatedAt: new Date().toISOString(), period, totals: { totalRuns: 0, completed: 0, failed: 0, waiting: 0 }, rows: [] };
  }

  // Flat fetch + JS-side bucketing (this codebase's reporting convention) rather than SQL
  // group by/join -- mirrors getTaskSlaPerformanceReportForTenant above.
  // Every run in the filter bar's date range (by start); the newest 1,000 only, before wave 3.
  const executionValues: unknown[] = [user.tenantId];
  const executionDates = andWhere(executionValues, await dateRangeWhere(user, filters, '"startedAt"'));
  const [automations, executions] = await Promise.all([
    pgQuery<any>('select id, name, "isActive" from "AutomationV2" where "tenantId" = $1 and "deletedAt" is null', [user.tenantId]),
    reportRows<any>(
      `select id, "automationId", status, "startedAt", "completedAt" from "AutomationExecution" where "tenantId" = $1 and ${COUNTS_AS_RUN_SQL}${executionDates}`,
      executionValues,
    ),
  ]);

  return { ...calculateAutomationPerformanceReport(automations, executions, new Date()), period };
}

// Executions already record which split-test branch a run took (executionLog.steps[].result,
// stamped by automationBranchLabelForNode at run time) -- this is a pure new report over
// existing data, no new instrumentation needed.
export async function getSplitTestPerformanceReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<SplitTestPerformanceReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "split_test_performance");
  const period = reportPeriod(filters, { dates: true }, null, "Automation runs belong to the workspace, not to a person.");
  if (!user.tenantId) {
    return { reportKey: "split_test_performance", generatedAt: new Date().toISOString(), period, totals: { totalSplitNodes: 0, totalExecutions: 0 }, rows: [] };
  }

  // Every run in the date range, not the newest 1,000 (only runs with a log can carry a split).
  const executionValues: unknown[] = [user.tenantId];
  const executionDates = andWhere(executionValues, await dateRangeWhere(user, filters, '"startedAt"'));
  const [automations, executions] = await Promise.all([
    pgQuery<any>('select id, name from "AutomationV2" where "tenantId" = $1 and "deletedAt" is null', [user.tenantId]),
    reportRows<any>(
      `select id, "automationId", status, "executionLog" from "AutomationExecution" where "tenantId" = $1 and "executionLog" is not null${executionDates}`,
      executionValues,
    ),
  ]);

  return { ...calculateSplitTestPerformanceReport(automations, executions, new Date()), period };
}

// Tenant-wide (not per-form) by design: the Reports page's generic inbuilt-report runner has
// no per-report parameter UI (every other inbuilt report takes zero or one fixed default
// param), so this returns one row per (form, tab) instead of requiring a form picker --
// still genuinely useful, and rows naturally group by formId/tabIndex when sorted.
export async function getFormDropOffReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<FormDropOffReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "form_drop_off");
  const period = reportPeriod(filters, { dates: true }, null, "Form visits belong to the workspace, not to a person.");
  if (!user.tenantId) return { ...calculateFormDropOffReport([], [], [], new Date()), period };

  // Every progress event and submission in the date range (the newest 5,000 events only, before).
  const eventValues: unknown[] = [user.tenantId];
  const eventDates = andWhere(eventValues, await dateRangeWhere(user, filters, '"createdAt"'));
  const submissionValues: unknown[] = [user.tenantId];
  const submissionDates = andWhere(submissionValues, await dateRangeWhere(user, filters, 's."createdAt"'));
  const [forms, events, submissionCounts] = await Promise.all([
    pgQuery<any>('select id, name, config from "Form" where "tenantId" = $1 and "deletedAt" is null', [user.tenantId]),
    reportRows<any>(`select "formId", "sessionId", "tabId", "tabIndex" from "FormProgressEvent" where "tenantId" = $1${eventDates}`, eventValues),
    // A submission doesn't say which visit it came from, so "with progress" means the form had a
    // visit in the day before it. Submissions sent straight to the API, or from before visits were
    // recorded, have none and can't be placed on a step. Spam isn't counted.
    pgQuery<any>(
      `select s."formId", count(*)::int as count,
              count(*) filter (where exists (
                select 1 from "FormProgressEvent" e
                where e."tenantId" = s."tenantId" and e."formId" = s."formId"
                  and e."createdAt" between s."createdAt" - interval '24 hours' and s."createdAt" + interval '1 minute'))::int as "withProgress"
       from "FormSubmission" s where s."tenantId" = $1 and s.status <> 'SPAM'${submissionDates} group by s."formId"`,
      submissionValues,
    ),
  ]);

  return { ...calculateFormDropOffReport(forms, events, submissionCounts, new Date()), period };
}

export async function getLeadSourceRoiReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<LeadSourceRoiReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "lead_source_roi");
  filters = usableReportFilters(user, "lead_source_roi", filters);
  const now = new Date(), narrowed = !!(filters.ownerIds || filters.teamId);
  const [leads, deals, costs] = await Promise.all([loadReportLeads(user, filters), loadReportDeals(user, filters), narrowed || !user.tenantId ? [] : getTenantTimeZone(user.tenantId).then((timeZone) => sourceCosts(user.tenantId!, filters, timeZone, now))]);
  return { ...calculateLeadSourceRoiReport(leads, deals, now, costs), ...(narrowed ? { spendLeftOut: true } : {}), period: reportPeriod(filters) };
}

export async function getReassignmentImpactReportForTenant(
  user: TenantUser,
  thresholdHours?: number, // this run only; otherwise the workspace's own limit
  filters: ReportFilters = NO_REPORT_FILTERS,
): Promise<WithPeriod<ReassignmentImpactReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "reassignment_impact");
  filters = usableReportFilters(user, "reassignment_impact", filters);
  const [leads, deals, assignmentEvents, users] = await Promise.all([
    loadReportLeads(user, filters),
    loadReportDeals(user, filters),
    listReassignedLeads(user),
    listTenantUsers(user),
  ]);
  return {
    ...calculateReassignmentImpactReport(leads, deals, assignmentEvents, (await firstResponseLimitMinutes(user.tenantId, thresholdHours)) / 60, new Date(), await firstResponseData(user, filters, users)),
    period: reportPeriod(filters),
  };
}

// Who the distribution rules gave records to. Dates are when the record was assigned; the owner
// and team filters match the person it went to. A team manager sees their own team.
export async function getDistributionFairnessReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<DistributionFairnessReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "distribution_fairness");
  filters = usableReportFilters(user, "distribution_fairness", filters);
  const period = reportPeriod(filters);
  if (!user.tenantId) return { ...calculateDistributionFairnessReport([], [], new Date()), period };
  const [events, users, timeZone, people] = await Promise.all([
    listAssignmentEventsForTenant(user, filters),
    listTenantUsers(user),
    getTenantTimeZone(user.tenantId),
    visiblePeople(user),
  ]);
  const userById = new Map(users.map((row: any) => [row.id, row]));
  const counted = events.filter((event) => {
    const teamId = userById.get(event.assignedToId)?.teamId ?? null;
    if (people && !people.has(event.assignedToId)) return false;
    if (filters.ownerIds && !filters.ownerIds.includes(event.assignedToId)) return false;
    if (filters.teamId && teamId !== filters.teamId) return false;
    const day = workspaceDay(event.assignedAt, timeZone);
    return !(filters.from && day < filters.from) && !(filters.to && day > filters.to);
  });
  return { ...calculateDistributionFairnessReport(counted, users, new Date()), period };
}

export async function getActivityCallVolumeTrendReportForTenant(
  user: TenantUser,
  grain: "day" | "week" | "month" = "day",
  startDate?: string | null,
  endDate?: string | null,
  filters: ReportFilters = NO_REPORT_FILTERS,
): Promise<WithPeriod<ActivityCallVolumeTrendReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "activity_call_volume_trends");
  // The filter bar's dates also set the chart's range; the older startDate/endDate parameters still work.
  const range = { ...filters, from: filters.from ?? (startDate?.slice(0, 10) || null), to: filters.to ?? (endDate?.slice(0, 10) || null) };
  const [activities, timeZone] = await Promise.all([loadReportActivities(user, range, { byDay: true }), getTenantTimeZone(user.tenantId)]);
  return { ...calculateActivityCallVolumeTrendReport(activities, grain, range.from, range.to, new Date(), timeZone), period: reportPeriod(range) };
}

export async function getCommissionPayoutSummaryReportForTenant(
  user: TenantUser,
  filters: ReportFilters = NO_REPORT_FILTERS,
): Promise<WithPeriod<CommissionPayoutSummaryReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "commission_payout_summary");
  const data = await listCommissionPayoutSummaryInputs(user, filters);
  return {
    ...calculateCommissionPayoutSummaryReport(data.ledgerEntries, data.payouts, data.invoices, data.cycles, data.partners, data.partnerScoped, new Date()),
    period: reportPeriod(filters, { dates: true }, null, "Commission belongs to partners, so the owner and team filters don't apply."),
  };
}

export async function getCohortReportForTenant(
  user: TenantUser,
  grain: "week" | "month" = "month",
  dimension: CohortDimension = "CREATED_DATE",
  filters: ReportFilters = NO_REPORT_FILTERS,
): Promise<WithPeriod<CohortReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "cohort_funnel_progression");
  filters = usableReportFilters(user, "cohort_funnel_progression", filters);
  if (!availableCohortDimensions().includes(dimension)) throw new Error(`Unsupported cohort dimension: ${dimension}`);
  const [leadRows, opportunities, opportunityTypes, timeZone] = await Promise.all([
    loadReportLeads(user, filters),
    loadDealsOfLeads(user, filters),
    listOpportunityTypesForTenant(user),
    getTenantTimeZone(user.tenantId),
  ]);
  const leads = { data: leadRows };
  const stageHistory = await listOpportunityStageHistoryForTenant(user, opportunities.map((opportunity) => opportunity.id));

  let dimensionValueByLeadId: Map<string, string> | undefined;
  if (dimension === "SOURCE") {
    dimensionValueByLeadId = sourceByLead(leads.data);
  } else if (dimension === "CAMPAIGN") {
    const campaignLookup = await getLeadCampaignLookup(user);
    dimensionValueByLeadId = new Map(leads.data.map((lead: any) => [lead.id, campaignLookup.valuesByLeadId.get(lead.id) || "Unknown"]));
  } else if (dimension === "SCORE_BAND") {
    const scoreRows = user.tenantId
      ? await pgQuery<{ recordId: string; scoreBand: string }>(
          `select distinct on ("recordId") "recordId", "scoreBand"
           from "RecordScore"
           where "tenantId" = $1 and "recordType" = 'LEAD'
           order by "recordId", "calculatedAt" desc`,
          [user.tenantId],
        )
      : [];
    const scoreBandByLeadId = new Map(scoreRows.map((row) => [row.recordId, row.scoreBand]));
    dimensionValueByLeadId = new Map(leads.data.map((lead: any) => [lead.id, scoreBandByLeadId.get(lead.id) || "Unscored"]));
  } else if (dimension === "OWNER") {
    const users = await listTenantUsers(user);
    const nameById = new Map(users.map((u: any) => [u.id, personName(u, u.id)]));
    dimensionValueByLeadId = new Map(leads.data.map((lead: any) => [lead.id, lead.ownerId ? nameById.get(lead.ownerId) ?? lead.ownerId : "Unassigned"]));
  } else if (dimension === "SALES_GROUP") {
    // Gap checklist Module 17, item 8 ("segmentation and comparison tools" -- "sales groups").
    // A user can belong to more than one SalesGroup (unique constraint is groupId+userId, not
    // userId alone) -- this picks the first membership row found per user, a documented
    // simplification rather than fabricating a "primary group" concept that doesn't exist
    // anywhere else in this codebase.
    const memberships = user.tenantId
      ? await pgQuery<{ userId: string; groupId: string }>(`select "userId", "groupId" from "SalesGroupMember" where "tenantId" = $1`, [
          user.tenantId,
        ])
      : [];
    const groupIdByUserId = new Map<string, string>();
    for (const membership of memberships) {
      if (!groupIdByUserId.has(membership.userId)) groupIdByUserId.set(membership.userId, membership.groupId);
    }
    const groupIds = [...new Set(groupIdByUserId.values())];
    const groups = groupIds.length ? await pgQuery<{ id: string; name: string }>(`select id, name from "SalesGroup" where id = any($1::text[])`, [groupIds]) : [];
    const groupNameById = new Map(groups.map((group) => [group.id, group.name]));
    dimensionValueByLeadId = new Map(
      leads.data.map((lead: any) => {
        const groupId = lead.ownerId ? groupIdByUserId.get(lead.ownerId) : undefined;
        return [lead.id, groupId ? groupNameById.get(groupId) ?? "Unknown" : "No Sales Group"];
      })
    );
  } else if (dimension === "TEAM") {
    // Gap checklist Module 17, item 8 ("segmentation and comparison tools" -- "teams"), the same
    // shape as SALES_GROUP/OWNER above but bucketing by the lead owner's Team, not their
    // individual identity or sales group.
    const users = await listTenantUsers(user);
    const teamNameByUserId = new Map(users.map((u: any) => [u.id, u.teamName]));
    dimensionValueByLeadId = new Map(
      leads.data.map((lead: any) => [lead.id, (lead.ownerId ? teamNameByUserId.get(lead.ownerId) : undefined) || "No Team"])
    );
  }

  return {
    ...calculateCohortReport(leads.data, opportunities, stageHistory, opportunityTypes, grain, new Date(), dimension, dimensionValueByLeadId, timeZone),
    period: reportPeriod(filters),
  };
}

// The one meaning of "stale" in reports: nobody logged an activity on the lead or changed it for
// this many days. The number used is always in the response.
export const DEFAULT_STALE_DAYS = 30;
const staleDefinition = (days: number) => `No activity and no change for ${days} days or more`;

export async function getDataQualityReportForTenant(
  user: TenantUser,
  staleDays = DEFAULT_STALE_DAYS,
  filters: ReportFilters = NO_REPORT_FILTERS,
): Promise<WithPeriod<DataQualityReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "data_quality");
  filters = usableReportFilters(user, "data_quality", filters);
  const requiredFieldsQuery = listRequiredLeadFieldsForTenant(user);
  const [leads, activities, requiredFields, customFieldValues, attributionTouches, slaBreachCount, opportunities, opportunityTypes] =
    await Promise.all([
      // As stored: the checks count empty and shared values, and a field this person may not see
      // would otherwise look empty on every lead. Only counts, record ids and names they may see go back.
      listAllLeadsForReport(user, filters, { stored: true }),
      listLastActivityByLead(user),
      requiredFieldsQuery,
      requiredFieldsQuery.then((fields) => listLeadCustomFieldValuesForTenant(user, fields.map((field: any) => field.id))),
      listAttributionTouchesForTenant(user, filters),
      countBreachedTasksForTenant(user, filters),
      listAllOpportunitiesForReport(user, filters, { stored: true }),
      listOpportunityTypesForTenant(user),
    ]);

  return {
    ...calculateDataQualityReport(leads, activities, requiredFields, customFieldValues, staleDays, new Date(), {
      attributionTouches,
      slaBreachCount,
      opportunities,
      opportunityTypes,
      leadNameHidden: isFieldHidden(user as any, "leads", "name"),
      opportunityTitleHidden: (typeId) => isFieldHidden(user as any, "opportunities", "title", typeId),
    }),
    period: reportPeriod(filters),
  };
}

// The last activity on each lead or its opportunities, whoever logged it and whatever dates are
// chosen: a lead worked yesterday isn't stale because the report is set to last month.
async function listLastActivityByLead(user: TenantUser) {
  if (!user.tenantId) return [];
  return pgQuery<{ leadId: string; createdAt: Date | string }>(
    `select coalesce(a."leadId", o."leadId") as "leadId", max(a."createdAt") as "createdAt"
     from "Activity" a left join "Opportunity" o on o.id = a."opportunityId" and o."tenantId" = a."tenantId"
     where a."tenantId" = $1 and a."deletedAt" is null and coalesce(a."leadId", o."leadId") is not null and ${notFirstCaptureSql("a.outcome")}
     group by 1`,
    [user.tenantId],
  );
}

// Touches in the period with a medium or campaign but no source (the only ones data quality counts),
// on records the viewer can open.
async function listAttributionTouchesForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS) {
  if (!user.tenantId) return [];
  const values: unknown[] = [user.tenantId];
  let where = `"tenantId" = $1 and coalesce(source, '') !~ '\\S' and (medium ~ '\\S' or campaign ~ '\\S')${andWhere(values, await dateRangeWhere(user, filters, '"occurredAt"'))}`;
  if (recordAccessLevel(user) !== "ALL" || filters.ownerIds || filters.teamId) {
    const records = { ...filters, from: null, to: null };
    const leads = await scopedRecordsSql(user, "lead", records, "id", { startIndex: values.length });
    values.push(...leads.values);
    const opportunities = await scopedRecordsSql(user, "opportunity", records, "id", { startIndex: values.length });
    values.push(...opportunities.values);
    where += ` and (("recordType" = 'LEAD' and "recordId" in (select id from (${leads.sql}) l)) or ("recordType" = 'OPPORTUNITY' and "recordId" in (select id from (${opportunities.sql}) o)))`;
  }
  return reportRows<any>(`select id, "recordType", "recordId", source, medium, campaign from "MarketingAttributionTouch" where ${where}`, values);
}

// Open tasks past their due date that the viewer can see: the tasks page's rule for "Overdue", so
// this agrees with it and with Task productivity.
async function countBreachedTasksForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS) {
  if (!user.tenantId) return 0;
  const tasks = await scopedRecordsSql(user, "task", filters, '"dueAt", status');
  const row = await pgQueryOne<{ count: number }>(
    `select count(*)::int as count from (${tasks.sql}) t where "dueAt" < now() and status in ('OPEN', 'IN_PROGRESS')`,
    tasks.values,
  );
  return row?.count ?? 0;
}

export async function listDataQualityScorecardHistoryForTenant(user: TenantUser, limit = 90) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "data_quality_history");
  return pgQuery<{ id: string; generatedAt: string; staleDays: number; totals: Record<string, number>; issues: DataQualityIssue[] }>(
    `select id, "generatedAt", "staleDays", totals, issues
     from "DataQualityScorecard"
     where "tenantId" = $1
     order by "generatedAt" desc
     limit $2`,
    [user.tenantId, limit],
  );
}

// Scheduled-sweep eligibility, in SQL so ineligible tenants are never selected (selecting and then
// skipping them would keep them at the front of a least-recently-refreshed queue forever). Same
// rule as isFeatureEnabledForTenant("advancedReporting"): the Reports module is not disabled or
// suspended (decision 15: the module alone decides). Expects the tenant aliased as t.
const moduleOnSql = (moduleKey: string) =>
  `not exists (select 1 from "TenantModuleEntitlement" e where e."tenantId" = t.id and e."moduleKey" = '${moduleKey}' and e.status not in ('ENABLED', 'TRIAL'))`;
const REPORTING_ENABLED_SQL = moduleOnSql("REPORTS");
// Each tenant's configured time zone (TenantConfig generalSettings.timezone, as getTenantTimeZone
// reads it), falling back to the server default when unset or not a valid zone name.
// Used as `with ${TENANT_TIME_ZONE_CTES} ...` -> a "tz" CTE of ("tenantId", tz). The zone list
// is read once per statement (pg_timezone_names is expensive to scan per row).
const TENANT_TIME_ZONE_CTES =
  `zones as materialized (select name from pg_timezone_names),
   tz as (
     select t.id as "tenantId", coalesce(z.name, '${DEFAULT_SERVER_TIME_ZONE}') as tz
     from "Tenant" t
     left join lateral (select tc."featureFlags" -> 'generalSettings' ->> 'timezone' as zone from "TenantConfig" tc where tc."tenantId" = t.id limit 1) cfg on true
     left join zones z on z.name = cfg.zone
   )`;

// Scheduled sweep: reuses getDataQualityReportForTenant per tenant rather than re-deriving
// duplicate/required-field/UTM logic as a second, cross-tenant SQL implementation -- one
// source of truth for what "a data quality issue" means, at the cost of one query set per
// tenant per run (acceptable for a low-frequency scan; would need a real cross-tenant SQL
// rewrite if this ever needs to run more than a few times a day across many tenants).
// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job, discovers active
// tenants across the whole platform at once (the per-tenant getDataQualityReportForTenant call
// below runs with an explicit `{ id: "system", tenantId: tenant.id }` actor, not through the
// ambient-context mechanism, so it is unaffected either way).
//
// Fairness fix (2026-09-29): this used to take the first `limit` ACTIVE tenants by creation date
// on every 60s tick, so it rescanned the same tenants every minute (one scorecard row each per
// minute) and never reached tenants beyond the limit; and one tenant with reporting switched off
// threw FEATURE_DISABLED and ended the run for everyone after it. Now: one scorecard per tenant
// per tenant-local day, least recently scanned first, only tenants whose reporting is on, and a
// failing tenant is logged and skipped.
// Saved copies keep counts and record ids, not people's names.
export function withoutSampleNames<T extends { issues?: unknown }>(report: T): T {
  if (!Array.isArray(report.issues)) return report;
  return { ...report, issues: report.issues.map(({ sampleRecords: _names, ...rest }: any) => rest) };
}

export async function runScheduledDataQualityScan(limit = 100) {
  const tenants = await pgQueryAsSystem<{ id: string }>(
    `with ${TENANT_TIME_ZONE_CTES}
     select t.id from "Tenant" t
     join tz on tz."tenantId" = t.id
     left join lateral (select max(s."generatedAt") as last from "DataQualityScorecard" s where s."tenantId" = t.id) s on true
     where t.status = 'ACTIVE' and ${REPORTING_ENABLED_SQL}
       and (s.last is null or (s.last at time zone tz.tz)::date < (now() at time zone tz.tz)::date)
     order by s.last asc nulls first, t."createdAt" asc
     limit $1`,
    [limit],
  );
  const results = [];
  for (const tenant of tenants) {
    let report: DataQualityReport;
    try {
      report = await getDataQualityReportForTenant({ id: "system", tenantId: tenant.id }, DEFAULT_STALE_DAYS);
    } catch (error) {
      console.error(`[data-quality] scheduled scan failed for tenant ${tenant.id}`, redactForLog(error));
      results.push({ tenantId: tenant.id, totalIssues: null, failed: true });
      continue;
    }
    // node-postgres serializes a plain object parameter as JSON automatically, but a plain
    // ARRAY parameter is instead converted to a Postgres array literal (`{...,...}`) -- not
    // valid JSON syntax -- which a jsonb column then rejects with "invalid input syntax for
    // type json". `report.issues` is an array, so it must be JSON.stringify'd explicitly;
    // `report.totals` is a plain object and serializes correctly either way.
    await pgExecuteAsSystem(
      `insert into "DataQualityScorecard" (id, "tenantId", "generatedAt", "staleDays", totals, issues, "createdAt")
       values ($1, $2, $3, $4, $5, $6, $3)`,
      [randomUUID(), tenant.id, report.generatedAt, report.staleDays, report.totals, JSON.stringify(withoutSampleNames(report).issues)],
    );
    results.push({ tenantId: tenant.id, totalIssues: report.issues.reduce((sum, item) => sum + item.count, 0), failed: false });
  }
  return results;
}

export function calculateFunnelBySourceCampaignReport(
  leads: ReportLead[],
  deals: ReportDeal[],
  campaignByLeadId: Map<string, string>,
  campaignFieldFound: boolean,
  generatedAt: Date
): FunnelBySourceCampaignReport {
  const campaignOf = (leadId: string | null) => normalizeDimension(leadId ? campaignByLeadId.get(leadId) : null);
  const sourceOf = oneSpelling([...leads, ...deals].map((item) => item.source));
  const keyOf = (source: string | null, leadId: string | null) => `${normalizeDimension(sourceOf(source))}\u0000${campaignOf(leadId)}`;
  const groups = groupDealResults(leads, deals, (lead) => keyOf(lead.source, lead.id), (deal) => keyOf(deal.source, deal.leadId));
  const rows = [...groups.entries()]
    .map(([key, result]) => {
      const [source, campaign] = key.split("\u0000");
      return { source, campaign, ...result, ...conversionRates(result) };
    })
    .sort((a, b) => b.leads - a.leads || b.wonValue - a.wonValue || a.source.localeCompare(b.source) || a.campaign.localeCompare(b.campaign));

  return {
    reportKey: "funnel_conversion_by_source_campaign",
    generatedAt: generatedAt.toISOString(),
    campaignFieldFound,
    campaignAvailable: rows.some((row) => row.campaign !== "Unknown"),
    totals: rows.reduce((totals, row) => addDealResults(totals, row), emptyDealResults()),
    rows,
  };
}

function normalizeDimension(value: unknown) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > 0 ? text : "Unknown";
}

// A lead's campaign: the workspace's campaign field if it has one, otherwise the campaign of the
// first tracked visit or form that brought the lead in (utm_campaign).
async function getLeadCampaignLookup(user: TenantUser) {
  if (!user.tenantId) {
    return { fieldFound: false, valuesByLeadId: new Map<string, string>() };
  }

  const [fields, touches] = await Promise.all([
    pgQuery<{ id: string; key: string }>(
      `select fd.id, fd.key
       from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId"
       where fd."tenantId" = $1 and fd.key = any($2::text[]) and lower(od.name) = 'lead' and fd."deletedAt" is null
       order by array_position($2::text[], fd.key), fd.id`,
      [user.tenantId, ["campaign", "utm_campaign", "lead_campaign"]],
    ),
    pgQuery<{ leadId: string; campaign: string }>(
      `select distinct on ("recordId") "recordId" as "leadId", campaign
       from "MarketingAttributionTouch"
       where "tenantId" = $1 and "recordType" = 'LEAD' and coalesce(trim(campaign), '') <> ''
       order by "recordId", "occurredAt"`,
      [user.tenantId],
    ),
  ]);
  // A role that can't see the campaign on a lead doesn't get it here either, also not from the first visit.
  if (fields.some(({ key }) => isFieldHidden(user as any, "leads", key))) return { fieldFound: false, valuesByLeadId: new Map<string, string>() };
  const [field] = fields;
  const valuesByLeadId = new Map(touches.map((touch) => [touch.leadId, touch.campaign]));
  if (field) {
    for (const [leadId, value] of await fetchCustomFieldValuesByEntityId(user.tenantId, field.id)) {
      if (!isBlank(value)) valuesByLeadId.set(leadId, value);
    }
  }
  return { fieldFound: !!field, valuesByLeadId };
}

async function fetchCustomFieldValuesByEntityId(tenantId: string, fieldDefinitionId: string) {
  const valuesByLeadId = new Map<string, string>();
  const rows = await listCustomFieldValuesForTenant(tenantId, fieldDefinitionId);

  for (const row of rows) {
    const leadId = row.entityId ?? row.recordId;
    if (leadId) valuesByLeadId.set(leadId, String(row.value ?? ""));
  }

  return valuesByLeadId;
}

const average = (values: number[]) => (values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

export function calculateRepPerformanceReport(
  leads: ReportLead[],
  deals: ReportDeal[],
  activities: ReportActivity[],
  users: any[],
  generatedAt: Date,
  firstResponses: FirstResponseData = NO_FIRST_RESPONSES,
  options: { limitMinutes?: number; calls?: Map<string, PersonCalls> | null } = {},
): RepPerformanceReport {
  const limitMinutes = options.limitMinutes ?? DEFAULT_FIRST_RESPONSE_MINUTES;
  let botCalls = 0;
  const userById = new Map(users.map((user) => [user.id, user]));
  const rowsByRep = new Map<string, RepPerformanceRow>();
  const minutesByRep = new Map<string, number[]>();
  const { waits, info } = measureFirstResponses(leads, firstResponses, generatedAt);

  const ensureRow = (repId: string | null | undefined) => {
    const id = repId || "unassigned";
    let row = rowsByRep.get(id);
    if (!row) {
      const user = userById.get(id);
      row = {
        repId: id,
        repName: personName(user, id === "unassigned" ? "Unassigned" : "Unknown User"),
        leadsOwned: 0, convertedLeads: 0, opportunitiesOwned: 0, wonOpportunities: 0, lostOpportunities: 0, wonValue: 0,
        activitiesCreated: 0, callsCreated: 0, connectedCalls: options.calls ? 0 : null, dispositions: 0,
        conversionRate: null, respondedLeads: 0, pendingLeads: 0, avgFirstResponseMinutes: null, lateFirstResponses: 0,
      };
      rowsByRep.set(id, row);
    }
    return row;
  };

  for (const activity of activities) {
    // A voice bot's call is never a person's work.
    const count = activity.count ?? 1;
    if (activity.kind === "BOT_CALL") { botCalls += count; continue; }
    const row = ensureRow(activity.createdBy);
    row.activitiesCreated += count;
    if (options.calls) continue;
    if (activity.kind === "CALL") row.callsCreated += count;
    else if (activity.kind === "DISPOSITION") row.dispositions += count;
  }
  for (const [personId, own] of options.calls ?? []) {
    const row = ensureRow(personId);
    row.callsCreated = own.calls;
    row.connectedCalls = own.connected;
    row.dispositions = own.dispositions;
  }

  for (const lead of leads) {
    const row = ensureRow(lead.ownerId);
    const wait = waits.get(lead.id);
    if (wait && isLateResponse(wait.minutes, limitMinutes)) row.lateFirstResponses += 1;
    if (wait?.responded) {
      row.respondedLeads += 1;
      addTo(minutesByRep, row.repId, wait.minutes);
    } else row.pendingLeads += 1;
  }

  for (const [repId, result] of groupDealResults(leads, deals, (lead) => lead.ownerId || "unassigned", (deal) => deal.ownerId || "unassigned")) {
    const row = ensureRow(repId);
    row.leadsOwned = result.leads;
    row.convertedLeads = result.convertedLeads;
    row.opportunitiesOwned = result.opportunities;
    row.wonOpportunities = result.wonOpportunities;
    row.lostOpportunities = result.lostOpportunities;
    row.wonValue = result.wonValue;
    row.conversionRate = conversionRates(result).wonConversionRate;
  }
  for (const row of rowsByRep.values()) row.avgFirstResponseMinutes = average(minutesByRep.get(row.repId) ?? []);

  return {
    reportKey: "rep_performance",
    generatedAt: generatedAt.toISOString(),
    firstResponse: info,
    thresholdMinutes: limitMinutes,
    botCalls,
    rows: [...rowsByRep.values()].sort((a, b) => b.wonOpportunities - a.wonOpportunities || b.activitiesCreated - a.activitiesCreated || a.repName.localeCompare(b.repName)),
  };
}

const responseThreshold = (hours: number) => (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_FIRST_RESPONSE_MINUTES / 60);

export function calculateSlaResponseBreachReport(
  leads: ReportLead[],
  activities: ReportActivity[],
  users: any[],
  thresholdHours: number,
  generatedAt: Date,
  firstResponses: FirstResponseData = NO_FIRST_RESPONSES,
): SlaResponseBreachReport {
  const userById = new Map(users.map((user) => [user.id, user]));
  const rowsByOwner = new Map<string, SlaResponseBreachRow>();
  const minutesByOwner = new Map<string, number[]>();
  const hours = responseThreshold(thresholdHours);
  const { waits, info } = measureFirstResponses(leads, firstResponses, generatedAt);

  const ensureRow = (ownerId: string | null | undefined) => {
    const id = ownerId || "unassigned";
    let row = rowsByOwner.get(id);
    if (!row) {
      const user = userById.get(id);
      row = {
        ownerId: id,
        ownerName: personName(user, id === "unassigned" ? "Unassigned" : "Unknown User"),
        totalLeads: 0, respondedLeads: 0, pendingLeads: 0, avgFirstResponseMinutes: null, responseBreaches: 0, activitySlaBreaches: 0, breachRate: null,
      };
      rowsByOwner.set(id, row);
    }
    return row;
  };

  for (const activity of activities) {
    const isActivityBreach = String(activity.slaStatus ?? "").toUpperCase() === "BREACHED" ||
      (!!activity.slaTarget && !activity.completedAt && new Date(activity.slaTarget).getTime() < generatedAt.getTime());
    if (isActivityBreach) ensureRow(activity.createdBy).activitySlaBreaches += activity.count ?? 1;
  }

  for (const lead of leads) {
    const row = ensureRow(lead.ownerId);
    const wait = waits.get(lead.id)!;
    row.totalLeads += 1;
    if (isLateResponse(wait.minutes, hours * 60)) row.responseBreaches += 1;
    if (wait.responded) {
      row.respondedLeads += 1;
      addTo(minutesByOwner, row.ownerId, wait.minutes);
    } else row.pendingLeads += 1;
  }

  const rows = [...rowsByOwner.values()]
    .map((row) => ({
      ...row,
      avgFirstResponseMinutes: average(minutesByOwner.get(row.ownerId) ?? []),
      breachRate: row.totalLeads > 0 ? row.responseBreaches / row.totalLeads : null,
    }))
    .sort((a, b) => b.responseBreaches - a.responseBreaches || b.activitySlaBreaches - a.activitySlaBreaches || a.ownerName.localeCompare(b.ownerName));

  const totals = { totalLeads: 0, respondedLeads: 0, pendingLeads: 0, responseBreaches: 0, activitySlaBreaches: 0 };
  for (const row of rows) for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += row[key];
  return { reportKey: "sla_response_breaches", generatedAt: generatedAt.toISOString(), thresholdHours: hours, thresholdMinutes: hours * 60, firstResponse: info, totals, rows };
}

export function calculateTaskSlaPerformanceReport(
  tasks: any[],
  users: any[],
  teamNameById: Map<string, string>,
  generatedAt: Date
): TaskSlaPerformanceReport {
  const userById = new Map(users.map((user) => [user.id, user]));
  const rowsByOwner = new Map<string, TaskSlaPerformanceRow>();
  const moduleTotals = new Map<TaskSlaPerformanceModuleRow["module"], TaskSlaPerformanceModuleRow>();

  const ensureRow = (ownerId: string | null | undefined) => {
    const id = ownerId || "unassigned";
    const user = userById.get(id);
    const teamId = user?.teamId ?? null;
    const row = rowsByOwner.get(id) ?? {
      ownerId: id,
      ownerName: personName(user, id === "unassigned" ? "Unassigned" : "Unknown User"),
      teamId,
      teamName: teamId ? teamNameById.get(teamId) ?? teamId : null,
      totalTasks: 0,
      openTasks: 0,
      firstActionBreaches: 0,
      completionBreaches: 0,
      completionMet: 0,
      breachRate: null,
    };
    rowsByOwner.set(id, row);
    return row;
  };

  const ensureModule = (taskModule: TaskSlaPerformanceModuleRow["module"]) => {
    const row = moduleTotals.get(taskModule) ?? { module: taskModule, totalTasks: 0, completionBreaches: 0, completionMet: 0 };
    moduleTotals.set(taskModule, row);
    return row;
  };

  for (const task of tasks) {
    const row = ensureRow(task.ownerId);
    row.totalTasks += 1;
    const isOpen = task.status !== "COMPLETED" && task.status !== "CANCELLED";
    if (isOpen) row.openTasks += 1;

    const taskModule: TaskSlaPerformanceModuleRow["module"] = task.opportunityId
      ? "OPPORTUNITY"
      : task.leadId
        ? "LEAD"
        : task.activityId
          ? "ACTIVITY"
          : "STANDALONE";
    const moduleRow = ensureModule(taskModule);
    moduleRow.totalTasks += 1;

    // firstActionSlaTarget missed with no action taken yet -- covers both a task the worker
    // scan has already flagged and one that's still ticking down but visibly past due right now.
    const firstActionBreached = !task.firstActionAt && task.firstActionSlaTarget && new Date(task.firstActionSlaTarget).getTime() < generatedAt.getTime();
    if (firstActionBreached) row.firstActionBreaches += 1;

    // Read from the times, as in Task productivity: the stored slaStatus lags behind (a scan sets
    // it) and can disagree with them. A cancelled task is neither late nor on time.
    if (task.status === "CANCELLED") continue;
    const deadline = task.dueAt ?? task.slaTarget;
    const finished = isOpen ? generatedAt : task.completedAt;
    const late = deadline && finished ? new Date(finished).getTime() > new Date(deadline).getTime() : task.slaStatus === "BREACHED";
    if (late) {
      row.completionBreaches += 1;
      moduleRow.completionBreaches += 1;
    } else if (!isOpen && (deadline ? !!finished : task.slaStatus === "MET")) {
      row.completionMet += 1;
      moduleRow.completionMet += 1;
    }
  }

  const rows = [...rowsByOwner.values()]
    .map((row) => ({
      ...row,
      breachRate: row.completionBreaches + row.completionMet > 0 ? row.completionBreaches / (row.completionBreaches + row.completionMet) : null,
    }))
    .sort((a, b) => b.completionBreaches - a.completionBreaches || a.ownerName.localeCompare(b.ownerName));

  return {
    reportKey: "task_sla_performance",
    generatedAt: generatedAt.toISOString(),
    totals: rows.reduce(
      (totals, row) => ({
        totalTasks: totals.totalTasks + row.totalTasks,
        firstActionBreaches: totals.firstActionBreaches + row.firstActionBreaches,
        completionBreaches: totals.completionBreaches + row.completionBreaches,
        completionMet: totals.completionMet + row.completionMet,
      }),
      { totalTasks: 0, firstActionBreaches: 0, completionBreaches: 0, completionMet: 0 }
    ),
    rows,
    byModule: [...moduleTotals.values()].sort((a, b) => b.totalTasks - a.totalTasks),
  };
}

export function calculateAutomationPerformanceReport(
  automations: any[],
  executions: any[],
  generatedAt: Date
): AutomationPerformanceReport {
  const automationById = new Map(automations.map((automation) => [automation.id, automation]));
  const rowsByAutomation = new Map<string, AutomationPerformanceRow>();
  const durationsByAutomation = new Map<string, number[]>();

  const ensureRow = (automationId: string) => {
    const automation = automationById.get(automationId);
    const row = rowsByAutomation.get(automationId) ?? {
      automationId,
      automationName: automation?.name ?? "Deleted automation",
      isActive: automation?.isActive ?? false,
      totalRuns: 0,
      completed: 0,
      failed: 0,
      waiting: 0,
      skipped: 0,
      successRate: null,
      avgDurationMinutes: null,
    };
    rowsByAutomation.set(automationId, row);
    return row;
  };

  // Seed a row for every configured automation up front, not just ones with executions --
  // an automation that has never fired is itself a useful signal (misconfigured trigger,
  // dead workflow), not something that should silently disappear from the report.
  for (const automation of automations) ensureRow(automation.id);

  for (const execution of executions) {
    const row = ensureRow(execution.automationId);
    row.totalRuns += 1;
    const status = String(execution.status ?? "").toUpperCase();
    if (status === "COMPLETED") row.completed += 1;
    else if (status === "FAILED") row.failed += 1;
    else if (status === "WAITING") row.waiting += 1;
    else if (status === "SKIPPED") row.skipped += 1;

    if (execution.completedAt) {
      const minutes = (new Date(execution.completedAt).getTime() - new Date(execution.startedAt).getTime()) / 60000;
      if (Number.isFinite(minutes) && minutes >= 0) {
        const durations = durationsByAutomation.get(execution.automationId) ?? [];
        durations.push(minutes);
        durationsByAutomation.set(execution.automationId, durations);
      }
    }
  }

  const rows = [...rowsByAutomation.values()]
    .map((row) => {
      const durations = durationsByAutomation.get(row.automationId) ?? [];
      return {
        ...row,
        successRate: row.completed + row.failed > 0 ? row.completed / (row.completed + row.failed) : null,
        avgDurationMinutes: durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null,
      };
    })
    .sort((a, b) => b.totalRuns - a.totalRuns || a.automationName.localeCompare(b.automationName));

  return {
    reportKey: "automation_performance",
    generatedAt: generatedAt.toISOString(),
    totals: rows.reduce(
      (totals, row) => ({
        totalRuns: totals.totalRuns + row.totalRuns,
        completed: totals.completed + row.completed,
        failed: totals.failed + row.failed,
        waiting: totals.waiting + row.waiting,
      }),
      { totalRuns: 0, completed: 0, failed: 0, waiting: 0 }
    ),
    rows,
  };
}

export function calculateSplitTestPerformanceReport(
  automations: any[],
  executions: any[],
  generatedAt: Date
): SplitTestPerformanceReport {
  const automationById = new Map(automations.map((automation) => [automation.id, automation]));
  const rowsByKey = new Map<string, SplitTestVariantRow>();
  const nodeIds = new Set<string>();

  for (const execution of executions) {
    const steps = Array.isArray(execution.executionLog?.steps) ? execution.executionLog.steps : [];
    const completed = String(execution.status ?? "").toUpperCase() === "COMPLETED";
    for (const step of steps) {
      if (step?.type !== "split_test" || !step.result) continue;
      const nodeId = String(step.node ?? "unknown");
      nodeIds.add(`${execution.automationId}::${nodeId}`);
      const key = `${execution.automationId}::${nodeId}::${step.result}`;
      const row = rowsByKey.get(key) ?? {
        automationId: execution.automationId,
        automationName: automationById.get(execution.automationId)?.name ?? "Deleted automation",
        nodeId,
        variant: String(step.result),
        executions: 0,
        percentOfTotal: 0,
        completed: 0,
        completionRate: null,
      };
      row.executions += 1;
      if (completed) row.completed += 1;
      rowsByKey.set(key, row);
    }
  }

  // Percent of total is scoped per (automation, node) -- each split node's own variant
  // distribution should sum to 100%, not compete against unrelated split nodes elsewhere.
  const totalsByNode = new Map<string, number>();
  for (const row of rowsByKey.values()) {
    const nodeKey = `${row.automationId}::${row.nodeId}`;
    totalsByNode.set(nodeKey, (totalsByNode.get(nodeKey) ?? 0) + row.executions);
  }

  const rows = [...rowsByKey.values()]
    .map((row) => {
      const nodeTotal = totalsByNode.get(`${row.automationId}::${row.nodeId}`) ?? 0;
      return {
        ...row,
        percentOfTotal: nodeTotal > 0 ? row.executions / nodeTotal : 0,
        completionRate: row.executions > 0 ? row.completed / row.executions : null,
      };
    })
    .sort((a, b) => a.automationName.localeCompare(b.automationName) || a.nodeId.localeCompare(b.nodeId) || b.executions - a.executions);

  return {
    reportKey: "split_test_performance",
    generatedAt: generatedAt.toISOString(),
    totals: {
      totalSplitNodes: nodeIds.size,
      totalExecutions: rows.reduce((sum, row) => sum + row.executions, 0),
    },
    rows,
  };
}

export function calculateFormDropOffReport(
  forms: any[],
  events: any[],
  submissionCounts: any[],
  generatedAt: Date
): FormDropOffReport {
  const sessionIdsByFormTab = new Map<string, Set<string>>();
  const sessionIdsByForm = new Map<string, Set<string>>();
  for (const event of events) {
    const tabKey = `${event.formId}::${event.tabId}`;
    const tabSet = sessionIdsByFormTab.get(tabKey) ?? new Set<string>();
    tabSet.add(event.sessionId);
    sessionIdsByFormTab.set(tabKey, tabSet);

    const formSet = sessionIdsByForm.get(event.formId) ?? new Set<string>();
    formSet.add(event.sessionId);
    sessionIdsByForm.set(event.formId, formSet);
  }

  const rows: FormDropOffRow[] = [];
  let formsWithData = 0;

  for (const form of forms) {
    if (!sessionIdsByForm.has(form.id)) continue; // no visits at all -- nothing to report yet
    formsWithData += 1;
    const tabs: Array<{ id: string; label?: string }> = Array.isArray(form.config?.tabs) && form.config.tabs.length
      ? form.config.tabs
      : [{ id: "tab_1", label: "Tab 1" }];

    let previousSessions: number | null = null;
    tabs.forEach((tab, index) => {
      const sessions = sessionIdsByFormTab.get(`${form.id}::${tab.id}`)?.size ?? 0;
      const dropOffFromPrevious = previousSessions === null ? null : Math.max(0, previousSessions - sessions);
      rows.push({
        formId: form.id,
        formName: form.name,
        tabId: tab.id,
        tabIndex: index,
        tabLabel: tab.label || `Tab ${index + 1}`,
        sessions,
        dropOffFromPrevious,
        dropOffRate: previousSessions ? (dropOffFromPrevious ?? 0) / previousSessions : null,
      });
      previousSessions = sessions;
    });
  }

  // Only submissions that can be tied to recorded visits say anything about where people drop off.
  // Never more than the form's visits: two submissions in a day can share one visit.
  const formById = new Map(forms.map((form) => [form.id, form]));
  const completion = submissionCounts.map((row): FormCompletionRow => {
    const sessions = sessionIdsByForm.get(row.formId)?.size ?? 0;
    const total = Number(row.count) || 0;
    const withProgress = Math.min(Number(row.withProgress) || 0, total, sessions);
    return {
      formId: row.formId,
      formName: formById.get(row.formId)?.name ?? "Deleted form",
      sessions,
      submissionsWithProgress: withProgress,
      submissionsWithoutProgress: total - withProgress,
      completionRate: sessions > 0 ? withProgress / sessions : null,
    };
  });
  for (const form of forms) {
    if (completion.some((row) => row.formId === form.id) || !sessionIdsByForm.has(form.id)) continue;
    completion.push({ formId: form.id, formName: form.name, sessions: sessionIdsByForm.get(form.id)!.size, submissionsWithProgress: 0, submissionsWithoutProgress: 0, completionRate: 0 });
  }

  return {
    reportKey: "form_drop_off",
    generatedAt: generatedAt.toISOString(),
    forms: completion.sort((a, b) => b.sessions - a.sessions || a.formName.localeCompare(b.formName)),
    totals: {
      totalForms: formsWithData,
      totalSessions: new Set(events.map((event) => `${event.formId}::${event.sessionId}`)).size,
      totalSubmissions: completion.reduce((sum, row) => sum + row.submissionsWithProgress + row.submissionsWithoutProgress, 0),
      submissionsWithProgress: completion.reduce((sum, row) => sum + row.submissionsWithProgress, 0),
      submissionsWithoutProgress: completion.reduce((sum, row) => sum + row.submissionsWithoutProgress, 0),
    },
    rows,
  };
}

const costOf = (spend: number | undefined, wonValue: number) => (spend === undefined ? {} : { spend: cents(spend), roi: spend > 0 ? (wonValue - spend) / spend : null });

export function calculateLeadSourceRoiReport(leads: ReportLead[], deals: ReportDeal[], generatedAt: Date, costs: Array<{ leadSource: string; amount: number | null }> = []): LeadSourceRoiReport {
  const name = oneSpelling([...leads, ...deals].map((item) => item.source)), sourceOf = (source: string | null) => normalizeDimension(name(source));
  const groups = groupDealResults(leads, deals, (lead) => sourceOf(lead.source), (deal) => sourceOf(deal.source));
  // What Lead sources costs, under the Source its leads get. A source that cost money and brought nobody has a row too.
  const spent = new Map<string, number>();
  for (const { leadSource, amount } of costs) if (amount !== null) spent.set(sourceOf(leadSource), (spent.get(sourceOf(leadSource)) ?? 0) + amount);
  for (const [source, amount] of spent) if (amount > 0 && !groups.has(source)) groups.set(source, emptyDealResults());
  return {
    reportKey: "lead_source_roi",
    generatedAt: generatedAt.toISOString(),
    spendAvailable: spent.size > 0,
    rows: [...groups.entries()]
      .map(([source, result]) => ({ source, ...result, ...conversionRates(result), ...costOf(spent.get(source), result.wonValue) }))
      .sort((a, b) => b.leads - a.leads || b.wonValue - a.wonValue || a.source.localeCompare(b.source)),
  };
}

export function calculateDistributionFairnessReport(events: any[], users: any[], generatedAt: Date): DistributionFairnessReport {
  const userById = new Map(users.map((user) => [user.id, user]));
  const rowsByUser = new Map<string, DistributionFairnessRow>();

  for (const event of events) {
    if (!event.assignedToId) continue;
    const assignedUser = userById.get(event.assignedToId);
    const row = rowsByUser.get(event.assignedToId) ?? {
      userId: event.assignedToId,
      userName: personName(assignedUser, "Unknown user"),
      totalAssigned: 0,
      leadAssigned: 0,
      opportunityAssigned: 0,
      deviationFromMean: 0,
    };
    row.totalAssigned += 1;
    if (String(event.entityType ?? "").toUpperCase() === "OPPORTUNITY") row.opportunityAssigned += 1;
    else row.leadAssigned += 1;
    rowsByUser.set(event.assignedToId, row);
  }

  const rows = [...rowsByUser.values()];
  const totalAssignments = rows.reduce((sum, row) => sum + row.totalAssigned, 0);
  const meanPerUser = rows.length > 0 ? totalAssignments / rows.length : 0;

  return {
    reportKey: "distribution_fairness",
    generatedAt: generatedAt.toISOString(),
    totals: {
      totalAssignments,
      totalUsers: rows.length,
      meanPerUser: Math.round(meanPerUser * 10) / 10,
    },
    rows: rows
      .map((row) => ({ ...row, deviationFromMean: Math.round((row.totalAssigned - meanPerUser) * 10) / 10 }))
      .sort((a, b) => b.totalAssigned - a.totalAssigned || a.userName.localeCompare(b.userName)),
  };
}

export function calculateReassignmentImpactReport(
  leads: ReportLead[],
  deals: ReportDeal[],
  assignmentEvents: any[],
  thresholdHours: number,
  generatedAt: Date,
  firstResponses: FirstResponseData = NO_FIRST_RESPONSES,
): ReassignmentImpactReport {
  const hours = responseThreshold(thresholdHours);
  const { waits, info } = measureFirstResponses(leads, firstResponses, generatedAt);
  const eventCountByLead = new Map<string, number>();
  for (const event of assignmentEvents) {
    if (String(event.entityType ?? "").toUpperCase() !== "LEAD" || !event.entityId) continue;
    eventCountByLead.set(event.entityId, (eventCountByLead.get(event.entityId) ?? 0) + (event.count ?? 1));
  }
  const groupOf = (leadId: string | null) => reassignmentBucket(eventCountByLead.get(leadId ?? "") ?? 0);
  const buckets = new Map([1, 2, 3].map((count) => [reassignmentBucket(count).key, reassignmentBucket(count)]));

  const breaches = new Map<string, number>();
  const minutes = new Map<string, number[]>();
  for (const lead of leads) {
    const { key } = groupOf(lead.id);
    const wait = waits.get(lead.id)!;
    if (isLateResponse(wait.minutes, hours * 60)) breaches.set(key, (breaches.get(key) ?? 0) + 1);
    if (wait.responded) addTo(minutes, key, wait.minutes);
  }

  // A deal closed in the period counts for its lead's group, also when the lead itself is older.
  const groups = groupDealResults(leads, deals, (lead) => groupOf(lead.id).key, (deal) => (deal.leadId ? groupOf(deal.leadId).key : null));
  const rows = [...buckets.entries()].flatMap(([key, bucket]): ReassignmentImpactRow[] => {
    const result = groups.get(key);
    if (!result) return [];
    return [{
      bucket: bucket.label,
      assignmentEventCountMin: bucket.min,
      assignmentEventCountMax: bucket.max,
      leads: result.leads,
      leadsWithOpportunity: result.leadsWithOpportunity,
      convertedLeads: result.convertedLeads,
      opportunities: result.opportunities,
      wonOpportunities: result.wonOpportunities,
      lostOpportunities: result.lostOpportunities,
      responseBreaches: breaches.get(key) ?? 0,
      avgFirstResponseMinutes: average(minutes.get(key) ?? []),
      ...conversionRates(result),
      responseBreachRate: result.leads > 0 ? (breaches.get(key) ?? 0) / result.leads : null,
    }];
  });

  const totals = { leads: 0, opportunities: 0, wonOpportunities: 0, responseBreaches: 0 };
  for (const row of rows) for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += row[key];
  return { reportKey: "reassignment_impact", generatedAt: generatedAt.toISOString(), thresholdHours: hours, thresholdMinutes: hours * 60, firstResponse: info, totals, rows };
}

// One row for every day, week or month in the range, empty ones included, by the workspace's
// calendar. Without dates the range runs from the first activity to today. The first and last rows
// stop at the chosen dates, so a part week isn't read as a whole one.
export function calculateActivityCallVolumeTrendReport(
  activities: ReportActivity[],
  grain: "day" | "week" | "month",
  from: string | null | undefined,
  to: string | null | undefined,
  generatedAt: Date,
  timeZone = "UTC",
): ActivityCallVolumeTrendReport {
  const normalizedGrain = ["day", "week", "month"].includes(grain) ? grain : "day";
  const counts = () => ({ activities: 0, calls: 0, dispositions: 0, botCalls: 0, completed: 0, overdue: 0 });
  const totals = counts();
  const dated = activities
    .map((activity) => ({ activity, day: workspaceDay(activity.createdAt, timeZone) }))
    .filter(({ day }) => !(from && day < from) && !(to && day > to))
    .sort((a, b) => a.day.localeCompare(b.day));

  const today = workspaceDay(generatedAt, timeZone);
  const first = from ?? dated[0]?.day ?? today;
  const latest = dated[dated.length - 1]?.day ?? first;
  const last = [to && to < today ? to : today, latest].sort()[1];
  const rowsByStart = new Map<string, ActivityCallVolumeTrendRow>();
  if (from || dated.length > 0) {
    for (const bucket of bucketsBetween(first, last, normalizedGrain)) {
      rowsByStart.set(bucket.start, {
        periodStart: from && bucket.start < from ? from : bucket.start,
        periodEnd: to && bucket.end > to ? to : bucket.end,
        ...counts(),
        byType: {},
      });
    }
  }

  for (const { activity, day } of dated) {
    const row = rowsByStart.get(bucketOf(day, normalizedGrain).start);
    if (!row) continue;
    const typeName = normalizeDimension(activity.typeName);
    const number = activity.count ?? 1;
    row.byType[typeName] = (row.byType[typeName] ?? 0) + number;
    for (const count of [row, totals]) {
      count.activities += number;
      if (activity.kind === "CALL") count.calls += number;
      else if (activity.kind === "DISPOSITION") count.dispositions += number;
      else if (activity.kind === "BOT_CALL") count.botCalls += number;
      if (activity.completedAt) count.completed += number;
      else if (activity.dueAt && new Date(activity.dueAt).getTime() < generatedAt.getTime()) count.overdue += number;
    }
  }

  return { reportKey: "activity_call_volume_trends", generatedAt: generatedAt.toISOString(), grain: normalizedGrain, totals, rows: [...rowsByStart.values()] };
}

export function calculateCommissionPayoutSummaryReport(
  ledgerEntries: any[],
  payouts: any[],
  invoices: any[],
  cycles: any[],
  partners: any[],
  partnerScoped: boolean,
  generatedAt: Date
): CommissionPayoutSummaryReport {
  const partnerById = new Map(partners.map((partner) => [partner.userId ?? partner.partnerId ?? partner.id, partner]));
  const rowsByPartner = new Map<string, CommissionPayoutPartnerRow>();

  const ensureRow = (partnerId: string) => {
    const partner = partnerById.get(partnerId);
    const user = partner?.user;
    const row = rowsByPartner.get(partnerId) ?? {
      partnerId,
      partnerName: partner?.legalBusinessName || user?.name || user?.email || partnerId,
      ledgerEntries: 0,
      earnedCommission: 0,
      correctionCredits: 0,
      correctionDebits: 0,
      netCommission: 0,
      draftPayout: 0,
      approvedPayout: 0,
      invoicedPayout: 0,
      paidPayout: 0,
      invoiceTotal: 0,
    };
    rowsByPartner.set(partnerId, row);
    return row;
  };

  for (const entry of ledgerEntries) {
    const row = ensureRow(entry.partnerId);
    const amount = Number(entry.commissionAmount ?? 0);
    row.ledgerEntries += 1;
    if (entry.entryType === "CORRECTION_DEBIT") {
      row.correctionDebits = addMoney(row.correctionDebits, amount);
      row.netCommission = addMoney(row.netCommission, -amount);
    } else if (entry.entryType === "CORRECTION_CREDIT") {
      row.correctionCredits = addMoney(row.correctionCredits, amount);
      row.netCommission = addMoney(row.netCommission, amount);
    } else {
      row.earnedCommission = addMoney(row.earnedCommission, amount);
      row.netCommission = addMoney(row.netCommission, amount);
    }
  }

  const payoutStatusCounts: Record<string, number> = {};
  for (const payout of payouts) {
    const row = ensureRow(payout.partnerId);
    const amount = Number(payout.totalCommissionAmount ?? 0);
    const status = String(payout.status ?? "UNKNOWN").toUpperCase();
    payoutStatusCounts[status] = (payoutStatusCounts[status] ?? 0) + 1;
    if (status === "DRAFT") row.draftPayout = addMoney(row.draftPayout, amount);
    else if (status === "APPROVED") row.approvedPayout = addMoney(row.approvedPayout, amount);
    else if (status === "INVOICED") row.invoicedPayout = addMoney(row.invoicedPayout, amount);
    else if (status === "PAID") row.paidPayout = addMoney(row.paidPayout, amount);
  }

  for (const invoice of invoices) {
    const row = ensureRow(invoice.partnerId);
    row.invoiceTotal = addMoney(row.invoiceTotal, Number(invoice.totalAmount ?? 0));
  }

  const rows = [...rowsByPartner.values()].sort(
    (a, b) => b.netCommission - a.netCommission || b.paidPayout - a.paidPayout || a.partnerName.localeCompare(b.partnerName)
  );

  return {
    reportKey: "commission_payout_summary",
    generatedAt: generatedAt.toISOString(),
    partnerScoped,
    totals: rows.reduce(
      (totals, row) => ({
        ledgerEntries: totals.ledgerEntries + row.ledgerEntries,
        earnedCommission: addMoney(totals.earnedCommission, row.earnedCommission),
        correctionCredits: addMoney(totals.correctionCredits, row.correctionCredits),
        correctionDebits: addMoney(totals.correctionDebits, row.correctionDebits),
        netCommission: addMoney(totals.netCommission, row.netCommission),
        draftPayout: addMoney(totals.draftPayout, row.draftPayout),
        approvedPayout: addMoney(totals.approvedPayout, row.approvedPayout),
        invoicedPayout: addMoney(totals.invoicedPayout, row.invoicedPayout),
        paidPayout: addMoney(totals.paidPayout, row.paidPayout),
        invoiceTotal: addMoney(totals.invoiceTotal, row.invoiceTotal),
      }),
      {
        ledgerEntries: 0,
        earnedCommission: 0,
        correctionCredits: 0,
        correctionDebits: 0,
        netCommission: 0,
        draftPayout: 0,
        approvedPayout: 0,
        invoicedPayout: 0,
        paidPayout: 0,
        invoiceTotal: 0,
      }
    ),
    payoutStatusCounts,
    recentCycles: cycles
      .slice()
      .sort((a, b) => new Date(b.startDate).getTime() - new Date(a.startDate).getTime())
      .slice(0, 5)
      .map((cycle) => ({
        id: cycle.id,
        cycleLabel: cycle.cycleLabel,
        startDate: cycle.startDate,
        // The last day that is part of it: the border itself is midnight after that day.
        endDate: cycle.endDate ? new Date(new Date(cycle.endDate).getTime() - 1).toISOString() : cycle.endDate,
        status: cycle.status,
      })),
    rows,
  };
}

export function calculateCohortReport(
  leads: any[],
  opportunities: any[],
  stageHistory: any[],
  opportunityTypes: any[],
  grain: "week" | "month",
  generatedAt: Date,
  dimension: CohortDimension = "CREATED_DATE",
  dimensionValueByLeadId?: Map<string, string>,
  timeZone = "UTC",
): CohortReport {
  const normalizedGrain = grain === "week" ? "week" : "month";
  const stageDefinitions = opportunityTypes
    .flatMap((type: any) => (type.stages ?? []).map((stage: any) => ({
      id: stage.id,
      name: stage.name,
      order: Number(stage.order ?? 0),
      typeId: type.id ?? null,
      typeName: type.name ?? null,
    })))
    .sort((a: any, b: any) => a.order - b.order || a.name.localeCompare(b.name));
  const stageById = new Map(stageDefinitions.map((stage: any) => [stage.id, stage]));
  const opportunitiesByLeadId = new Map<string, any[]>();
  const opportunityById = new Map(opportunities.map((opportunity) => [opportunity.id, opportunity]));

  for (const opportunity of opportunities) {
    if (!opportunity.leadId) continue;
    const existing = opportunitiesByLeadId.get(opportunity.leadId) ?? [];
    existing.push(opportunity);
    opportunitiesByLeadId.set(opportunity.leadId, existing);
  }

  const firstStageReachByLead = new Map<string, Map<string, Date>>();
  const recordStageReach = (leadId: string, stageId: string | null | undefined, reachedAt: string | null | undefined) => {
    if (!stageId || !stageById.has(stageId) || !reachedAt) return;
    const reachedDate = new Date(reachedAt);
    if (Number.isNaN(reachedDate.getTime())) return;
    const stageMap = firstStageReachByLead.get(leadId) ?? new Map<string, Date>();
    const existing = stageMap.get(stageId);
    if (!existing || reachedDate < existing) stageMap.set(stageId, reachedDate);
    firstStageReachByLead.set(leadId, stageMap);
  };

  for (const history of stageHistory) {
    const opportunity = opportunityById.get(history.opportunityId);
    if (!opportunity?.leadId) continue;
    recordStageReach(opportunity.leadId, history.toStageId, history.changedAt ?? opportunity.createdAt);
  }

  for (const opportunity of opportunities) {
    if (!opportunity.leadId) continue;
    recordStageReach(opportunity.leadId, opportunity.stageId, opportunity.updatedAt ?? opportunity.createdAt);
  }

  const cohorts = new Map<string, {
    start: string | null;
    end: string | null;
    label: string;
    leads: number;
    opportunities: number;
    stageLeadIds: Map<string, Set<string>>;
    daysToStage: Map<string, number[]>;
  }>();

  for (const lead of leads) {
    if (!lead.createdAt) continue;
    const createdAt = new Date(lead.createdAt);
    if (Number.isNaN(createdAt.getTime())) continue;

    let key: string;
    let label: string;
    let periodStart: string | null = null;
    let periodEnd: string | null = null;
    if (dimension === "CREATED_DATE") {
      const period = bucketOf(workspaceDay(createdAt, timeZone), normalizedGrain);
      key = period.start;
      label = key;
      periodStart = period.start;
      periodEnd = period.end;
    } else {
      key = dimensionValueByLeadId?.get(lead.id) ?? "Unknown";
      label = key;
    }

    const cohort = cohorts.get(key) ?? {
      start: periodStart,
      end: periodEnd,
      label,
      leads: 0,
      opportunities: 0,
      stageLeadIds: new Map(),
      daysToStage: new Map(),
    };
    cohort.leads += 1;
    cohort.opportunities += opportunitiesByLeadId.get(lead.id)?.length ?? 0;

    const reachedStages = firstStageReachByLead.get(lead.id) ?? new Map();
    for (const [stageId, reachedAt] of reachedStages.entries()) {
      const leadIds = cohort.stageLeadIds.get(stageId) ?? new Set<string>();
      leadIds.add(lead.id);
      cohort.stageLeadIds.set(stageId, leadIds);

      const days = (reachedAt.getTime() - createdAt.getTime()) / (24 * 60 * 60 * 1000);
      if (Number.isFinite(days) && days >= 0) {
        const values = cohort.daysToStage.get(stageId) ?? [];
        values.push(days);
        cohort.daysToStage.set(stageId, values);
      }
    }

    cohorts.set(key, cohort);
  }

  // Date cohorts sort chronologically (unchanged prior behavior); dimension cohorts (source/
  // campaign/score-band/owner) have no natural order, so they sort by lead count descending --
  // the most useful ordering for comparing segments.
  const sortedCohorts =
    dimension === "CREATED_DATE"
      ? [...cohorts.values()].sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""))
      : [...cohorts.values()].sort((a, b) => b.leads - a.leads);

  const rows = sortedCohorts.map((cohort) => ({
    cohortKey: cohort.start ?? cohort.label,
    cohortLabel: cohort.label,
    cohortStart: cohort.start,
    cohortEnd: cohort.end,
    leads: cohort.leads,
    opportunities: cohort.opportunities,
    stages: stageDefinitions.map((stage: any) => {
      const leadsReached = cohort.stageLeadIds.get(stage.id)?.size ?? 0;
      const days = cohort.daysToStage.get(stage.id) ?? [];
      return {
        stageId: stage.id,
        stageName: stage.name,
        opportunityTypeId: stage.typeId,
        opportunityTypeName: stage.typeName,
        order: stage.order,
        leadsReached,
        reachRate: cohort.leads > 0 ? leadsReached / cohort.leads : null,
        avgDaysFromEntry: days.length > 0 ? days.reduce((sum, value) => sum + value, 0) / days.length : null,
      };
    }),
  }));

  return {
    reportKey: "cohort_funnel_progression",
    generatedAt: generatedAt.toISOString(),
    dimension,
    availableDimensions: availableCohortDimensions(),
    grain: normalizedGrain,
    rows,
  };
}

export function calculateDataQualityReport(
  leads: any[],
  activities: any[],
  requiredFields: any[],
  customFieldValues: any[],
  staleDays: number,
  generatedAt: Date,
  context: {
    attributionTouches?: any[];
    slaBreachCount?: number;
    opportunities?: any[];
    opportunityTypes?: any[];
    // The records are read as stored (the checks count empty and shared values), so the names in
    // the samples follow the viewer's field rules here.
    leadNameHidden?: boolean;
    opportunityTitleHidden?: (opportunityTypeId: string | null) => boolean;
  } = {}
): DataQualityReport {
  const attributionTouches = context.attributionTouches ?? [];
  const slaBreachCount = context.slaBreachCount ?? 0;
  const opportunities = context.opportunities ?? [];
  const opportunityTypes = context.opportunityTypes ?? [];
  const normalizedStaleDays = Number.isFinite(staleDays) && staleDays > 0 ? staleDays : DEFAULT_STALE_DAYS;
  const staleCutoff = generatedAt.getTime() - normalizedStaleDays * 24 * 60 * 60 * 1000;
  const activitiesByLeadId = new Map<string, any[]>();

  for (const activity of activities) {
    if (!activity.leadId) continue;
    const existing = activitiesByLeadId.get(activity.leadId) ?? [];
    existing.push(activity);
    activitiesByLeadId.set(activity.leadId, existing);
  }

  const valuesByLeadAndField = new Map<string, Map<string, unknown>>();
  for (const value of customFieldValues) {
    const leadId = value.entityId ?? value.recordId;
    if (!leadId || !value.fieldDefinitionId) continue;
    const fieldMap = valuesByLeadAndField.get(leadId) ?? new Map<string, unknown>();
    fieldMap.set(value.fieldDefinitionId, value.value);
    valuesByLeadAndField.set(leadId, fieldMap);
  }

  const emailGroups = groupLeadsByNormalizedValue(leads, (lead) => normalizeEmail(lead.email));
  const phoneGroups = groupLeadsByNormalizedValue(leads, (lead) => normalizePhone(lead.phone));
  const duplicateEmailGroups = [...emailGroups.values()].filter((group) => group.length > 1);
  const duplicatePhoneGroups = [...phoneGroups.values()].filter((group) => group.length > 1);
  const duplicateLeadIds = new Set<string>();
  for (const group of [...duplicateEmailGroups, ...duplicatePhoneGroups]) {
    for (const lead of group) duplicateLeadIds.add(lead.id);
  }

  const staleLeadIds: string[] = [];
  const missingRequiredLeadIds = new Set<string>();
  const missingOwnerLeadIds: string[] = [];
  const missingEmailLeadIds: string[] = [];
  const missingPhoneLeadIds: string[] = [];

  for (const lead of leads) {
    const latestActivityAt = (activitiesByLeadId.get(lead.id) ?? [])
      .map((activity) => new Date(activity.createdAt).getTime())
      .filter((time) => Number.isFinite(time))
      .sort((a, b) => b - a)[0] ?? null;
    const updatedAt = lead.updatedAt ? new Date(lead.updatedAt).getTime() : null;
    const staleByActivity = latestActivityAt === null || latestActivityAt < staleCutoff;
    const staleByUpdate = updatedAt === null || updatedAt < staleCutoff;
    if (staleByActivity && staleByUpdate) staleLeadIds.push(lead.id);

    if (isBlank(lead.name)) missingRequiredLeadIds.add(lead.id);
    const leadValues = valuesByLeadAndField.get(lead.id) ?? new Map();
    for (const field of requiredFields) {
      if (isBlank(leadValues.get(field.id))) missingRequiredLeadIds.add(lead.id);
    }

    if (isBlank(lead.ownerId)) missingOwnerLeadIds.push(lead.id);
    if (isBlank(lead.email)) missingEmailLeadIds.push(lead.id);
    if (isBlank(lead.phone)) missingPhoneLeadIds.push(lead.id);
  }

  // A touch with medium/campaign set but no source is a broken-tracking-link symptom --
  // UTM semantics only make sense once a source is known (medium/campaign qualify *which*
  // source, they don't stand alone).
  const invalidUtmTouches = attributionTouches.filter((touch) => isBlank(touch.source) && (!isBlank(touch.medium) || !isBlank(touch.campaign)));
  const invalidUtmTouchIds = invalidUtmTouches.map((touch) => touch.id).filter(Boolean);

  // Deliberately fixed, not tenant-configurable in this pass (see checklist changelog):
  // an Opportunity past its type's first stage should have moved past "no amount estimated
  // yet" -- a reasonable default expectation for any pipeline, independent of the specific
  // stage names a tenant configured.
  const stageOrderById = new Map(opportunityTypes.flatMap((type: any) => (type.stages ?? []).map((stage: any) => [stage.id, stage.order])));
  const opportunitiesMissingStageRequiredFieldIds = opportunities
    .filter((opportunity) => {
      const stageOrder = stageOrderById.get(opportunity.stageId);
      return typeof stageOrder === "number" && stageOrder > 0 && isBlank(opportunity.amount);
    })
    .map((opportunity) => opportunity.id);

  const leadNames = new Map(leads.map((lead) => [lead.id, context.leadNameHidden ? null : lead.name ?? null]));
  const opportunityNames = new Map(opportunities.map((opportunity) => [opportunity.id, context.opportunityTitleHidden?.(opportunity.opportunityTypeId ?? null) ? null : opportunity.title ?? opportunity.name ?? null]));
  const issue = (type: string, label: string, count: number, ids: string[], records = ids.map((id) => ({ id, recordType: "LEAD" as "LEAD" | "OPPORTUNITY" }))): DataQualityIssue => ({
    type,
    label,
    count,
    sampleLeadIds: ids.slice(0, 10),
    sampleRecords: records.slice(0, 10).map((record) => ({ ...record, name: (record.recordType === "LEAD" ? leadNames : opportunityNames).get(record.id) ?? null })),
  });

  const issues: DataQualityIssue[] = [
    issue("duplicate_email", "Duplicate email groups", duplicateEmailGroups.length, duplicateEmailGroups.flat().map((lead) => lead.id)),
    issue("duplicate_phone", "Duplicate phone groups", duplicatePhoneGroups.length, duplicatePhoneGroups.flat().map((lead) => lead.id)),
    issue("stale_leads", `Stale leads (${normalizedStaleDays}+ days)`, staleLeadIds.length, staleLeadIds),
    issue("missing_required_fields", "Leads missing required fields", missingRequiredLeadIds.size, [...missingRequiredLeadIds]),
    issue("missing_owner", "Leads missing owner", missingOwnerLeadIds.length, missingOwnerLeadIds),
    issue("missing_email", "Leads missing email", missingEmailLeadIds.length, missingEmailLeadIds),
    issue("missing_phone", "Leads missing phone", missingPhoneLeadIds.length, missingPhoneLeadIds),
    issue("invalid_utm_combination", "Attribution touches with medium/campaign but no source", invalidUtmTouchIds.length, invalidUtmTouchIds,
      invalidUtmTouches.filter((touch) => touch.recordId).map((touch) => ({ id: touch.recordId, recordType: touch.recordType }))),
    issue("sla_breaches", "Open tasks in SLA breach", slaBreachCount, []),
    issue(
      "stage_required_fields",
      "Opportunities past first stage missing amount",
      opportunitiesMissingStageRequiredFieldIds.length,
      opportunitiesMissingStageRequiredFieldIds,
      opportunitiesMissingStageRequiredFieldIds.map((id) => ({ id, recordType: "OPPORTUNITY" })),
    ),
  ];

  return {
    reportKey: "data_quality",
    generatedAt: generatedAt.toISOString(),
    staleDays: normalizedStaleDays,
    staleDefinition: staleDefinition(normalizedStaleDays),
    totals: {
      totalLeads: leads.length,
      duplicateEmailGroups: duplicateEmailGroups.length,
      duplicatePhoneGroups: duplicatePhoneGroups.length,
      duplicateLeads: duplicateLeadIds.size,
      staleLeads: staleLeadIds.length,
      missingRequiredFieldLeads: missingRequiredLeadIds.size,
      missingOwner: missingOwnerLeadIds.length,
      missingEmail: missingEmailLeadIds.length,
      missingPhone: missingPhoneLeadIds.length,
      invalidUtmTouches: invalidUtmTouchIds.length,
      slaBreaches: slaBreachCount,
      opportunitiesMissingStageRequiredFields: opportunitiesMissingStageRequiredFieldIds.length,
    },
    issues,
  };
}

function reassignmentBucket(eventCount: number) {
  if (eventCount <= 1) {
    return {
      key: "never_or_initial_assignment",
      label: "Never reassigned",
      min: 0,
      max: 1,
    };
  }
  if (eventCount === 2) {
    return {
      key: "reassigned_once",
      label: "Reassigned once",
      min: 2,
      max: 2,
    };
  }
  return {
    key: "reassigned_multiple",
    label: "Reassigned multiple times",
    min: 3,
    max: null,
  };
}

function groupLeadsByNormalizedValue(leads: any[], getValue: (lead: any) => string | null) {
  const groups = new Map<string, any[]>();
  for (const lead of leads) {
    const value = getValue(lead);
    if (!value) continue;
    const existing = groups.get(value) ?? [];
    existing.push(lead);
    groups.set(value, existing);
  }
  return groups;
}

function normalizeEmail(value: unknown) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  return email.length > 0 ? email : null;
}

function normalizePhone(value: unknown) {
  return phoneKey(value);
}

function isBlank(value: unknown) {
  return value === null || value === undefined || (typeof value === "string" && value.trim().length === 0);
}

async function listTenantUsers(user: TenantUser) {
  if (!user.tenantId) return [];
  return pgQuery<any>(
    `select u.id, u.name, u.email, u."managerId", u."teamId"::text as "teamId", t.name as "teamName"
     from "User" u left join "Team" t on t.id::text = u."teamId"::text and t."tenantId"::text = u."tenantId"
     where u."tenantId" = $1`,
    [user.tenantId],
  );
}

// Every assignment is written twice, to AssignmentLog and to the audit log, and counting both made
// each one look like a reassignment. AssignmentLog is the record; an audit entry counts only where
// it has no partner there (older data).
const ASSIGNMENTS_SQL = `select "entityType", "entityId", "assignedToId", "assignedAt" from "AssignmentLog" where "tenantId" = $1
     union all
     select audit."entityType", audit."entityId", coalesce(audit.diff -> 'after' ->> 'ownerId', audit."userId"), audit."createdAt"
     from "AuditLog" audit
     where audit."tenantId" = $1 and audit.action = 'ASSIGN'
       and not exists (
         select 1 from "AssignmentLog" log
         where log."tenantId" = $1 and log."entityId" = audit."entityId"
           and log."assignedAt" between audit."createdAt" - interval '1 minute' and audit."createdAt" + interval '1 minute')`;

async function listAssignmentEventsForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS) {
  if (!user.tenantId) return [];
  const values: unknown[] = [user.tenantId];
  const dates = andWhere(values, await dateRangeWhere(user, filters, '"assignedAt"'));
  return reportRows<{ entityType: string; entityId: string; assignedToId: string; assignedAt: Date | string }>(
    `select * from (${ASSIGNMENTS_SQL}) assignments where true${dates}`,
    values,
  );
}

// How many times each lead was assigned, whenever that was; leads assigned once or never are left out.
async function listReassignedLeads(user: TenantUser) {
  if (!user.tenantId) return [];
  return reportRows<{ entityType: string; entityId: string; count: number }>(
    `select 'LEAD' as "entityType", "entityId", count(*)::int as count from (${ASSIGNMENTS_SQL}) assignments
     where upper("entityType") = 'LEAD' and "entityId" is not null group by "entityId" having count(*) > 1`,
    [user.tenantId],
  );
}

async function listCommissionPayoutSummaryInputs(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS) {
  if (!user.tenantId) {
    return { ledgerEntries: [], payouts: [], invoices: [], cycles: [], partners: [], partnerScoped: false };
  }

  const partnerScoped = isPartnerScopedUser(user);
  const partnerId = partnerScoped ? user.id : null;

  const partnerClause = partnerId ? ' and "partnerId" = $2' : "";
  const partnerValues = partnerId ? [user.tenantId, partnerId] : [user.tenantId];
  // Commission by the day it was earned, payouts by the day they were made, invoices by their date.
  const inRange = async (columns: string, table: string, dateColumn: string) => {
    const values: unknown[] = [...partnerValues];
    const dates = andWhere(values, await dateRangeWhere(user, filters, dateColumn));
    return pgQuery<any>(`select ${columns} from "${table}" where "tenantId" = $1${partnerClause}${dates}`, values);
  };
  const profileClause = partnerId ? ' and "userId" = $2' : "";
  const [ledgerEntries, payouts, invoices, cycles, partners] = await Promise.all([
    inRange('id, "partnerId", "entryType", "commissionAmount", "createdAt"', "CommissionLedger", '"createdAt"'),
    inRange('id, "partnerId", "totalCommissionAmount", status, "payoutCycleId", "invoiceId", "createdAt"', "Payout", '"createdAt"'),
    inRange('id, "partnerId", "payoutId", "totalAmount", "invoiceDate", "invoiceNumber"', "PartnerInvoice", '"invoiceDate"'),
    pgQuery<any>(
      `select id, "cycleLabel", "startDate", "endDate", status
       from "PayoutCycle"
       where "tenantId" = $1
       order by "startDate" desc
       limit 5`,
      [user.tenantId],
    ),
    pgQuery<any>(
      `select id, "userId", "legalBusinessName", status
       from "PartnerProfile"
       where "tenantId" = $1${profileClause}`,
      partnerId ? [user.tenantId, partnerId] : [user.tenantId],
    ),
  ]);
  const userIds = partners.map((partner: any) => partner.userId).filter(Boolean);
  const users = userIds.length > 0
    ? await pgQuery<any>('select id, name, email from "User" where id = any($1::text[])', [userIds])
    : [];
  const userById = new Map(users.map((tenantUser: any) => [tenantUser.id, tenantUser]));

  return {
    ledgerEntries,
    payouts,
    invoices,
    cycles,
    partners: partners.map((partner: any) => ({ ...partner, user: userById.get(partner.userId) ?? null })),
    partnerScoped,
  };
}

function isPartnerScopedUser(user: TenantUser) {
  const rolePermissions = typeof user.role === "object" && user.role ? (user.role as any).permissions : null;
  return Boolean((user as any).isPartner || rolePermissions?.isPartnerRole);
}

async function listOpportunityStageHistoryForTenant(user: TenantUser, opportunityIds: string[]) {
  if (!user.tenantId || opportunityIds.length === 0) return [];

  const rows: any[] = [];
  for (let index = 0; index < opportunityIds.length; index += 5000) {
    const changes = await pgQuery<any>(
      `select "opportunityId", "toStageId", "changedAt", reason
       from "OpportunityStageHistory"
       where "tenantId" = $1 and "opportunityId" = any($2::text[])`,
      [user.tenantId, opportunityIds.slice(index, index + 5000)],
    );
    for (const change of changes) rows.push(change);
    if (rows.length > REPORT_ROW_LIMIT * 2) throw new ReportTooLargeError(REPORT_ROW_LIMIT * 2);
  }
  return rows;
}

async function listRequiredLeadFieldsForTenant(user: TenantUser) {
  if (!user.tenantId) return [];

  const leadObject = await pgQueryOne<{ id: string }>(
    `select id from "ObjectDefinition" where "tenantId" = $1 and lower(name) = 'lead' limit 1`,
    [user.tenantId],
  );
  if (!leadObject) return [];

  return pgQuery(
    `select id, key, label
     from "FieldDefinition"
     where "tenantId" = $1
       and "objectId" = $2
       and "isRequired" = true
       and "isActive" = true
       and "isCustom" = true
       and "deletedAt" is null`,
    [user.tenantId, leadObject.id],
  );
}

// The leads' values of these custom fields.
async function listLeadCustomFieldValuesForTenant(user: TenantUser, fieldIds: string[]) {
  if (!user.tenantId) return [];
  const values: any[][] = [];
  for (const id of fieldIds) values.push(await listCustomFieldValuesForTenant(user.tenantId, id));
  return values.flat();
}

async function listCustomFieldValuesForTenant(tenantId: string, fieldDefinitionId?: string) {
  const attempts = [
    '"entityId", "fieldDefinitionId", value',
    '"recordId", "fieldDefinitionId", value',
    '"recordId", "fieldDefinitionId", "valueString", "valueJson", "valueNumber", "valueDate", "valueBoolean"',
  ];
  let lastError: any = null;

  for (const select of attempts) {
    const values: unknown[] = [tenantId];
    let filter = "";
    if (fieldDefinitionId) {
      values.push(fieldDefinitionId);
      filter = ` and "fieldDefinitionId" = $${values.length}`;
    }

    try {
      const rows = await pgQuery<any>(
        `select ${select} from "CustomFieldValue" where "tenantId" = $1${filter}`,
        values,
      );
      return rows.map((row: any) => ({
        ...row,
        entityId: row.entityId ?? null,
        recordId: row.recordId ?? null,
        value: normalizedCustomFieldValue(row),
      }));
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : "";
      if (!/column|does not exist/i.test(message)) throw error;
    }
  }

  throw lastError;
}

// --- Next-Best-Action Performance ---

export type NextBestActionPerformanceReport = {
  reportKey: "next_best_action_performance";
  generatedAt: string;
  totals: {
    totalRecommendations: number;
    totalResponded: number;
    acceptedCount: number;
    dismissedCount: number;
    notUsefulCount: number;
    snoozedCount: number;
    acceptedRate: number;
    // "Completion rate" -- of the ACCEPTED recommendations, how many had their spawned task
    // actually finished (status flips ACCEPTED -> COMPLETED via tasks-postgres.ts's completion
    // hook), as opposed to accepted-then-never-followed-through.
    completedCount: number;
    completionRate: number;
  };
  byActionType: Array<{ actionType: string; total: number; accepted: number; acceptedRate: number }>;
  byModule: Array<{ recordType: string; total: number; accepted: number; acceptedRate: number }>;
  byOwner: Array<{ ownerId: string; ownerName: string; total: number; accepted: number; acceptedRate: number }>;
  // "Model/rule performance" -- bucketed by the actual authored rule (ruleId), a finer
  // dimension than byActionType (multiple independent rules can share one actionType). There is
  // only one ranking MODEL today (the deterministic formula, optionally ml-service-adjusted --
  // see computeCandidateScore) so a model-vs-model comparison has nothing to compare against;
  // this is the real, buildable half of that sub-item.
  byRule: Array<{ ruleId: string; ruleName: string; total: number; accepted: number; acceptedRate: number }>;
  // Lead-only (Lead.source has no Opportunity equivalent) and Opportunity-only (stage is an
  // Opportunity concept) respectively -- unlike byActionType/byModule/byOwner, these two are
  // naturally partial breakdowns, not every recommendation has an applicable bucket.
  bySource: Array<{ source: string; total: number; accepted: number; acceptedRate: number }>;
  byStage: Array<{ stageName: string; total: number; accepted: number; acceptedRate: number }>;
  byTeam: Array<{ teamId: string; teamName: string; total: number; accepted: number; acceptedRate: number }>;
  // "Action fatigue" -- counts of candidates that scored eligible but were cut before ever
  // becoming a recommendation, broken down by why (channel fatigue / daily cap / cooldown /
  // already-pending / eligibility mismatch). Sourced from NextBestActionCandidate, a different
  // table than the rest of this report (every rule evaluation, not just what became a
  // recommendation) -- previously ungrouped and effectively invisible, since the channel-
  // fatigue/daily-cap filters didn't write a distinguishing reason until this pass.
  suppressionBreakdown: Array<{ reason: string; count: number }>;
  // "Conversion impact" / "response impact" -- a real, if simple, outcome correlation using
  // only data that already exists (no new schema): does the record carrying this
  // recommendation currently show a converted Lead / won Opportunity, split by whether the
  // recommendation was actually accepted (conversionImpact) vs whether the owner responded to
  // it at all, accept or not (responseImpact, PENDING/SNOOZED counted as "no response"). This is
  // a correlation at report-generation time, not a controlled before/after causal measurement --
  // stated as such in the report's own field names rather than implying more than it shows.
  conversionImpact: { accepted: { total: number; convertedOrWon: number; rate: number }; notAccepted: { total: number; convertedOrWon: number; rate: number } };
  responseImpact: { responded: { total: number; convertedOrWon: number; rate: number }; noResponse: { total: number; convertedOrWon: number; rate: number } };
};

export async function getNextBestActionPerformanceReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<NextBestActionPerformanceReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "next_best_action_performance");
  filters = usableReportFilters(user, "next_best_action_performance", filters);
  const period = reportPeriod(filters);
  const empty: WithPeriod<NextBestActionPerformanceReport> = {
    period,
    reportKey: "next_best_action_performance",
    generatedAt: new Date().toISOString(),
    totals: { totalRecommendations: 0, totalResponded: 0, acceptedCount: 0, dismissedCount: 0, notUsefulCount: 0, snoozedCount: 0, acceptedRate: 0, completedCount: 0, completionRate: 0 },
    byActionType: [],
    byModule: [],
    byOwner: [],
    byRule: [],
    bySource: [],
    byStage: [],
    byTeam: [],
    suppressionBreakdown: [],
    conversionImpact: { accepted: { total: 0, convertedOrWon: 0, rate: 0 }, notAccepted: { total: 0, convertedOrWon: 0, rate: 0 } },
    responseImpact: { responded: { total: 0, convertedOrWon: 0, rate: 0 }, noResponse: { total: 0, convertedOrWon: 0, rate: 0 } },
  };
  if (!user.tenantId) return empty;

  // Round-2 plan wave 3 (decision 1): recommendations on records the viewer can see (and, with the
  // owner/team filter, records with that owner); the date filter is when it was recommended. The
  // suppression breakdown is workspace-level, so only for all-access viewers without that filter.
  const workspaceWide = recordAccessLevel(user) === "ALL" && !filters.ownerIds && !filters.teamId;
  const recommendationValues: unknown[] = [user.tenantId];
  let recordCondition = "";
  if (!workspaceWide) {
    const recordFilters = { ...filters, from: null, to: null };
    const leads = await scopedRecordsSql(user, "lead", recordFilters, "id", { startIndex: recommendationValues.length });
    recommendationValues.push(...leads.values);
    const opportunities = await scopedRecordsSql(user, "opportunity", recordFilters, "id", { startIndex: recommendationValues.length });
    recommendationValues.push(...opportunities.values);
    recordCondition = ` and (("recordType" = 'LEAD' and "recordId" in (select id from (${leads.sql}) l)) or ("recordType" = 'OPPORTUNITY' and "recordId" in (select id from (${opportunities.sql}) o)))`;
  }
  const recommendationDates = andWhere(recommendationValues, await dateRangeWhere(user, filters, '"createdAt"'));
  const recommendations = await pgQuery<any>(
    `select "actionType", "recordType", "recordId", "ownerId", "ruleId", status from "NextBestActionRecommendation" where "tenantId" = $1${recordCondition}${recommendationDates}`,
    recommendationValues,
  );

  const suppressionValues: unknown[] = [user.tenantId];
  const suppressionDates = andWhere(suppressionValues, await dateRangeWhere(user, filters, '"createdAt"'));
  const suppressionRows = workspaceWide
    ? await pgQuery<{ suppressedReason: string; count: number }>(
        `select "suppressedReason", count(*)::int as count from "NextBestActionCandidate"
         where "tenantId" = $1 and "suppressedReason" is not null${suppressionDates}
         group by "suppressedReason"
         order by count desc`,
        suppressionValues,
      )
    : [];
  const suppressionBreakdown = suppressionRows.map((row) => ({ reason: row.suppressedReason, count: row.count }));

  if (!recommendations.length) return { ...empty, suppressionBreakdown };

  const ownerIds = [...new Set(recommendations.map((row) => row.ownerId).filter(Boolean))];
  const owners = ownerIds.length
    ? await pgQuery<any>('select id, name, email, "teamId" from "User" where "tenantId" = $1 and id = any($2::text[])', [user.tenantId, ownerIds])
    : [];
  const teamIds = [...new Set(owners.map((owner) => owner.teamId).filter(Boolean))];
  const teams = teamIds.length
    ? await pgQuery<any>('select id::text as id, name from "Team" where "tenantId" = $1 and id::text = any($2::text[])', [user.tenantId, teamIds])
    : [];

  const ruleIds = [...new Set(recommendations.map((row) => row.ruleId).filter(Boolean))];
  const rules = ruleIds.length
    ? await pgQuery<any>('select id, name from "NextBestActionRule" where "tenantId" = $1 and id = any($2::text[])', [user.tenantId, ruleIds])
    : [];

  const leadIds = [...new Set(recommendations.filter((row) => row.recordType === "LEAD").map((row) => row.recordId))];
  const leadSources = leadIds.length
    ? await pgQuery<any>('select id, source from "Lead" where "tenantId" = $1 and id = any($2::text[])', [user.tenantId, leadIds])
    : [];
  const leadStatuses = leadIds.length
    ? await pgQuery<any>('select id, status, crm_lead_status_category("tenantId", status) as "statusCategory" from "Lead" where "tenantId" = $1 and id = any($2::text[])', [user.tenantId, leadIds])
    : [];

  const opportunityIds = [...new Set(recommendations.filter((row) => row.recordType === "OPPORTUNITY").map((row) => row.recordId))];
  const opportunityStages = opportunityIds.length
    ? await pgQuery<any>(
        `select o.id, sd.name as "stageName" from "Opportunity" o
         left join "StageDefinition" sd on sd.id = o."stageId"
         where o."tenantId" = $1 and o.id = any($2::text[])`,
        [user.tenantId, opportunityIds],
      )
    : [];
  const opportunityWonFlags = opportunityIds.length
    ? await pgQuery<any>(
        `select o.id, sd."isWon" as "isWon" from "Opportunity" o
         left join "StageDefinition" sd on sd.id = o."stageId"
         where o."tenantId" = $1 and o.id = any($2::text[])`,
        [user.tenantId, opportunityIds],
      )
    : [];

  return {
    ...calculateNextBestActionPerformanceReport(recommendations, owners, new Date(), {
      teams,
      rules,
      leadSources,
      leadStatuses,
      opportunityStages,
      opportunityWonFlags,
      suppressionBreakdown,
    }),
    period,
  };
}

export function calculateNextBestActionPerformanceReport(
  recommendations: Array<{ actionType: string; recordType: string; recordId?: string; ownerId: string | null; ruleId?: string | null; status: string }>,
  owners: Array<{ id: string; name?: string | null; email?: string | null; teamId?: string | null }>,
  generatedAt: Date,
  context: {
    teams?: Array<{ id: string; name: string }>;
    rules?: Array<{ id: string; name: string }>;
    leadSources?: Array<{ id: string; source: string | null }>;
    leadStatuses?: Array<{ id: string; status: string | null; statusCategory?: string | null }>;
    opportunityStages?: Array<{ id: string; stageName: string | null }>;
    opportunityWonFlags?: Array<{ id: string; isWon: boolean | null }>;
    suppressionBreakdown?: Array<{ reason: string; count: number }>;
  } = {}
): NextBestActionPerformanceReport {
  const ownerById = new Map(owners.map((owner) => [owner.id, owner]));
  const teamNameById = new Map((context.teams ?? []).map((team) => [team.id, team.name]));
  const ruleNameById = new Map((context.rules ?? []).map((rule) => [rule.id, rule.name]));
  const sourceName = oneSpelling((context.leadSources ?? []).map((lead) => lead.source));
  const leadSourceById = new Map((context.leadSources ?? []).map((lead) => [lead.id, sourceName(lead.source)]));
  // "Converted" is the status category when known (tenant-configurable statuses), else the name.
  const leadConvertedById = new Map((context.leadStatuses ?? []).map((lead) => [lead.id, lead.statusCategory ? lead.statusCategory === "CONVERTED" : lead.status === "CONVERTED"]));
  const opportunityStageById = new Map((context.opportunityStages ?? []).map((opportunity) => [opportunity.id, opportunity.stageName]));
  const opportunityWonById = new Map((context.opportunityWonFlags ?? []).map((opportunity) => [opportunity.id, !!opportunity.isWon]));

  const totals = { totalRecommendations: 0, totalResponded: 0, acceptedCount: 0, dismissedCount: 0, notUsefulCount: 0, snoozedCount: 0, acceptedRate: 0, completedCount: 0, completionRate: 0 };
  const actionTypeMap = new Map<string, { total: number; accepted: number }>();
  const moduleMap = new Map<string, { total: number; accepted: number }>();
  const ownerMap = new Map<string, { total: number; accepted: number }>();
  const ruleMap = new Map<string, { total: number; accepted: number }>();
  const sourceMap = new Map<string, { total: number; accepted: number }>();
  const stageMap = new Map<string, { total: number; accepted: number }>();
  const teamMap = new Map<string, { total: number; accepted: number }>();

  const bump = (map: Map<string, { total: number; accepted: number }>, key: string, accepted: boolean) => {
    const bucket = map.get(key) ?? { total: 0, accepted: 0 };
    bucket.total += 1;
    if (accepted) bucket.accepted += 1;
    map.set(key, bucket);
  };

  // "Conversion impact" / "response impact" -- a correlation at report-generation time between
  // this recommendation's disposition and the record's CURRENT outcome, not a controlled
  // before/after measurement (no snapshot of the record's state at recommendation-time exists).
  const conversionImpact = { accepted: { total: 0, convertedOrWon: 0 }, notAccepted: { total: 0, convertedOrWon: 0 } };
  const responseImpact = { responded: { total: 0, convertedOrWon: 0 }, noResponse: { total: 0, convertedOrWon: 0 } };
  const isConvertedOrWon = (rec: { recordType: string; recordId?: string }) => {
    if (rec.recordType === "LEAD" && rec.recordId) return !!leadConvertedById.get(rec.recordId);
    if (rec.recordType === "OPPORTUNITY" && rec.recordId) return !!opportunityWonById.get(rec.recordId);
    return false;
  };

  for (const rec of recommendations) {
    const accepted = rec.status === "ACCEPTED" || rec.status === "COMPLETED";
    totals.totalRecommendations += 1;
    if (rec.status !== "PENDING") totals.totalResponded += 1;
    if (rec.status === "ACCEPTED" || rec.status === "COMPLETED") totals.acceptedCount += 1;
    if (rec.status === "DISMISSED") totals.dismissedCount += 1;
    if (rec.status === "NOT_USEFUL") totals.notUsefulCount += 1;
    if (rec.status === "SNOOZED") totals.snoozedCount += 1;
    if (rec.status === "COMPLETED") totals.completedCount += 1;

    bump(actionTypeMap, rec.actionType, accepted);
    bump(moduleMap, rec.recordType, accepted);
    if (rec.ownerId) bump(ownerMap, rec.ownerId, accepted);
    if (rec.ruleId) bump(ruleMap, rec.ruleId, accepted);

    if (rec.recordType === "LEAD" && rec.recordId) {
      const source = leadSourceById.get(rec.recordId);
      if (source) bump(sourceMap, source, accepted);
    }
    if (rec.recordType === "OPPORTUNITY" && rec.recordId) {
      const stageName = opportunityStageById.get(rec.recordId);
      if (stageName) bump(stageMap, stageName, accepted);
    }
    const teamId = rec.ownerId ? ownerById.get(rec.ownerId)?.teamId : null;
    if (teamId) bump(teamMap, teamId, accepted);

    const converted = isConvertedOrWon(rec);
    const bucket = accepted ? conversionImpact.accepted : conversionImpact.notAccepted;
    bucket.total += 1;
    if (converted) bucket.convertedOrWon += 1;

    const hasResponded = rec.status !== "PENDING" && rec.status !== "SNOOZED";
    const responseBucket = hasResponded ? responseImpact.responded : responseImpact.noResponse;
    responseBucket.total += 1;
    if (converted) responseBucket.convertedOrWon += 1;
  }

  totals.acceptedRate = totals.totalResponded > 0 ? Math.round((totals.acceptedCount / totals.totalResponded) * 1000) / 10 : 0;
  totals.completionRate = totals.acceptedCount > 0 ? Math.round((totals.completedCount / totals.acceptedCount) * 1000) / 10 : 0;

  const rate = (bucket: { total: number; accepted: number }) => (bucket.total > 0 ? Math.round((bucket.accepted / bucket.total) * 1000) / 10 : 0);
  const outcomeRate = (bucket: { total: number; convertedOrWon: number }) => (bucket.total > 0 ? Math.round((bucket.convertedOrWon / bucket.total) * 1000) / 10 : 0);

  return {
    reportKey: "next_best_action_performance",
    generatedAt: generatedAt.toISOString(),
    totals,
    byActionType: [...actionTypeMap.entries()]
      .map(([actionType, bucket]) => ({ actionType, total: bucket.total, accepted: bucket.accepted, acceptedRate: rate(bucket) }))
      .sort((a, b) => b.total - a.total),
    byModule: [...moduleMap.entries()]
      .map(([recordType, bucket]) => ({ recordType, total: bucket.total, accepted: bucket.accepted, acceptedRate: rate(bucket) }))
      .sort((a, b) => b.total - a.total),
    byOwner: [...ownerMap.entries()]
      .map(([ownerId, bucket]) => ({
        ownerId,
        ownerName: personName(ownerById.get(ownerId), ownerId),
        total: bucket.total,
        accepted: bucket.accepted,
        acceptedRate: rate(bucket),
      }))
      .sort((a, b) => b.total - a.total),
    byRule: [...ruleMap.entries()]
      .map(([ruleId, bucket]) => ({
        ruleId,
        ruleName: ruleNameById.get(ruleId) || ruleId,
        total: bucket.total,
        accepted: bucket.accepted,
        acceptedRate: rate(bucket),
      }))
      .sort((a, b) => b.total - a.total),
    bySource: [...sourceMap.entries()]
      .map(([source, bucket]) => ({ source, total: bucket.total, accepted: bucket.accepted, acceptedRate: rate(bucket) }))
      .sort((a, b) => b.total - a.total),
    byStage: [...stageMap.entries()]
      .map(([stageName, bucket]) => ({ stageName, total: bucket.total, accepted: bucket.accepted, acceptedRate: rate(bucket) }))
      .sort((a, b) => b.total - a.total),
    byTeam: [...teamMap.entries()]
      .map(([teamId, bucket]) => ({
        teamId,
        teamName: teamNameById.get(teamId) || teamId,
        total: bucket.total,
        accepted: bucket.accepted,
        acceptedRate: rate(bucket),
      }))
      .sort((a, b) => b.total - a.total),
    suppressionBreakdown: context.suppressionBreakdown ?? [],
    conversionImpact: {
      accepted: { total: conversionImpact.accepted.total, convertedOrWon: conversionImpact.accepted.convertedOrWon, rate: outcomeRate(conversionImpact.accepted) },
      notAccepted: { total: conversionImpact.notAccepted.total, convertedOrWon: conversionImpact.notAccepted.convertedOrWon, rate: outcomeRate(conversionImpact.notAccepted) },
    },
    responseImpact: {
      responded: { total: responseImpact.responded.total, convertedOrWon: responseImpact.responded.convertedOrWon, rate: outcomeRate(responseImpact.responded) },
      noResponse: { total: responseImpact.noResponse.total, convertedOrWon: responseImpact.noResponse.convertedOrWon, rate: outcomeRate(responseImpact.noResponse) },
    },
  };
}

// --- Marketing Journey Performance ---

export async function getJourneyPerformanceReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "journey_performance");
  const period = reportPeriod(filters, {});
  const empty = { reportKey: "journey_performance" as const, generatedAt: new Date().toISOString(), period, journeys: [] as any[] };
  if (!user.tenantId) return empty;

  const journeys = await pgQuery<any>(`select id, name, status from "MarketingJourney" where "tenantId" = $1`, [user.tenantId]);
  if (!journeys.length) return empty;

  const enrollments = await pgQuery<any>(
    `select "journeyId", status from "MarketingJourneyEnrollment" where "tenantId" = $1`,
    [user.tenantId],
  );
  const byJourney = new Map<string, { active: number; exited: number; converted: number; unsubscribed: number; failed: number; total: number }>();
  for (const row of enrollments) {
    const bucket = byJourney.get(row.journeyId) ?? { active: 0, exited: 0, converted: 0, unsubscribed: 0, failed: 0, total: 0 };
    bucket.total += 1;
    if (row.status === "ACTIVE") bucket.active += 1;
    if (row.status === "EXITED") bucket.exited += 1;
    if (row.status === "CONVERTED") bucket.converted += 1;
    if (row.status === "UNSUBSCRIBED") bucket.unsubscribed += 1;
    if (row.status === "FAILED") bucket.failed += 1;
    byJourney.set(row.journeyId, bucket);
  }

  return {
    reportKey: "journey_performance" as const,
    generatedAt: new Date().toISOString(),
    period,
    journeys: journeys.map((journey) => {
      const bucket = byJourney.get(journey.id) ?? { active: 0, exited: 0, converted: 0, unsubscribed: 0, failed: 0, total: 0 };
      return {
        journeyId: journey.id,
        journeyName: journey.name,
        status: journey.status,
        enrolled: bucket.total,
        active: bucket.active,
        exited: bucket.exited,
        converted: bucket.converted,
        unsubscribed: bucket.unsubscribed,
        conversionRate: bucket.total > 0 ? Math.round((bucket.converted / bucket.total) * 1000) / 10 : 0,
      };
    }),
  };
}

// --- Marketing Attribution Summary ---

// Gap checklist Module 8, item 13: 6 additional attribution models (LINEAR/U_SHAPED/W_SHAPED/
// TIME_DECAY/CAMPAIGN_SOURCE_OVERRIDE/CUSTOM_WEIGHTED) on top of the original FIRST_TOUCH/
// LAST_TOUCH pair -- see computeAttributionWeights in marketing-journeys.ts for the per-model
// weighting logic.
export async function getMarketingAttributionSummaryReportForTenant(
  user: TenantUser,
  model:
    | "FIRST_TOUCH"
    | "LAST_TOUCH"
    | "LINEAR"
    | "U_SHAPED"
    | "W_SHAPED"
    | "TIME_DECAY"
    | "CAMPAIGN_SOURCE_OVERRIDE"
    | "CUSTOM_WEIGHTED" = "FIRST_TOUCH",
  customWeights?: Record<string, number>,
  filters: ReportFilters = NO_REPORT_FILTERS,
) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "marketing_attribution_summary");
  const { getAttributionSummaryForTenant } = await import("@/lib/server/marketing-journeys");
  const summary = await getAttributionSummaryForTenant(user, model, customWeights);
  return { reportKey: "marketing_attribution_summary" as const, generatedAt: new Date().toISOString(), period: reportPeriod(filters, {}), ...summary };
}

// --- Attribution Explorer (gap checklist Module 17, item 13) ---
// Adds ROI (channel-level cost join), assisted-conversion detection, ordered touch-paths, and
// revenue influence on top of the plain per-source credit table above.
export async function getAttributionExplorerReportForTenant(
  user: TenantUser,
  model:
    | "FIRST_TOUCH"
    | "LAST_TOUCH"
    | "LINEAR"
    | "U_SHAPED"
    | "W_SHAPED"
    | "TIME_DECAY"
    | "CAMPAIGN_SOURCE_OVERRIDE"
    | "CUSTOM_WEIGHTED" = "LINEAR",
  customWeights?: Record<string, number>,
  filters: ReportFilters = NO_REPORT_FILTERS,
) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "attribution_explorer");
  const { getAttributionExplorerForTenant } = await import("@/lib/server/marketing-journeys");
  const explorer = await getAttributionExplorerForTenant(user, model, customWeights);
  // Spend and return are for admins and roles that see all records; the paths list single records.
  const showSpend = canSeeSpendFigures(user);
  const names = await visibleRecordNames(user, explorer.touchPaths);
  return {
    reportKey: "attribution_explorer" as const,
    period: reportPeriod(filters, {}),
    spendAvailable: showSpend && explorer.byJourney.some((row) => row.costBasis !== null),
    ...explorer,
    byJourney: showSpend ? explorer.byJourney : explorer.byJourney.map((row) => ({ ...row, costBasis: null, roi: null })),
    touchPaths: explorer.touchPaths
      .filter((path) => names.has(`${path.recordType}:${path.recordId}`))
      .map((path) => ({ ...path, recordName: names.get(`${path.recordType}:${path.recordId}`) ?? null })),
  };
}

// Names of the leads and opportunities in a list, only for records the viewer can open.
async function visibleRecordNames(user: TenantUser, records: Array<{ recordType: string; recordId: string }>) {
  const names = new Map<string, string | null>();
  for (const [type, kind, column] of [["LEAD", "lead", "name"], ["OPPORTUNITY", "opportunity", "title"]] as const) {
    const ids = [...new Set(records.filter((record) => record.recordType === type).map((record) => record.recordId))];
    if (!ids.length) continue;
    const scoped = await scopedRecordsSql(user, kind, NO_REPORT_FILTERS, `id, ${column} as name${kind === "lead" ? "" : `, "opportunityTypeId" as "typeId"`}`);
    const rows = await pgQuery<{ id: string; name: string | null; typeId?: string | null }>(`select * from (${scoped.sql}) record where id = any($${scoped.values.length + 1}::text[])`, [...scoped.values, ids]);
    for (const row of rows) names.set(`${type}:${row.id}`, isFieldHidden(user as any, kind === "lead" ? "leads" : "opportunities", column, row.typeId ?? null) ? null : row.name);
  }
  return names;
}

// --- Sender Reputation (gap checklist Module 8, item 19) ---
// CommunicationDeliveryEvent's `eventType` is free-text, provider-supplied (see the webhook
// route at /api/communications/webhooks/[channel]) with no fixed vocabulary in this codebase --
// bounce/complaint/unsubscribe signals are detected via pattern matching on that text rather
// than an exact-match enum, since different providers name these events differently.
export async function getSenderReputationReportForTenant(user: TenantUser, days = 30, filters: ReportFilters = NO_REPORT_FILTERS) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "sender_reputation");
  const timeZone = await getTenantTimeZone(user.tenantId);
  const window = dayKeysEndingToday(days, new Date(), timeZone);
  const period = reportPeriod(filters, {}, { from: window[0], to: window[window.length - 1] }, `This report always covers the last ${days} days.`);
  const empty = {
    reportKey: "sender_reputation" as const,
    generatedAt: new Date().toISOString(),
    windowDays: days,
    period,
    byChannel: [] as any[],
    topFailureReasons: [] as any[],
  };
  if (!user.tenantId) return empty;
  const since = startOfWorkspaceDay(window[0], timeZone).toISOString();

  const outboxStats = await pgQuery<any>(
    `select channel,
       count(*)::int as total,
       count(*) filter (where status = 'SENT')::int as sent,
       count(*) filter (where status = 'FAILED')::int as failed,
       count(*) filter (where status = 'SUPPRESSED')::int as suppressed,
       avg(extract(epoch from ("sentAt" - "createdAt"))) filter (where status = 'SENT' and "sentAt" is not null) as "avgLatencySeconds"
     from "CommunicationOutbox"
     where "tenantId" = $1 and "createdAt" >= $2
     group by channel`,
    [user.tenantId, since],
  );

  const eventStats = await pgQuery<any>(
    `select o.channel,
       count(*) filter (where e."eventType" ilike '%bounce%')::int as bounced,
       count(*) filter (where e."eventType" ilike '%complain%' or e."eventType" ilike '%spam%')::int as complained,
       count(*) filter (where e."eventType" ilike '%unsub%' or e."eventType" ilike '%opt%out%')::int as unsubscribed
     from "CommunicationDeliveryEvent" e
     join "CommunicationOutbox" o on o.id = e."outboxId"
     where e."tenantId" = $1 and e."occurredAt" >= $2
     group by o.channel`,
    [user.tenantId, since],
  );
  const eventsByChannel = new Map(eventStats.map((row: any) => [row.channel, row]));

  const topFailureReasons = await pgQuery<any>(
    `select channel, error, count(*)::int as count
     from "CommunicationOutbox"
     where "tenantId" = $1 and "createdAt" >= $2 and status = 'FAILED' and error is not null
     group by channel, error
     order by count desc
     limit 15`,
    [user.tenantId, since],
  );

  return {
    reportKey: "sender_reputation" as const,
    generatedAt: new Date().toISOString(),
    windowDays: days,
    period,
    byChannel: outboxStats.map((row: any) => {
      const events = eventsByChannel.get(row.channel) ?? { bounced: 0, complained: 0, unsubscribed: 0 };
      const sent = Number(row.sent ?? 0);
      return {
        channel: row.channel,
        total: Number(row.total ?? 0),
        sent,
        failed: Number(row.failed ?? 0),
        suppressed: Number(row.suppressed ?? 0),
        avgDeliveryLatencySeconds: row.avgLatencySeconds ? Math.round(Number(row.avgLatencySeconds)) : null,
        bounced: Number(events.bounced ?? 0),
        complained: Number(events.complained ?? 0),
        unsubscribed: Number(events.unsubscribed ?? 0),
        bounceRate: sent > 0 ? Math.round((Number(events.bounced ?? 0) / sent) * 10000) / 100 : 0,
        complaintRate: sent > 0 ? Math.round((Number(events.complained ?? 0) / sent) * 10000) / 100 : 0,
      };
    }),
    topFailureReasons: topFailureReasons.map((row: any) => ({ channel: row.channel, reason: hideContactsInText(user as any, row.error), count: row.count })),
  };
}

// --- Campaign ROI (gap checklist Module 8, item 15) ---
// Cost-per-send/click/reply and ROI, sourced from MarketingCostEntry + attribution touches.
// Deliberately NOT payout/commission-integrated -- revenue is Opportunity.amount for won deals
// attributed to a journey, not a downstream commission calculation (see marketing-cost.ts).
export async function getCampaignRoiReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "campaign_roi");
  const period = reportPeriod(filters, {});
  if (!user.tenantId) return { reportKey: "campaign_roi" as const, generatedAt: new Date().toISOString(), period, spendAvailable: false, journeys: [] as any[] };
  const { getScopeCostSummary } = await import("@/lib/server/marketing-cost");

  const journeys = await pgQuery<any>(`select id, name, status from "MarketingJourney" where "tenantId" = $1 order by "createdAt" desc`, [
    user.tenantId,
  ]);
  const rows: any[] = [];
  for (const journey of journeys) {
    const cost = await getScopeCostSummary(user, "JOURNEY", journey.id);
    rows.push({ journeyId: journey.id, journeyName: journey.name, status: journey.status, ...cost });
  }
  // Nobody entered what was spent: no spend, cost or return columns rather than columns of blanks.
  const spendAvailable = rows.some((row) => Number(row.actualSpend) > 0 || Number(row.plannedBudget) > 0);
  if (!spendAvailable) for (const row of rows) for (const key of ["actualSpend", "plannedBudget", "costBasis", "costPerSend", "roi"]) delete row[key];
  return { reportKey: "campaign_roi" as const, generatedAt: new Date().toISOString(), period, spendAvailable, journeys: rows };
}

// --- Call results ---
// Answer rate, talk time and each person's calls, from the call log. What counts as connected is
// decided in reports/calls/definitions.ts, for this report and the counsellor reports alike.
// Voice bot calls are left out and given on their own.

export type TelephonyCallPerformanceReport = {
  reportKey: "telephony_call_performance";
  generatedAt: string;
  totals: {
    totalCalls: number;
    inbound: number;
    outbound: number;
    answered: number; // connected: answered, with some talk time
    goodConversations: number;
    noTalkTime: number; // answered, but nobody spoke
    missed: number;
    failed: number;
    voicemail: number;
    inProgressOrUnknown: number;
    botCalls: number; // not in totalCalls or any other figure here
    answerRate: number; // connected out of the calls that have ended
    avgDurationSeconds: number;
    totalTalkTimeSeconds: number;
  };
  goodConversationSeconds: number;
  talkTimeOnly: boolean; // every connected call's length is known to leave ringing out
  byAgent: Array<{ agentId: string | null; agentName: string; totalCalls: number; answered: number; goodConversations: number; answerRate: number; avgDurationSeconds: number; talkSeconds: number }>;
  byStatus: Array<{ status: string; count: number }>;
  byProvider: Array<{ provider: string; count: number }>;
};

export function calculateTelephonyCallPerformanceReport(
  callLogs: any[],
  users: any[],
  generatedAt: Date,
  options: { botCalls?: number; goodConversationSeconds?: number } = {},
): TelephonyCallPerformanceReport {
  const userNameById = new Map(users.map((user) => [user.id, personName(user, "Unknown")]));
  const goodSeconds = options.goodConversationSeconds ?? DEFAULT_GOOD_CONVERSATION_SECONDS;
  const results = { CONNECTED: 0, NO_TALK_TIME: 0, MISSED: 0, FAILED: 0, VOICEMAIL: 0, IN_PROGRESS: 0 };
  let [inbound, finished, good, talkSeconds] = [0, 0, 0, 0];
  const statusCounts = new Map<string, number>();
  const providerCounts = new Map<string, number>();
  const people = new Map<string, { agentId: string | null; totalCalls: number; finished: number; answered: number; good: number; talkSeconds: number }>();

  for (const log of callLogs) {
    const status = String(log.status ?? "unknown");
    statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
    const provider = String(log.provider ?? "unknown");
    providerCounts.set(provider, (providerCounts.get(provider) ?? 0) + 1);
    if (String(log.direction ?? "").toUpperCase() === "INBOUND") inbound += 1;

    const result = callResult(log);
    results[result] += 1;
    const person = people.get(log.agentId ?? "") ?? { agentId: log.agentId ?? null, totalCalls: 0, finished: 0, answered: 0, good: 0, talkSeconds: 0 };
    people.set(log.agentId ?? "", person);
    person.totalCalls += 1;
    if (isFinishedCall(log)) { finished += 1; person.finished += 1; }
    if (result !== "CONNECTED") continue;
    const seconds = callSeconds(log);
    talkSeconds += seconds;
    person.answered += 1;
    person.talkSeconds += seconds;
    if (seconds >= goodSeconds) { good += 1; person.good += 1; }
  }

  const rate = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);
  const mean = (seconds: number, calls: number) => (calls > 0 ? Math.round(seconds / calls) : 0);
  return {
    reportKey: "telephony_call_performance",
    generatedAt: generatedAt.toISOString(),
    totals: {
      totalCalls: callLogs.length,
      inbound,
      outbound: callLogs.length - inbound,
      answered: results.CONNECTED,
      goodConversations: good,
      noTalkTime: results.NO_TALK_TIME,
      missed: results.MISSED,
      failed: results.FAILED,
      voicemail: results.VOICEMAIL,
      inProgressOrUnknown: results.IN_PROGRESS,
      botCalls: options.botCalls ?? 0,
      answerRate: rate(results.CONNECTED, finished),
      avgDurationSeconds: mean(talkSeconds, results.CONNECTED),
      totalTalkTimeSeconds: talkSeconds,
    },
    goodConversationSeconds: goodSeconds,
    talkTimeOnly: isTalkTimeOnly([...new Set(callLogs.filter((log) => callResult(log) === "CONNECTED").map((log) => log.provider))]),
    byAgent: [...people.values()]
      .map((person) => ({
        agentId: person.agentId,
        agentName: person.agentId ? (userNameById.get(person.agentId) ?? "Unknown") : "Unassigned",
        totalCalls: person.totalCalls,
        answered: person.answered,
        goodConversations: person.good,
        answerRate: rate(person.answered, person.finished),
        avgDurationSeconds: mean(person.talkSeconds, person.answered),
        talkSeconds: person.talkSeconds,
      }))
      .sort((a, b) => b.totalCalls - a.totalCalls),
    byStatus: [...statusCounts.entries()].map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count),
    byProvider: [...providerCounts.entries()].map(([provider, count]) => ({ provider, count })).sort((a, b) => b.count - a.count),
  };
}

export async function getTelephonyCallPerformanceReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<TelephonyCallPerformanceReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "telephony_call_performance");
  const period = reportPeriod(filters);
  if (!user.tenantId) return { ...calculateTelephonyCallPerformanceReport([], [], new Date()), period };
  await assertTenantModule(user, "TELEPHONY");
  const [calls, users] = await Promise.all([
    // Every call in range the viewer may count; the owner and team filters match the agent.
    loadCallRows(user, filters),
    pgQuery<{ id: string; name: string | null; email: string | null }>(
      `select id, name, email from "User" where "tenantId" = $1`,
      [user.tenantId],
    ),
  ]);
  return { ...calculateTelephonyCallPerformanceReport(calls.rows, users, new Date(), calls), period };
}

function normalizedCustomFieldValue(row: any) {
  if (row.value !== undefined) return row.value;
  if (row.valueString !== undefined && row.valueString !== null) return row.valueString;
  if (row.valueNumber !== undefined && row.valueNumber !== null) return row.valueNumber;
  if (row.valueDate !== undefined && row.valueDate !== null) return row.valueDate;
  if (row.valueBoolean !== undefined && row.valueBoolean !== null) return row.valueBoolean;
  if (row.valueJson !== undefined && row.valueJson !== null) {
    return typeof row.valueJson === "object" && "value" in row.valueJson ? row.valueJson.value : row.valueJson;
  }
  return null;
}

// ─── Case analytics (gap checklist Module 11, item 16) ────────────────────────────────────
// Flat fetch + JS-side bucketing, matching this file's own established convention (see
// calculateSlaResponseBreachReport/calculateTaskSlaPerformanceReport above) rather than a SQL
// group-by/join report.

export type CaseAnalyticsReport = {
  reportKey: "case_analytics";
  generatedAt: string;
  totals: {
    totalCases: number;
    openCases: number;
    firstResponseMet: number;
    firstResponseBreached: number;
    resolutionMet: number;
    resolutionBreached: number;
    reopenRate: number;
    escalationRate: number;
    avgCsatScore: number | null;
    csatResponseCount: number;
  };
  byChannel: Array<{ channel: string; count: number }>;
  byType: Array<{ typeId: string | null; typeName: string; count: number }>;
  byPriority: Array<{ priorityId: string | null; priorityName: string; count: number }>;
  byStatus: Array<{ statusId: string | null; statusName: string; count: number }>;
  backlogAging: Array<{ bucket: "0-1d" | "1-3d" | "3-7d" | "7d+"; count: number }>;
  byQueue: Array<{ queueId: string | null; queueName: string; open: number; avgAgeDays: number | null }>;
  byOwner: Array<{ ownerId: string; ownerName: string | null; resolved: number; open: number }>;
  trendByWeek: Array<{ weekStart: string; created: number; resolved: number }>;
  // The newest customer answers (score and comment); only in the live report, never in the saved copy.
  ratings?: Array<{ caseId: string; caseNumber: number; subject: string; score: number; comment: string | null; respondedAt: string }>;
};

export const CASE_RATINGS_SHOWN = 100;

export function calculateCaseAnalyticsReport(
  cases: any[],
  inboundChannelByCaseId: Map<string, string>,
  surveyResponses: any[],
  users: Array<{ id: string; name: string | null }>,
  generatedAt: Date,
  // Names of case types, priorities, statuses and queues, all by id.
  nameById: Map<string, string> = new Map(),
  timeZone = "UTC",
): CaseAnalyticsReport {
  const nameOf = (id: string | null, none: string) => (id ? nameById.get(id) ?? "Deleted" : none);
  const userNameById = new Map(users.map((user) => [user.id, user.name]));
  const totals = {
    totalCases: cases.length,
    openCases: 0,
    firstResponseMet: 0,
    firstResponseBreached: 0,
    resolutionMet: 0,
    resolutionBreached: 0,
    reopenRate: 0,
    escalationRate: 0,
    avgCsatScore: null as number | null,
    csatResponseCount: 0,
  };

  const byChannel = new Map<string, number>();
  const byType = new Map<string | null, number>();
  const byPriority = new Map<string | null, number>();
  const byStatus = new Map<string | null, number>();
  const backlogBuckets = { "0-1d": 0, "1-3d": 0, "3-7d": 0, "7d+": 0 };
  const queueStats = new Map<string | null, { open: number; ageDaysSum: number }>();
  const ownerStats = new Map<string, { resolved: number; open: number }>();
  const weekStats = new Map<string, { created: number; resolved: number }>();
  const weekOf = (value: Date | string) => bucketOf(workspaceDay(value, timeZone), "week").start;

  let reopened = 0;
  let escalated = 0;

  for (const caseRow of cases) {
    const isClosed = !!caseRow.closedAt;
    if (!isClosed) totals.openCases += 1;

    byChannel.set(inboundChannelByCaseId.get(caseRow.id) ?? "MANUAL", (byChannel.get(inboundChannelByCaseId.get(caseRow.id) ?? "MANUAL") ?? 0) + 1);
    byType.set(caseRow.typeId ?? null, (byType.get(caseRow.typeId ?? null) ?? 0) + 1);
    byPriority.set(caseRow.priorityId ?? null, (byPriority.get(caseRow.priorityId ?? null) ?? 0) + 1);
    byStatus.set(caseRow.statusId ?? null, (byStatus.get(caseRow.statusId ?? null) ?? 0) + 1);

    if (caseRow.firstResponseDueAt) {
      const met = caseRow.firstRespondedAt ? new Date(caseRow.firstRespondedAt) <= new Date(caseRow.firstResponseDueAt) : new Date(caseRow.firstResponseDueAt) > generatedAt;
      if (met) totals.firstResponseMet += 1;
      else totals.firstResponseBreached += 1;
    }
    if (caseRow.resolutionDueAt) {
      const met = caseRow.resolvedAt ? new Date(caseRow.resolvedAt) <= new Date(caseRow.resolutionDueAt) : new Date(caseRow.resolutionDueAt) > generatedAt;
      if (met) totals.resolutionMet += 1;
      else totals.resolutionBreached += 1;
    }

    if (Number(caseRow.reopenedCount) > 0) reopened += 1;
    if (caseRow.escalatedAt) escalated += 1;

    if (!isClosed) {
      const ageDays = (generatedAt.getTime() - new Date(caseRow.createdAt).getTime()) / 86_400_000;
      if (ageDays <= 1) backlogBuckets["0-1d"] += 1;
      else if (ageDays <= 3) backlogBuckets["1-3d"] += 1;
      else if (ageDays <= 7) backlogBuckets["3-7d"] += 1;
      else backlogBuckets["7d+"] += 1;

      const queueEntry = queueStats.get(caseRow.queueId ?? null) ?? { open: 0, ageDaysSum: 0 };
      queueEntry.open += 1;
      queueEntry.ageDaysSum += ageDays;
      queueStats.set(caseRow.queueId ?? null, queueEntry);
    }

    if (caseRow.ownerId) {
      const ownerEntry = ownerStats.get(caseRow.ownerId) ?? { resolved: 0, open: 0 };
      if (isClosed) ownerEntry.resolved += 1;
      else ownerEntry.open += 1;
      ownerStats.set(caseRow.ownerId, ownerEntry);
    }

    const createdWeek = weekOf(caseRow.createdAt);
    const createdEntry = weekStats.get(createdWeek) ?? { created: 0, resolved: 0 };
    createdEntry.created += 1;
    weekStats.set(createdWeek, createdEntry);
    if (caseRow.resolvedAt) {
      const resolvedWeek = weekOf(caseRow.resolvedAt);
      const resolvedEntry = weekStats.get(resolvedWeek) ?? { created: 0, resolved: 0 };
      resolvedEntry.resolved += 1;
      weekStats.set(resolvedWeek, resolvedEntry);
    }
  }

  // Weeks with nothing created or resolved are part of the trend too.
  const weeks = [...weekStats.keys()].sort();
  if (weeks.length) for (const week of bucketsBetween(weeks[0], weeks[weeks.length - 1], "week")) if (!weekStats.has(week.start)) weekStats.set(week.start, { created: 0, resolved: 0 });

  totals.reopenRate = cases.length > 0 ? reopened / cases.length : 0;
  totals.escalationRate = cases.length > 0 ? escalated / cases.length : 0;

  const respondedSurveys = surveyResponses.filter((row) => row.respondedAt && typeof row.score === "number");
  totals.csatResponseCount = respondedSurveys.length;
  totals.avgCsatScore = respondedSurveys.length > 0 ? respondedSurveys.reduce((sum, row) => sum + Number(row.score), 0) / respondedSurveys.length : null;

  return {
    reportKey: "case_analytics",
    generatedAt: generatedAt.toISOString(),
    totals,
    byChannel: [...byChannel.entries()].map(([channel, count]) => ({ channel, count })),
    byType: [...byType.entries()].map(([typeId, count]) => ({ typeId, typeName: nameOf(typeId, "No type"), count })),
    byPriority: [...byPriority.entries()].map(([priorityId, count]) => ({ priorityId, priorityName: nameOf(priorityId, "No priority"), count })),
    byStatus: [...byStatus.entries()].map(([statusId, count]) => ({ statusId, statusName: nameOf(statusId, "No status"), count })),
    backlogAging: (Object.entries(backlogBuckets) as Array<[keyof typeof backlogBuckets, number]>).map(([bucket, count]) => ({ bucket, count })),
    byQueue: [...queueStats.entries()].map(([queueId, stats]) => ({ queueId, queueName: nameOf(queueId, "No queue"), open: stats.open, avgAgeDays: stats.open > 0 ? stats.ageDaysSum / stats.open : null })),
    byOwner: [...ownerStats.entries()].map(([ownerId, stats]) => ({ ownerId, ownerName: userNameById.get(ownerId) ?? null, resolved: stats.resolved, open: stats.open })),
    trendByWeek: [...weekStats.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([weekStart, stats]) => ({ weekStart, ...stats })),
  };
}

export async function getCaseAnalyticsReportForTenant(user: TenantUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<WithPeriod<CaseAnalyticsReport>> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "case_analytics");
  const period = reportPeriod(filters);
  if (!user.tenantId) return { ...calculateCaseAnalyticsReport([], new Map(), [], [], new Date()), period };

  const [cases, inboundMessages, surveyResponses, users, names, timeZone] = await Promise.all([
    // Every case in range that the viewer can open (case-access.ts).
    scopedRecordsSql(
      user,
      "case",
      filters,
      `id, "caseNumber", subject, "typeId", "priorityId", "statusId", "queueId", "ownerId", "firstResponseDueAt", "firstRespondedAt",
       "resolutionDueAt", "resolvedAt", "closedAt", "reopenedCount", "escalatedAt", "createdAt"`,
    ).then((cases) => pgQuery<any>(cases.sql, cases.values)),
    pgQuery<{ caseId: string; channel: string }>(
      `select distinct on ("caseId") "caseId", channel from "CaseInboundMessage" where "tenantId" = $1 and "caseId" is not null order by "caseId", "createdAt" asc`,
      [user.tenantId],
    ),
    pgQuery<any>(`select "caseId", score, comment, "respondedAt" from "CaseSurveyResponse" where "tenantId" = $1`, [user.tenantId]),
    pgQuery<{ id: string; name: string | null }>(`select id, name from "User" where "tenantId" = $1`, [user.tenantId]),
    pgQuery<{ id: string; name: string }>(
      ["CaseType", "CasePriority", "CaseStatus", "CaseQueue"].map((table) => `select id::text as id, name from "${table}" where "tenantId" = $1`).join(" union all "),
      [user.tenantId],
    ),
    getTenantTimeZone(user.tenantId),
  ]);

  const counted = new Map<string, any>(cases.map((row) => [row.id, row]));
  const answered = surveyResponses.filter((row) => counted.has(row.caseId) && row.respondedAt && typeof row.score === "number")
    .sort((a, b) => new Date(b.respondedAt).getTime() - new Date(a.respondedAt).getTime());
  const inboundChannelByCaseId = new Map(inboundMessages.map((row) => [row.caseId, row.channel]));
  return {
    ...calculateCaseAnalyticsReport(
      cases, inboundChannelByCaseId, surveyResponses.filter((row) => counted.has(row.caseId)), users, new Date(),
      new Map(names.map((row) => [row.id, row.name])), timeZone,
    ),
    ratings: hideContactsInValue(user as any, answered.slice(0, CASE_RATINGS_SHOWN).map((row) => {
      const source = counted.get(row.caseId);
      return { caseId: row.caseId, caseNumber: source.caseNumber, subject: source.subject, score: row.score, comment: row.comment, respondedAt: new Date(row.respondedAt).toISOString() };
    })),
    period,
  };
}

// Worker job (checklist item 20's "case analytics rollups") -- refreshes the single-row-per-
// tenant CaseAnalyticsSnapshot cache every run; getCaseAnalyticsReportForTenant itself always
// computes live (matching this file's existing on-demand convention), the snapshot exists
// purely as a cheap, pre-computed fallback for a dashboard that wants to avoid a live
// recomputation on every page load.
// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job, discovers every
// tenant with at least one case across the whole platform at once.
//
// Fairness fix (2026-09-29): this used to take `limit` tenants with cases in no particular order
// on every tick, so the same tenants were refreshed every minute and the rest never were, and a
// tenant with reporting off threw and ended the run. Now: ACTIVE tenants with cases, reporting and
// Service Desk on, whose snapshot is missing or older than CASE_SNAPSHOT_REFRESH_MINUTES, oldest
// first; a failing tenant is logged and skipped.
export const CASE_SNAPSHOT_REFRESH_MINUTES = 15;
export async function refreshCaseAnalyticsSnapshots(limit = 50) {
  const tenants = await pgQueryAsSystem<{ id: string }>(
    `select t.id from "Tenant" t
     left join "CaseAnalyticsSnapshot" snap on snap."tenantId" = t.id
     where t.status = 'ACTIVE' and ${REPORTING_ENABLED_SQL} and ${moduleOnSql("SERVICE_DESK")}
       and exists (select 1 from "Case" c where c."tenantId" = t.id)
       and (snap."generatedAt" is null or snap."generatedAt" < now() - interval '${CASE_SNAPSHOT_REFRESH_MINUTES} minutes')
     order by snap."generatedAt" asc nulls first, t.id
     limit $1`,
    [limit],
  );
  let refreshed = 0;
  let failed = 0;
  for (const tenant of tenants) {
    let report: CaseAnalyticsReport;
    try {
      const { ratings: _ratings, ...saved } = await getCaseAnalyticsReportForTenant({ id: "system", tenantId: tenant.id } as TenantUser);
      report = saved;
    } catch (error) {
      console.error(`[case-analytics] snapshot refresh failed for tenant ${tenant.id}`, redactForLog(error));
      failed += 1;
      continue;
    }
    await pgExecuteAsSystem(
      `insert into "CaseAnalyticsSnapshot" ("tenantId", "generatedAt", payload) values ($1,$2,$3)
       on conflict ("tenantId") do update set "generatedAt" = excluded."generatedAt", payload = excluded.payload`,
      [tenant.id, report.generatedAt, report],
    );
    refreshed += 1;
  }
  return { refreshed, failed };
}

// The saved copy covers every case in the workspace, so only people who can open them all get it.
export async function getCaseAnalyticsSnapshotForTenant(user: TenantUser) {
  if (!user.tenantId) return null;
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "case_analytics");
  if (!canOpenEveryCase(user)) return null;
  return pgQueryOne<{ tenantId: string; generatedAt: string; payload: CaseAnalyticsReport }>(
    `select "tenantId", "generatedAt", payload from "CaseAnalyticsSnapshot" where "tenantId" = $1`,
    [user.tenantId],
  );
}
