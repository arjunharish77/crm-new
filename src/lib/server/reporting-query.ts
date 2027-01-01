import { addMoney } from "@/lib/money-sum";
import { canUseModule } from "@/lib/module-access";
import { deniedTypeIds } from "@/lib/template-actions";
import { query, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { datasetName, datasetStatus } from "@/lib/report-datasets";
import { reportViewConditions } from "@/lib/report-view-source";
import { buildWhere as buildActivityWhere } from "@/lib/repositories/activities-postgres";
import { buildLeadWhere } from "@/lib/repositories/leads-postgres";
import { buildWhere as buildOpportunityWhere } from "@/lib/repositories/opportunities-postgres";
import { normalizePhoneConditionValues } from "@/lib/phone-filters";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { maskFieldsForUser } from "@/lib/server/field-permissions";
import { buildCaseWhere } from "@/lib/server/case-access";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { canSeePayoutFigures, isSystemReportCaller } from "@/lib/server/reports/access";
import { visiblePeople } from "@/lib/server/reports/people";
import { reportFilterWhere, type ReportFilters } from "@/lib/server/report-scope";
import { isModelScoringEnabled } from "@/lib/server/platform-modules";
import { hideContactsInText, hideContactsInValue, isFieldHidden, maskCaseForUser, maskLinkedActivity, visibleAddress } from "@/lib/server/record-privacy";
import { targetResults } from "@/lib/server/targets/progress";
import { aboutClosedLead, withoutClosedNumbers } from "@/lib/server/closed-numbers";
import { heldMessageSql, readableNotesSql, TEXT_LEFT_OUT_SQL } from "@/lib/server/merged-fields";
import { hidePhoneColumnsFor } from "@/lib/server/field-permissions";
import { assertFiltersOpen } from "@/lib/server/report-hidden-filters";
import { APPLICATION_REPORT_FIELDS, NO_APPLICATIONS, readApplicationRows, type ApplicationRows } from "@/lib/server/application-report-rows";
import type { ReportValueType } from "@/lib/report-format";
import { oneSpelling, sourceKey } from "@/lib/source-match";

export type ReportObject =
  | "lead"
  | "leadOwner"
  | "opportunity"
  | "opportunityOwner"
  | "stage"
  | "activity"
  | "activityType"
  | "activityCreator"
  | "assignmentLog"
  | "assignedTo"
  | "task"
  | "taskOwner"
  | "telephonyCall"
  | "telephonyAgent"
  | "case"
  | "caseType"
  | "caseStatus"
  | "casePriority"
  | "caseOwner"
  | "commissionLedger"
  | "partner"
  | "payout"
  | "communication"
  | "journeyEnrollment"
  | "recordScore"
  | "customField"
  // Only with one another, their lead and their opportunity.
  | "application"
  | "applicationOwner"
  // One person's or team's result for one target in one week or month. Joined with nothing.
  | "target";

export type ReportOperator =
  | "equals"
  | "not_equals"
  | "contains"
  | "greater_than"
  | "less_than"
  | "gte"
  | "lte"
  | "is_empty"
  | "is_not_empty";

export const REPORT_ROOTS = ["lead", "opportunity", "activity", "application", "target"] as const;
export type ReportQueryRoot = (typeof REPORT_ROOTS)[number];

export type ReportQueryDefinition = {
  root: ReportQueryRoot;
  savedViewId?: string | null;
  fields: Array<{
    object: ReportObject;
    field: string;
    label?: string;
  }>;
  filters?: Array<{
    object: ReportObject;
    field: string;
    operator?: ReportOperator;
    value?: string | number | boolean | null;
  }>;
  orderBy?: {
    object: ReportObject;
    field: string;
    direction?: "asc" | "desc";
  };
  limit?: number;
  // A lead with three calls is three rows ("ALL", as always), or one row with the newest call that
  // matches the filters ("LATEST").
  relatedRows?: "ALL" | "LATEST";
};

type TenantUser = {
  id: string;
  tenantId: string | null;
  teamId?: string | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[];
  recordScopeActorId?: string | null;
  isPlatformAdmin?: boolean;
};

type ReportExecutionResult = {
  columns: Array<{ key: string; label: string; object: ReportObject; field: string; /** What kind of value it has, for a field the workspace made itself. */ type?: ReportValueType }>;
  rows: Array<Record<string, unknown>>;
  // The record to open for each row, in the same order (an activity opens its lead or opportunity).
  links: Array<{ type: "lead" | "opportunity" | "application" | "target"; id: string } | null>;
  meta: {
    root: ReportQueryDefinition["root"];
    totalRows: number;
    returnedRows: number;
    limit: number;
    generatedAt: string;
    // There were more records than one report reads, so it covers the newest ones only.
    partial: boolean;
  };
};

type DataSets = {
  leads: any[];
  opportunities: any[];
  stages: any[];
  activities: any[];
  activityTypes: any[];
  users: any[];
  assignmentLogs: any[];
  tasks: any[];
  telephonyCalls: any[];
  cases: any[];
  caseTypes: any[];
  caseStatuses: any[];
  casePriorities: any[];
  commissionLedgers: any[];
  payouts: any[];
  communications: any[];
  journeyEnrollments: any[];
  recordScores: any[];
  customFieldValues: any[];
  applications: ApplicationRows;
};

type JoinContext = Partial<Record<ReportObject, any>>;

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

// The most rows read from one table, newest first, and the most rows a report joins them into. It was
// 1,000 in no particular order, without a word, so a bigger workspace's metrics were wrong. A report
// that reaches either says so (meta.partial).
export const REPORT_ROW_CAP = 20_000;
const MAX_JOINED_ROWS = 100_000;

// How long a report may take (#291). The person stops waiting after this, no further table is read,
// and the database cancels the read in progress (statement_timeout in loadContexts).
const REPORT_QUERY_TIMEOUT_MS = 15_000;

function withQueryTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("REPORT_QUERY_TIMEOUT")), ms)),
  ]);
}

const FIELD_CATALOG: Record<ReportObject, Set<string>> = {
  lead: new Set(["id", "name", "email", "phone", "company", "source", "status", "score", "tags", "createdBy", "ownerId", "createdAt", "updatedAt"]),
  leadOwner: new Set(["id", "name", "email", "managerId", "teamId"]),
  opportunity: new Set(["id", "leadId", "opportunityTypeId", "stageId", "title", "leadName", "phone", "email", "amount", "expectedCloseDate", "priority", "tags", "ownerId", "createdAt", "updatedAt"]),
  opportunityOwner: new Set(["id", "name", "email", "managerId", "teamId"]),
  stage: new Set(["id", "name", "order", "isWon", "isClosed"]),
  activity: new Set(["id", "typeId", "leadId", "opportunityId", "outcome", "notes", "dueAt", "completedAt", "slaStatus", "slaTarget", "createdBy", "createdAt", "updatedAt"]),
  activityType: new Set(["id", "name", "icon", "color", "defaultOutcome", "defaultSLA"]),
  activityCreator: new Set(["id", "name", "email", "managerId", "teamId"]),
  assignmentLog: new Set(["id", "entityType", "entityId", "assignedToId", "assignedById", "ruleId", "reason", "assignedAt"]),
  assignedTo: new Set(["id", "name", "email", "managerId", "teamId"]),
  task: new Set(["id", "title", "description", "status", "priority", "ownerId", "leadId", "opportunityId", "dueAt", "completedAt", "createdAt", "updatedAt"]),
  taskOwner: new Set(["id", "name", "email", "managerId", "teamId"]),
  telephonyCall: new Set(["id", "provider", "direction", "fromNumber", "toNumber", "status", "duration", "ringSeconds", "agentId", "leadId", "opportunityId", "startedAt", "endedAt", "createdAt"]),
  telephonyAgent: new Set(["id", "name", "email", "managerId", "teamId"]),
  case: new Set(["id", "caseNumber", "subject", "typeId", "statusId", "priorityId", "queueId", "ownerId", "leadId", "opportunityId", "firstResponseDueAt", "resolutionDueAt", "resolvedAt", "closedAt", "createdAt", "updatedAt"]),
  caseType: new Set(["id", "name", "order", "isActive"]),
  caseStatus: new Set(["id", "name", "category", "order", "isClosedStatus"]),
  casePriority: new Set(["id", "name", "level", "color"]),
  caseOwner: new Set(["id", "name", "email", "managerId", "teamId"]),
  // Gap checklist Module 17, item 2 ("dataset catalog" -- partners/payouts). Opportunity-only:
  // CommissionLedger has no leadId at all, partner association is only ever a fact about a won
  // Opportunity (same schema reality the funnel explorer's PARTNER dimension already relies on).
  commissionLedger: new Set(["id", "opportunityId", "partnerId", "entryType", "baseAmount", "commissionAmount", "triggerEvent", "createdAt"]),
  // Resolves to the plain User record (login identity), not the richer PartnerProfile (legal
  // business name) -- same shallow-satellite convention as taskOwner/telephonyAgent/caseOwner,
  // none of which join a second level deeper than User either.
  partner: new Set(["id", "name", "email", "managerId", "teamId"]),
  // Deliberately matched by PARTNER, not by record: Payout has no leadId/opportunityId column
  // at all (only partnerId + payoutCycleId) -- a payout aggregates a partner's commission across
  // many opportunities per cycle, it is not a per-opportunity fact. A matched payout row means
  // "this opportunity's resolved partner's most recent payout," not "this opportunity's payout."
  payout: new Set(["id", "payoutCycleId", "status", "totalCommissionAmount", "approvedAt", "paidAt", "createdAt"]),
  // Gap checklist Module 17, item 2 ("dataset catalog" -- communications). CommunicationOutbox's
  // entityType/entityId is a polymorphic reference (not a typed leadId/opportunityId column),
  // joined the same way AssignmentLog's own entityType/entityId already is.
  communication: new Set(["id", "channel", "status", "recipient", "subject", "sentAt", "createdAt"]),
  // Gap checklist Module 17, item 2 ("dataset catalog" -- journeys). Same polymorphic
  // recordType/recordId pattern as MarketingAttributionTouch/RecordScore.
  journeyEnrollment: new Set(["id", "journeyId", "status", "enrolledAt", "exitedAt", "exitReason"]),
  // Gap checklist Module 17, item 2 ("dataset catalog" -- scoring). RecordScore is unique on
  // (tenantId, recordType, recordId) -- a current-state row, not a history table, so no
  // "latest only" resolution logic is needed the way it would be for a real time series.
  recordScore: new Set(["id", "fitScore", "engagementScore", "conversionProbability", "winProbability", "stallRisk", "scoreBand", "confidence", "calculatedAt"]),
  // Gap checklist Module 17, item 2 ("dataset catalog" -- custom fields). Deliberately empty:
  // unlike every other object here, custom fields are a per-tenant dynamic set (each tenant
  // defines its own via FieldDefinition), not a fixed column list known at compile time --
  // `field.field` here is a FieldDefinition id, not a static column name, so this object is
  // special-cased in validateField rather than checked against a fixed Set. The tenant's actual
  // selectable custom fields are discovered via the existing `GET /custom-fields` endpoint, not
  // this static catalog (see getReportQueryCatalog, which deliberately omits this object).
  customField: new Set(),
  application: new Set(APPLICATION_REPORT_FIELDS),
  applicationOwner: new Set(["id", "name", "email", "managerId", "teamId"]),
  // The share is in percent, so 85 is 85%. A result is a count, an amount or minutes, whatever its target counts.
  target: new Set(["target", "who", "kind", "team", "period", "periodType", "startDate", "value", "goal", "sharePercent", "isReached", "isFinal"]),
};

// The student's name, phone and email, which an opportunity has as its own: read from its lead at that moment,
// for whoever can open the opportunity, and hidden by the Leads field rules (owner, 27 Dec 2026).
const CONTACT_OF_OPPORTUNITY = new Set(["leadName", "phone", "email"]);
type FieldRef = { object: ReportObject; field: string } | null | undefined;
const usesContact = (refs: readonly FieldRef[]) => refs.some((ref) => ref?.object === "opportunity" && CONTACT_OF_OPPORTUNITY.has(ref.field));

const REQUIRED_JOIN_FIELDS: Record<ReportObject, string[]> = {
  lead: ["id", "ownerId"],
  leadOwner: ["id"],
  opportunity: ["id", "leadId", "stageId", "ownerId"],
  opportunityOwner: ["id"],
  stage: ["id"],
  activity: ["id", "leadId", "opportunityId", "typeId", "createdBy"],
  activityType: ["id"],
  activityCreator: ["id"],
  assignmentLog: ["id", "entityType", "entityId", "assignedToId"],
  assignedTo: ["id"],
  task: ["id", "leadId", "opportunityId", "ownerId"],
  taskOwner: ["id"],
  telephonyCall: ["id", "leadId", "opportunityId", "agentId"],
  telephonyAgent: ["id"],
  case: ["id", "leadId", "opportunityId", "typeId", "statusId", "priorityId", "ownerId"],
  caseType: ["id"],
  caseStatus: ["id"],
  casePriority: ["id"],
  caseOwner: ["id"],
  commissionLedger: ["id", "opportunityId", "partnerId"],
  partner: ["id"],
  payout: ["id", "partnerId"],
  communication: ["id", "entityType", "entityId"],
  journeyEnrollment: ["id", "recordType", "recordId"],
  recordScore: ["id", "recordType", "recordId"],
  customField: [],
  application: ["id", "ownerId"],
  applicationOwner: ["id"],
  target: ["id"],
};

const TABLE_BY_DATASET = {
  leads: "Lead",
  opportunities: "Opportunity",
  stages: "StageDefinition",
  activities: "Activity",
  activityTypes: "ActivityType",
  users: "User",
  assignmentLogs: "AssignmentLog",
  tasks: "Task",
  telephonyCalls: "TelephonyCallLog",
  cases: "Case",
  caseTypes: "CaseType",
  caseStatuses: "CaseStatus",
  casePriorities: "CasePriority",
  commissionLedgers: "CommissionLedger",
  payouts: "Payout",
  communications: "CommunicationOutbox",
  journeyEnrollments: "MarketingJourneyEnrollment",
  recordScores: "RecordScore",
  customFieldValues: "CustomFieldValue",
} as const;

// With a viewer, only what they can use: not the records of a switched-off module (#174) or of one
// their role can't open, nor commission and payouts without Payouts access.
export function getReportQueryCatalog(user?: TenantUser | null) {
  // "customField" deliberately excluded -- its selectable fields are per-tenant dynamic
  // (FieldDefinition ids), discovered via the existing `GET /custom-fields` endpoint instead of
  // this static, compile-time-known catalog.
  return Object.fromEntries(
    Object.entries(FIELD_CATALOG)
      .filter(([object]) => object !== "customField")
      .filter(([object]) => object !== "recordScore" || isModelScoringEnabled())
      .filter(([object]) => object !== "target" || !user || !(user as any).isPartner)
      .filter(([object]) => !user || (datasetStatus(user as any, object) === "open" && (!MONEY_OBJECTS.has(object) || canUseMoneyFields(user))))
      .map(([object, fields]) => [object, [...fields]])
  );
}

export async function executeReportQueryForTenant(
  user: TenantUser,
  definition: ReportQueryDefinition,
  // A file has every row the report read, not just the ones a screen shows.
  options: { everyRow?: boolean } = {},
): Promise<ReportExecutionResult> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  const normalized = normalizeDefinition(await applySavedViewSource(user, definition));
  if (options.everyRow) normalized.limit = Number.MAX_SAFE_INTEGER;
  assertMoneyFieldsAllowed(user, [...normalized.fields, ...normalized.filters, normalized.orderBy].map((item) => item?.object));
  await assertFiltersOpen(user as any, normalized.filters);
  const reportFilters = await phoneAwareFilters(user, normalized.filters ?? []);
  const { contexts: matching, partial, ownTypes } = await loadContexts(user, normalized.root, collectNeededObjects(normalized), reportFilters, null, [...normalized.fields, ...normalized.filters, normalized.orderBy]);
  const contexts = normalized.relatedRows === "LATEST" ? firstPerRecord(matching, normalized.root) : matching;

  const sortedContexts = sortContexts(contexts, normalized.orderBy);
  const limitedContexts = sortedContexts.slice(0, normalized.limit);
  const columns = normalized.fields.map((field) => ({
    key: fieldKey(field.object, field.field),
    label: field.label || `${field.object}.${field.field}`,
    object: field.object,
    field: field.field,
    ...(field.object === "customField" && ownTypes?.has(field.field) ? { type: ownTypes.get(field.field)! } : {}),
  }));

  const rows = limitedContexts.map((context) => {
    const row: Record<string, unknown> = {};
    for (const column of columns) {
      row[column.key] = context[column.object]?.[column.field] ?? null;
    }
    return row;
  });

  return {
    columns,
    rows,
    links: limitedContexts.map((context) => recordLink(context, normalized.root)),
    meta: {
      root: normalized.root,
      totalRows: contexts.length,
      returnedRows: rows.length,
      limit: normalized.limit,
      generatedAt: new Date().toISOString(),
      partial,
    },
  };
}

// Gap checklist Module 17, item 2 (semantic metric layer). Deliberately reuses every private
// helper this file already has for the ad hoc query builder (fetchDataSets/buildJoinContexts/
// matchesFilters/validateField/dependenciesForObject) rather than a second join engine -- a
// metric is just "the query builder's join+filter pipeline, aggregated instead of returned as
// rows." This is also what makes the metric layer automatically generic against whatever
// FIELD_CATALOG already models (present or future objects, e.g. the Task/TelephonyCallLog/Case
// satellites added in the prior pass): nothing here hardcodes an object list.
export type MetricAggregation = "SUM" | "COUNT" | "AVG" | "MIN" | "MAX";

/** A metric is counted by the day its records were created, and a target's result has no such day. */
export const METRIC_ROOTS = ["lead", "opportunity", "activity", "application"] as const;
export type MetricQueryDefinition = {
  root: (typeof METRIC_ROOTS)[number];
  aggregation: MetricAggregation;
  // Required unless aggregation is COUNT, which counts matching records, not a field.
  aggregateField?: { object: ReportObject; field: string } | null;
  filters?: ReportQueryDefinition["filters"];
  groupBy?: { object: ReportObject; field: string } | null;
};

export type MetricQueryResult =
  | { value: number; groups?: undefined; partial?: boolean }
  | { value?: undefined; groups: Array<{ key: string; label: string; value: number }>; partial?: boolean };

type ValidatedMetricQueryDefinition = {
  root: MetricQueryDefinition["root"];
  aggregation: MetricAggregation;
  aggregateField: { object: ReportObject; field: string } | null;
  filters: Required<ReportQueryDefinition>["filters"];
  groupBy: { object: ReportObject; field: string } | null;
};

// Pure validation, no DB access -- reused by the metric-definition CRUD layer (metrics.ts) to
// reject an invalid object/field/aggregation/filter combination at save time, before it's ever
// persisted, without paying for a full fetchDataSets round trip just to validate.
export function validateMetricQueryDefinition(definition: MetricQueryDefinition): ValidatedMetricQueryDefinition {
  if (!METRIC_ROOTS.includes(definition.root)) {
    throw new Error("Unsupported metric root");
  }
  if (!["SUM", "COUNT", "AVG", "MIN", "MAX"].includes(definition.aggregation)) {
    throw new Error(`Unsupported aggregation: ${definition.aggregation}`);
  }
  if (definition.aggregation !== "COUNT" && !definition.aggregateField) {
    throw new Error("aggregateField is required unless aggregation is COUNT");
  }

  const aggregateField = definition.aggregateField
    ? validateField(definition.aggregateField.object, definition.aggregateField.field)
    : null;
  const filters = (definition.filters ?? []).map((filter) => {
    const field = validateField(filter.object, filter.field);
    const operator = filter.operator ?? "equals";
    if (!isOperator(operator)) throw new Error(`Unsupported filter operator: ${operator}`);
    return { ...field, operator, value: filter.value ?? null };
  });
  const groupBy = definition.groupBy ? validateField(definition.groupBy.object, definition.groupBy.field) : null;

  return { root: definition.root, aggregation: definition.aggregation, aggregateField, filters, groupBy };
}

export async function executeMetricQueryForTenant(user: TenantUser, definition: MetricQueryDefinition): Promise<MetricQueryResult> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });

  const { root, aggregation, aggregateField, filters, groupBy } = validateMetricQueryDefinition(definition);

  const neededObjects = new Set<ReportObject>([root]);
  if (aggregateField) neededObjects.add(aggregateField.object);
  for (const filter of filters) neededObjects.add(filter.object);
  if (groupBy) neededObjects.add(groupBy.object);
  assertMoneyFieldsAllowed(user, [...neededObjects]);
  for (const object of [...neededObjects]) {
    for (const required of dependenciesForObject(object)) neededObjects.add(required);
  }

  await assertFiltersOpen(user as any, filters, "metric");
  const { contexts, partial } = await loadContexts(user, root, neededObjects, await phoneAwareFilters(user, filters), null, [aggregateField, groupBy, ...filters]);
  const note = partial ? { partial } : {};

  if (!groupBy) {
    const total = collectFigures(contexts, root, aggregateField, () => "").get("");
    return { value: aggregateValues(aggregation, total?.count ?? 0, total?.values ?? []), ...note };
  }
  const groups = [...collectFigures(contexts, root, aggregateField, groupLabels(contexts, groupBy))]
    .map(([key, figures]) => ({ key, label: key, value: aggregateValues(aggregation, figures.count, figures.values) }));
  return { groups, ...note };
}

// Gap checklist Module 17's chart-library expansion, "pivot table" sub-item. Deliberately reuses
// the semantic metric layer's own object/field/aggregation model rather than a second query
// definition shape: a pivot's row dimension is a Metric's own (already-validated, already-
// existing) `groupBy`, and this adds exactly one more group-by dimension (the column axis) on
// top of it -- the smallest real extension of the existing self-service authoring model, not a
// new OLAP-cube feature. Reuses `fetchDataSets`/`buildJoinContexts`/`matchesFilters` unchanged,
// the same private helpers `executeMetricQueryForTenant` already reuses, so this is generic
// against whatever `FIELD_CATALOG` models with zero pivot-specific join code.
export type PivotQueryDefinition = {
  root: MetricQueryDefinition["root"];
  aggregation: MetricAggregation;
  aggregateField?: { object: ReportObject; field: string } | null;
  filters?: ReportQueryDefinition["filters"];
  rowGroupBy: { object: ReportObject; field: string };
  columnGroupBy: { object: ReportObject; field: string };
};

export type PivotQueryResult = { rowLabels: string[]; columnLabels: string[]; cells: Record<string, Record<string, number>>; partial?: boolean };

// `scope` is the dashboard's own dates, owner and team, applied to the counted records.
export async function executePivotQueryForTenant(user: TenantUser, definition: PivotQueryDefinition, scope?: ReportFilters | null): Promise<PivotQueryResult> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });

  if (!METRIC_ROOTS.includes(definition.root)) throw new Error("Unsupported metric root");
  if (!["SUM", "COUNT", "AVG", "MIN", "MAX"].includes(definition.aggregation)) {
    throw new Error(`Unsupported aggregation: ${definition.aggregation}`);
  }
  if (definition.aggregation !== "COUNT" && !definition.aggregateField) {
    throw new Error("aggregateField is required unless aggregation is COUNT");
  }

  const aggregateField = definition.aggregateField ? validateField(definition.aggregateField.object, definition.aggregateField.field) : null;
  const filters = (definition.filters ?? []).map((filter) => {
    const field = validateField(filter.object, filter.field);
    const operator = filter.operator ?? "equals";
    if (!isOperator(operator)) throw new Error(`Unsupported filter operator: ${operator}`);
    return { ...field, operator, value: filter.value ?? null };
  });
  const rowGroupBy = validateField(definition.rowGroupBy.object, definition.rowGroupBy.field);
  const columnGroupBy = validateField(definition.columnGroupBy.object, definition.columnGroupBy.field);

  const neededObjects = new Set<ReportObject>([definition.root, rowGroupBy.object, columnGroupBy.object]);
  if (aggregateField) neededObjects.add(aggregateField.object);
  for (const filter of filters) neededObjects.add(filter.object);
  assertMoneyFieldsAllowed(user, [...neededObjects]);
  for (const object of [...neededObjects]) {
    for (const required of dependenciesForObject(object)) neededObjects.add(required);
  }

  await assertFiltersOpen(user as any, filters, "metric");
  const { contexts, partial } = await loadContexts(user, definition.root, neededObjects, await phoneAwareFilters(user, filters), scope, [aggregateField, rowGroupBy, columnGroupBy, ...filters]);
  const cellKey = (row: string, column: string) => JSON.stringify([row, column]);
  const rowOf = groupLabels(contexts, rowGroupBy), columnOf = groupLabels(contexts, columnGroupBy);
  const rowLabels = [...new Set(contexts.map(rowOf))];
  const columnLabels = [...new Set(contexts.map(columnOf))];
  const figures = collectFigures(contexts, definition.root, aggregateField, (context) => cellKey(rowOf(context), columnOf(context)));

  const cells: Record<string, Record<string, number>> = {};
  for (const row of rowLabels) {
    cells[row] = {};
    for (const column of columnLabels) {
      const cell = figures.get(cellKey(row, column));
      cells[row][column] = aggregateValues(definition.aggregation, cell?.count ?? 0, cell?.values ?? []);
    }
  }

  return { rowLabels, columnLabels, cells, ...(partial ? { partial } : {}) };
}

export const NO_GROUP_VALUE = "(none)";

const isLeadSource = (ref: { object: string; field: string }) => ref.object === "lead" && ref.field === "source";

/** The group each row belongs to. Spellings of one source are one group. */
function groupLabels(contexts: JoinContext[], ref: { object: ReportObject; field: string }) {
  const valueOf = (context: JoinContext) => context[ref.object]?.[ref.field];
  const sourceName = isLeadSource(ref) ? oneSpelling(contexts.map(valueOf)) : null;
  return (context: JoinContext) => {
    const raw = sourceName ? sourceName(valueOf(context)) : valueOf(context);
    return raw === null || raw === undefined || raw === "" ? NO_GROUP_VALUE : String(raw);
  };
}

// The records and numbers behind each group. A lead with three calls is three joined rows, but it is
// one lead and its deal is one deal: each record counts once in a group, however many related
// records it was joined to. (Joined rows were counted before, so such figures came out too high.)
function collectFigures(
  contexts: JoinContext[],
  root: ReportQueryDefinition["root"],
  aggregateField: { object: ReportObject; field: string } | null,
  groupOf: (context: JoinContext) => string,
) {
  // A looked-up field (a stage's position, a case priority's level) belongs to the record that has it.
  const owner = !aggregateField || aggregateField.object === "customField" ? root
    : aggregateField.object === "payout" ? "payout" : dependenciesForObject(aggregateField.object)[0] ?? aggregateField.object;
  const groups = new Map<string, { count: number; values: number[]; records: Set<unknown>; owners: Set<unknown> }>();
  for (const context of contexts) {
    const key = groupOf(context);
    let group = groups.get(key);
    if (!group) groups.set(key, group = { count: 0, values: [], records: new Set(), owners: new Set() });
    const id = context[root]?.id;
    if (id === undefined || !group.records.has(id)) {
      group.records.add(id);
      group.count += 1;
    }
    if (!aggregateField) continue;
    const ownerId = context[owner]?.id;
    if (ownerId !== undefined && group.owners.has(ownerId)) continue;
    group.owners.add(ownerId);
    const raw = context[aggregateField.object]?.[aggregateField.field];
    const value = raw === null || raw === undefined || raw === "" ? NaN : Number(raw); // empty isn't 0
    if (Number.isFinite(value)) group.values.push(value);
  }
  return groups;
}

function aggregateValues(aggregation: MetricAggregation, contextCount: number, values: number[]): number {
  if (aggregation === "COUNT") return contextCount;
  if (!values.length) return 0;
  if (aggregation === "SUM") return values.reduce(addMoney, 0);
  if (aggregation === "AVG") return values.reduce(addMoney, 0) / values.length;
  return values.reduce((best, value) => (aggregation === "MIN" ? Math.min(best, value) : Math.max(best, value)));
}

async function applySavedViewSource(user: TenantUser, definition: ReportQueryDefinition): Promise<ReportQueryDefinition> {
  if (!definition.savedViewId || !user.tenantId) return definition;
  const row = await query<any>(
    `select config from "CustomReport"
     where id = $1 and "tenantId" = $2 and "chartType" = 'SAVED_VIEW' and "deletedAt" is null
     limit 1`,
    [definition.savedViewId, user.tenantId],
  );
  // A view that's gone or archived used to drop the source and report on every record.
  if (!row[0]) throw new Error("REPORT_SOURCE_VIEW_NOT_FOUND");
  if (definition.root === "target") throw Object.assign(new Error("REPORT_SOURCE_VIEW_UNSUPPORTED"), { field: "view" });
  const { logic, conditions } = reportViewConditions(definition.root, row[0].config);
  // Report filters are all ANDed; a view matching ANY of several conditions can't be reproduced.
  if (logic === "OR" && conditions.length > 1) throw Object.assign(new Error("REPORT_SOURCE_VIEW_UNSUPPORTED"), { field: "OR" });
  const convertedFilters = conditions.flatMap((condition: any) => {
    const field = String(condition.field ?? "");
    const operator = normalizeViewOperator(condition.operator);
    // A view condition the report can't apply used to be skipped, widening the report.
    if (!FIELD_CATALOG[definition.root].has(field) || !operator) throw Object.assign(new Error("REPORT_SOURCE_VIEW_UNSUPPORTED"), { field });
    return [{
      object: definition.root,
      field,
      operator,
      value: condition.value ?? null,
    }];
  });
  if (!convertedFilters.length) return definition;
  return {
    ...definition,
    filters: [...(definition.filters ?? []), ...convertedFilters],
  };
}

function normalizeViewOperator(operator: string): ReportOperator | null {
  if (operator === "greater_than_or_equal") return "gte";
  if (operator === "less_than_or_equal") return "lte";
  if (["equals", "not_equals", "contains", "greater_than", "less_than", "is_empty", "is_not_empty"].includes(operator)) {
    return operator as ReportOperator;
  }
  return null;
}

function normalizeDefinition(definition: ReportQueryDefinition): Required<ReportQueryDefinition> {
  if (!definition || typeof definition !== "object") {
    throw new Error("Report query definition is required");
  }

  if (!REPORT_ROOTS.includes(definition.root)) {
    throw new Error("Unsupported report root");
  }

  if (!Array.isArray(definition.fields) || definition.fields.length === 0) {
    throw new Error("At least one report field is required");
  }

  const fields = definition.fields.map((field) => validateField(field.object, field.field, field.label));
  const filters = (definition.filters ?? []).map((filter) => {
    const field = validateField(filter.object, filter.field);
    const operator = filter.operator ?? "equals";
    if (!isOperator(operator)) throw new Error(`Unsupported filter operator: ${operator}`);
    return { ...field, operator, value: filter.value ?? null };
  });

  const orderBy = definition.orderBy
    ? {
      ...validateField(definition.orderBy.object, definition.orderBy.field),
      direction: definition.orderBy.direction === "asc" ? "asc" as const : "desc" as const,
    }
    : { object: fields[0].object, field: fields[0].field, direction: "asc" as const };

  return {
    root: definition.root,
    savedViewId: definition.savedViewId ?? null,
    fields,
    filters,
    orderBy,
    limit: Math.min(Math.max(Number(definition.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT),
    relatedRows: definition.relatedRows === "LATEST" ? "LATEST" : "ALL",
  };
}

function validateField(object: ReportObject, field: string, label?: string) {
  // "customField"'s `field` is a FieldDefinition id (per-tenant dynamic), not a static column
  // name from FIELD_CATALOG -- real tenant-scoping/existence is enforced where it's actually
  // fetched (fetchTenantRowsPostgres's tenantId-scoped query), same security boundary every
  // other object here already relies on, just without a fixed allow-list to check against first.
  if (object === "customField") {
    if (!field || typeof field !== "string") throw new Error(`Unsupported report field: ${object}.${field}`);
    return { object, field, label };
  }
  if (!FIELD_CATALOG[object]?.has(field)) {
    throw new Error(`Unsupported report field: ${object}.${field}`);
  }
  return { object, field, label };
}

function isOperator(operator: string): operator is ReportOperator {
  return ["equals", "not_equals", "contains", "greater_than", "less_than", "gte", "lte", "is_empty", "is_not_empty"].includes(operator);
}

// Commission and payout fields need Payouts access, as in the built-in reports (owner decision Q4,
// 23 Dec 2026). A partner login still reads its own rows (the owner scope below). A partner's name alone
// isn't money, so this looks at the fields asked for, not at the tables a join needs.
const MONEY_OBJECTS = new Set<string>(["commissionLedger", "payout"]);

function canUseMoneyFields(user: TenantUser) {
  const permissions = user.role && typeof user.role === "object" ? (user.role as any).permissions : null;
  return Boolean(permissions?.isPartnerRole) || canSeePayoutFigures(user as any);
}

function assertMoneyFieldsAllowed(user: TenantUser, objects: Array<ReportObject | undefined>) {
  if (!objects.some((object) => object && MONEY_OBJECTS.has(object)) || canUseMoneyFields(user)) return;
  throw new AccessDeniedError("This report uses commission or payout figures. Ask an admin for Payouts access.", "REPORT_PAYOUT_FIELDS_DENIED");
}

function collectNeededObjects(definition: Required<ReportQueryDefinition>) {
  const objects = new Set<ReportObject>([definition.root]);
  for (const item of [...definition.fields, ...definition.filters]) objects.add(item.object);
  if (definition.orderBy) objects.add(definition.orderBy.object);

  for (const object of [...objects]) {
    for (const required of dependenciesForObject(object)) objects.add(required);
  }

  return objects;
}

function dependenciesForObject(object: ReportObject): ReportObject[] {
  if (object === "leadOwner") return ["lead"];
  if (object === "opportunityOwner") return ["opportunity"];
  if (object === "stage") return ["opportunity"];
  if (object === "activityType") return ["activity"];
  if (object === "activityCreator") return ["activity"];
  if (object === "assignedTo") return ["assignmentLog"];
  if (object === "taskOwner") return ["task"];
  if (object === "applicationOwner") return ["application"];
  if (object === "telephonyAgent") return ["telephonyCall"];
  if (object === "caseType") return ["case"];
  if (object === "caseStatus") return ["case"];
  if (object === "casePriority") return ["case"];
  if (object === "caseOwner") return ["case"];
  if (object === "partner") return ["commissionLedger"];
  if (object === "payout") return ["commissionLedger"];
  return [];
}

// The people whose own work the viewer may read: themselves, their team, and everyone below them
// (reports/people.ts). Leads, opportunities and activities use the record lists' own rules instead,
// which also cover records shared with the viewer and leave out merged ones.
async function resolveOwnerIdScope(user: TenantUser): Promise<string[] | null> {
  const people = await visiblePeople(user);
  return people && [...people];
}

// A switched-off module's records can't be used, also not by a report saved before it was switched
// off (#174). For a module their role can't open, readDataSets reads nothing.
function assertDatasetsOn(user: TenantUser, objects: Set<ReportObject>) {
  for (const object of objects) {
    if (datasetStatus(user as any, object) !== "off") continue;
    const name = datasetName(object);
    throw new AccessDeniedError(`This uses ${name}, and ${name} are switched off in this workspace.`, "REPORT_DATASET_OFF");
  }
}

// Reads the tables a report needs, joins them and applies its filters. One connection, one table
// after another: a report used to take up to 19 connections at once, and its reads went on in the
// database after the person had stopped waiting.
async function loadContexts(
  user: TenantUser,
  root: ReportQueryDefinition["root"],
  neededObjects: Set<ReportObject>,
  filters: Required<ReportQueryDefinition>["filters"],
  scope: ReportFilters | null | undefined,
  refs: readonly FieldRef[],
): Promise<{ contexts: JoinContext[]; partial: boolean; ownTypes?: ApplicationRows["ownTypes"] }> {
  assertRootFields(root, neededObjects);
  assertDatasetsOn(user, neededObjects);
  if (root === "target") return loadTargetContexts(user, filters);
  const deadline = Date.now() + REPORT_QUERY_TIMEOUT_MS;
  const read = async () => {
    const people = await resolveOwnerIdScope(user);
    const rootWhere = scope ? await reportFilterWhere(user as any, root, scope) : null;
    return withTransaction({ id: user.id, tenantId: user.tenantId, roleId: (user as any).roleId ?? null }, async (tx) => {
      await tx.query(`set local statement_timeout = ${REPORT_QUERY_TIMEOUT_MS}`);
      return readDataSets(user, root, neededObjects, people, rootWhere, refs, tx, deadline);
    });
  };
  const { dataSets, partial } = await withQueryTimeout(read(), REPORT_QUERY_TIMEOUT_MS).catch((error) => {
    throw (error as { code?: string })?.code === "57014" ? new Error("REPORT_QUERY_TIMEOUT") : error; // cancelled by the database
  });
  const { contexts, cut } = buildJoinContexts(root, dataSets);
  return { contexts: contexts.filter((context) => matchesFilters(context, filters)), partial: partial || cut, ownTypes: dataSets.applications.ownTypes };
}

const WITH_APPLICATIONS = new Set<ReportObject>(["application", "applicationOwner", "lead", "leadOwner", "opportunity", "opportunityOwner", "stage", "customField"]);
/** Results of targets have no lead, opportunity or other record of their own, and no record has them. Applications come with their lead and opportunity, and with nothing else. */
function assertRootFields(root: ReportQueryRoot, objects: Set<ReportObject>) {
  if (root === "application" ? [...objects].some((object) => !WITH_APPLICATIONS.has(object)) : objects.has("application")) throw new Error("Unsupported report field: applications can only be combined with their lead and opportunity");
  if (![...objects].some((object) => (object === "target") !== (root === "target"))) return;
  throw new Error(`Unsupported report field: results of targets can't be combined with other records`);
}

const TARGET_ROWS = 20_000;
/** The results this person may see (targets/progress.ts): their own, their people's, or everybody's. */
async function loadTargetContexts(user: TenantUser, filters: Required<ReportQueryDefinition>["filters"]): Promise<{ contexts: JoinContext[]; partial: boolean }> {
  if ((user as any).isPartner) return { contexts: [], partial: false };
  const rows = await withQueryTimeout(targetResults(user as any, {}, TARGET_ROWS), REPORT_QUERY_TIMEOUT_MS);
  const contexts = rows.slice(0, TARGET_ROWS).map((row): JoinContext => ({
    target: {
      id: `${row.targetId}:${row.periodType}:${row.periodStart}:${row.kind}:${row.id}`, target: row.target, who: row.name, kind: row.kind === "TEAM" ? "Team" : "Person", team: row.team,
      period: row.label, periodType: row.periodType === "WEEK" ? "Week" : "Month", startDate: row.periodStart, value: row.value, goal: row.goal, sharePercent: row.share, isReached: row.reached, isFinal: row.closed,
      page: `${row.targetId}?period=${row.periodType}&start=${row.periodStart}`,
    },
  }));
  return { contexts: contexts.filter((context) => matchesFilters(context, filters)), partial: rows.length > TARGET_ROWS };
}

type Where = { sql: string; values: unknown[] };

async function readDataSets(
  user: TenantUser,
  root: ReportQueryDefinition["root"],
  neededObjects: Set<ReportObject>,
  people: string[] | null,
  rootWhere: Where | null,
  refs: readonly FieldRef[],
  tx: Queryable,
  deadline: number,
): Promise<{ dataSets: DataSets; partial: boolean }> {
  let partial = false;
  const needs = (...objects: ReportObject[]) => objects.some((object) => neededObjects.has(object));
  const opens = (object: ReportObject) => datasetStatus(user as any, object) === "open";
  const tenant: Where = user.tenantId ? { sql: 'where "tenantId" = $1', values: [user.tenantId] } : { sql: 'where "tenantId" is null', values: [] };
  const select = async (dataset: keyof typeof TABLE_BY_DATASET, where: Where = tenant) => {
    if (Date.now() > deadline) throw new Error("REPORT_QUERY_TIMEOUT");
    const newest = NEWEST_BY[dataset];
    // The words of a message held back from this person (merged-fields.ts) aren't read, so no filter finds them.
    const columns = dataset === "activities" ? SQL_SELECT_BY_DATASET.activities.replace("notes", () => `${readableNotesSql(user as any, "notes", '"Activity"', TEXT_LEFT_OUT_SQL)} as notes`)
      : dataset === "communications" ? SQL_SELECT_BY_DATASET.communications.replace("subject", () => `case when ${heldMessageSql(user as any, '"CommunicationOutbox"') ?? "false"} then ${TEXT_LEFT_OUT_SQL} else subject end as subject`)
        : SQL_SELECT_BY_DATASET[dataset];
    const rows = await query<any>(
      `select ${columns} from "${TABLE_BY_DATASET[dataset]}" ${where.sql}${newest ? ` order by "${newest}" desc` : ""} limit $${where.values.length + 1}`,
      [...where.values, REPORT_ROW_CAP + 1],
      tx,
    );
    if (rows.length <= REPORT_ROW_CAP) return rows;
    partial = true;
    return rows.slice(0, REPORT_ROW_CAP);
  };
  // The dashboard's dates, owner and team narrow the counted records only.
  const rootOnly = (kind: ReportQueryDefinition["root"], where: Where): Where => {
    if (!rootWhere || kind !== root) return where;
    const offset = where.values.length;
    return { sql: `${where.sql} and ${rootWhere.sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + offset}`)}`, values: [...where.values, ...rootWhere.values] };
  };

  const used = (object: ReportObject) => refs.flatMap((ref) => (ref?.object === object ? [ref.field] : []));
  const applications = root === "application" && opens("application")
    ? await readApplicationRows(user, { fields: used("application"), own: used("customField") }, rootWhere, REPORT_ROW_CAP, tx) : NO_APPLICATIONS;
  if (applications.partial) partial = true;
  // The leads and opportunities of the applications read, not the newest ones of the workspace.
  const ofApplications = (column: "leadId" | "opportunityId", where: Where): Where => root !== "application" ? where
    : { sql: `${where.sql} and id = any($${where.values.length + 1}::text[])`, values: [...where.values, applications.applications.map((row) => row[column]).filter(Boolean)] };

  // Permission template actions (16 Dec 2026): no leads when the Leads module is closed to this user;
  // no opportunities or activities of a type whose View isn't allowed. Same for the other modules.
  const leads = needs("lead", "leadOwner") && opens("lead") ? await select("leads", ofApplications("leadId", rootOnly("lead", buildLeadWhere(user as any, null)))) : [];
  const hiddenOpportunityTypes = new Set(deniedTypeIds(user as any, "opportunities", "view"));
  const opportunities = (needs("opportunity", "opportunityOwner", "stage") && opens("opportunity") ? await select("opportunities", ofApplications("opportunityId", rootOnly("opportunity", buildOpportunityWhere(user as any, null, null)))) : [])
    .filter((row: any) => !hiddenOpportunityTypes.has(String(row.opportunityTypeId)));
  const contactByLead = usesContact(refs) ? await contactsOfOpportunities(user, opportunities, tx) : null;
  const hiddenActivityTypes = new Set(deniedTypeIds(user as any, "activities", "view"));
  const activities = await withoutClosedNumbers(user as any, (needs("activity", "activityType", "activityCreator") && opens("activity") ? await select("activities", rootOnly("activity", buildActivityWhere(user as any, null))) : [])
    .filter((row: any) => !hiddenActivityTypes.has(String(row.typeId))));

  // Everything linked to a record: the viewer's people's own, or on a record read above.
  const leadIds = leads.map((lead: any) => String(lead.id));
  const opportunityIds = opportunities.map((opportunity: any) => String(opportunity.id));
  type Condition = [sql: (ids: string) => string, ids: string[]];
  const linked = (conditions: Condition[]): Where => {
    if (!people) return tenant;
    const values = [...tenant.values];
    const parts = conditions.map(([sql, ids]) => sql(`any($${values.push(ids)}::text[])`));
    return { sql: `${tenant.sql} and (${parts.join(" or ")})`, values };
  };
  // `cast`: the call log keeps its links as uuid, the other tables as text.
  const byColumns = (own: string, cast = ""): Where => linked([
    [(ids) => `"${own}" = ${ids}`, people ?? []],
    [(ids) => `"leadId"${cast} = ${ids}`, leadIds],
    [(ids) => `"opportunityId"${cast} = ${ids}`, opportunityIds],
  ]);
  const byRecord = (typeColumn: string, idColumn: string): Condition[] => [
    [(ids) => `("${typeColumn}" = 'LEAD' and "${idColumn}" = ${ids})`, leadIds],
    [(ids) => `("${typeColumn}" = 'OPPORTUNITY' and "${idColumn}" = ${ids})`, opportunityIds],
  ];

  const stages = needs("stage") ? await select("stages") : [];
  const activityTypes = needs("activityType") ? await select("activityTypes") : [];
  const users = needsUsers(neededObjects) ? await select("users") : [];
  const assignmentLogs = needs("assignmentLog", "assignedTo")
    ? await select("assignmentLogs", linked([[(ids) => `"assignedToId" = ${ids}`, people ?? []], ...byRecord("entityType", "entityId")])) : [];
  const tasks = needs("task", "taskOwner") && opens("task") ? await select("tasks", byColumns("ownerId")) : [];
  // The number of a lead stays closed here too when this person can open neither it nor an opportunity of it,
  // for a column and for a filter on it.
  const readCalls = needs("telephonyCall", "telephonyAgent") ? await select("telephonyCalls", byColumns("agentId", "::text")) : [];
  const callClosed = readCalls.length ? await aboutClosedLead(user as any, readCalls) : [];
  const telephonyCalls = callClosed.some(Boolean) ? readCalls.map((call: any, index: number) => (callClosed[index] ? { ...call, fromNumber: null, toNumber: null } : call)) : readCalls;
  // Only the cases this person can open (case-access.ts), as in the case list and the built-in case
  // report. Not the record scope used for the other objects: a role that sees all records still sees
  // only cases that are theirs, in their queue or on a lead they can open.
  const cases = needs("case", "caseType", "caseStatus", "casePriority", "caseOwner")
    ? await select("cases", isSystemReportCaller(user) ? tenant : buildCaseWhere(user)) : [];
  const caseTypes = needs("caseType") ? await select("caseTypes") : [];
  const caseStatuses = needs("caseStatus") ? await select("caseStatuses") : [];
  const casePriorities = needs("casePriority") ? await select("casePriorities") : [];
  const commissionLedgers = needs("commissionLedger", "partner", "payout")
    ? await select("commissionLedgers", linked([[(ids) => `"partnerId" = ${ids}`, people ?? []], [(ids) => `"opportunityId" = ${ids}`, opportunityIds]])) : [];
  // A payout has no lead or opportunity of its own, only its partner.
  const payouts = needs("payout") ? await select("payouts", linked([[(ids) => `"partnerId" = ${ids}`, people ?? []]])) : [];
  const communications = needs("communication") ? await select("communications", linked(byRecord("entityType", "entityId"))) : [];
  const journeyEnrollments = needs("journeyEnrollment") ? await select("journeyEnrollments", linked(byRecord("recordType", "recordId"))) : [];
  const recordScores = needs("recordScore") && isModelScoringEnabled() ? await select("recordScores", linked(byRecord("recordType", "recordId"))) : [];
  // A custom field value names no record type, so its record id is looked for among both.
  const customFieldValues = needs("customField") && root !== "application" ? await select("customFieldValues", linked([[(ids) => `"recordId" = ${ids}`, [...leadIds, ...opportunityIds]]])) : [];

  return {
    partial,
    dataSets: {
      leads: leads.map((row: any) => maskRecordForUser(user, "leads", row)),
      opportunities: opportunities.map((row: any) => ({ ...maskRecordForUser(user, "opportunities", row), ...contactByLead?.get(String(row.leadId)) })),
      stages,
      activities: activities.map((row: any) => maskRecordForUser(user, "activities", row)),
      activityTypes,
      users,
      assignmentLogs,
      tasks: tasks.map((row: any) => ({ ...row, title: hideContactsInText(user as any, row.title), description: hideContactsInText(user as any, row.description) })),
      telephonyCalls: hidePhoneColumnsFor(user as any, telephonyCalls),
      cases: cases.map((row: any) => maskCaseForUser(user as any, row)),
      caseTypes,
      caseStatuses,
      casePriorities,
      commissionLedgers,
      payouts,
      communications: communications.map((row: any) => ({ ...row, recipient: visibleAddress(user as any, row.recipient), subject: hideContactsInText(user as any, row.subject) })),
      journeyEnrollments,
      recordScores,
      customFieldValues: await visibleCustomFieldValues(user, customFieldValues, opportunities, tx),
      applications,
    },
  };
}

async function contactsOfOpportunities(user: TenantUser, opportunities: any[], tx: Queryable) {
  const ids = [...new Set(opportunities.map((row) => row.leadId).filter(Boolean).map(String))];
  if (!ids.length) return null;
  const rows = await query<{ id: string; name: string | null; phone: string | null; email: string | null }>(
    `select id, name, phone, email from "Lead" where "tenantId" is not distinct from $1 and id = any($2::text[]) and "deletedAt" is null`, [user.tenantId, ids], tx);
  return new Map(rows.map((row) => {
    const { name, phone, email } = maskRecordForUser(user, "leads", row);
    return [row.id, { leadName: name ?? null, phone: phone ?? null, email: email ?? null }] as const;
  }));
}

// A value names its field by id; the field rules name it by key (per opportunity type for opportunities).
async function visibleCustomFieldValues(user: TenantUser, values: any[], opportunities: any[], tx: Queryable) {
  if (!values.length || !(user as any).permissionTemplates?.length && !(user as any).role?.permissions?.fieldPermissions) return values;
  const definitions = await query<{ id: string; key: string; object: string }>(
    `select fd.id, fd.key, od.name as object from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" where fd.id = any($1::text[])`,
    [[...new Set(values.map((row) => row.fieldDefinitionId))]], tx);
  const byId = new Map(definitions.map((row) => [row.id, row]));
  const typeById = new Map(opportunities.map((row) => [String(row.id), row.opportunityTypeId]));
  return values.filter((row) => {
    const field = byId.get(row.fieldDefinitionId);
    if (!field) return false;
    if (field.object === "lead") return !isFieldHidden(user as any, "leads", field.key);
    if (field.object === "opportunity") return !isFieldHidden(user as any, "opportunities", field.key, typeById.get(String(row.recordId)));
    if (field.object === "activity") return !isFieldHidden(user as any, "activities", field.key);
    return true;
  }).map((row) => ({ ...row, valueString: hideContactsInText(user as any, row.valueString), valueJson: hideContactsInValue(user as any, row.valueJson) }));
}

const SQL_SELECT_BY_DATASET = {
  leads: 'id, name, email, phone, company, source, status, score, tags, "createdBy", "createdAt", "updatedAt", "ownerId"',
  opportunities: 'id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "expectedCloseDate", priority, tags, "ownerId", "createdAt", "updatedAt"',
  stages: 'id, name, "order", "isWon", "isClosed", "tenantId"',
  activities: 'id, "tenantId", "typeId", "leadId", "opportunityId", outcome, notes, "dueAt", "completedAt", "slaStatus", "slaTarget", "createdBy", "createdAt", "updatedAt"',
  activityTypes: 'id, name, icon, color, "defaultOutcome", "defaultSLA", "tenantId"',
  users: 'id, name, email, "managerId", "teamId", "tenantId"',
  assignmentLogs: 'id, "tenantId", "entityType", "entityId", "assignedToId", "assignedById", "ruleId", reason, "assignedAt"',
  tasks: 'id, "tenantId", title, description, status, priority, "ownerId", "leadId", "opportunityId", "dueAt", "completedAt", "createdAt", "updatedAt"',
  telephonyCalls: 'id, "tenantId", provider, direction, "fromNumber", "toNumber", status, duration, "ringSeconds", "agentId", "leadId", "opportunityId", "startedAt", "endedAt", "createdAt"',
  // Case's FK columns are named relatedLeadId/relatedOpportunityId (not leadId/opportunityId like
  // every other joinable object here) -- aliased on select so the in-memory join code below can
  // treat "case" the same way it treats task/telephonyCall.
  cases: 'id, "tenantId", "caseNumber", subject, "typeId", "statusId", "priorityId", "queueId", "ownerId", "relatedLeadId" as "leadId", "relatedOpportunityId" as "opportunityId", "firstResponseDueAt", "resolutionDueAt", "resolvedAt", "closedAt", "createdAt", "updatedAt"',
  caseTypes: 'id, "tenantId", name, "order", "isActive"',
  caseStatuses: 'id, "tenantId", name, category, "order", "isClosedStatus"',
  casePriorities: 'id, "tenantId", name, level, color',
  commissionLedgers: 'id, "tenantId", "opportunityId", "partnerId", "entryType", "baseAmount", "commissionAmount", "triggerEvent", "createdAt"',
  // "partnerId" is fetched even though it's not in payout's own FIELD_CATALOG -- it's the join
  // key the "payout" satellite is matched by (via commissionLedger.partnerId), not a
  // user-selectable field on payout itself.
  payouts: 'id, "tenantId", "partnerId", "payoutCycleId", status, "totalCommissionAmount", "approvedAt", "paidAt", "createdAt"',
  communications: 'id, "tenantId", channel, status, recipient, subject, "sentAt", "entityType", "entityId", "createdAt"',
  journeyEnrollments: 'id, "tenantId", "journeyId", "recordType", "recordId", status, "enrolledAt", "exitedAt", "exitReason"',
  recordScores: 'id, "tenantId", "recordType", "recordId", "fitScore", "engagementScore", "conversionProbability", "winProbability", "stallRisk", "scoreBand", confidence, "calculatedAt"',
  customFieldValues: 'id, "tenantId", "fieldDefinitionId", "recordId", "valueString", "valueNumber", "valueBoolean", "valueDate", "valueJson"',
} as const;

// Newest first, so a table over the cap is read from its recent end. Lists people pick from
// (stages, types, users) have no order that matters.
const NEWEST_BY: Partial<Record<keyof typeof TABLE_BY_DATASET, string>> = {
  leads: "createdAt",
  opportunities: "createdAt",
  activities: "createdAt",
  tasks: "createdAt",
  telephonyCalls: "createdAt",
  cases: "createdAt",
  commissionLedgers: "createdAt",
  payouts: "createdAt",
  communications: "createdAt",
  assignmentLogs: "assignedAt",
  journeyEnrollments: "enrolledAt",
  recordScores: "calculatedAt",
};

function needsUsers(objects: Set<ReportObject>) {
  return objects.has("leadOwner") ||
    objects.has("opportunityOwner") ||
    objects.has("activityCreator") ||
    objects.has("assignedTo") ||
    objects.has("taskOwner") ||
    objects.has("applicationOwner") ||
    objects.has("telephonyAgent") ||
    objects.has("caseOwner") ||
    objects.has("partner");
}


// fieldPermissionMap/maskFieldsForUser moved to src/lib/server/field-permissions.ts (WP04) so
// the same field-hiding policy also applies to the core Lead/Opportunity CRUD APIs, not just
// this report-query path. This local wrapper preserves the by-record typeId resolution this
// file's call sites relied on.
function maskRecordForUser<T extends Record<string, any>>(user: TenantUser, module: "leads" | "opportunities" | "activities", record: T): T {
  if (module === "activities") return maskLinkedActivity(user as any, record);
  return maskFieldsForUser(user, module, record, record.opportunityTypeId ?? record.typeId ?? null);
}

type JoinMaps = {
  stageById: Map<string, any>;
  activityTypeById: Map<string, any>;
  userById: Map<string, any>;
  leadById: Map<string, any>;
  opportunityById: Map<string, any>;
  caseTypeById: Map<string, any>;
  caseStatusById: Map<string, any>;
  casePriorityById: Map<string, any>;
  payoutsByPartnerId: Map<string, any[]>;
  customFieldsByRecordId: Map<string, Record<string, unknown>>;
};

// Same value-column-precedence logic as inbuilt-reports.ts's own normalizedCustomFieldValue --
// duplicated rather than imported (this file and inbuilt-reports.ts don't otherwise depend on
// each other, and it's four lines).
function normalizedCustomFieldValue(row: any): unknown {
  if (row.valueString !== undefined && row.valueString !== null) return row.valueString;
  if (row.valueNumber !== undefined && row.valueNumber !== null) return row.valueNumber;
  if (row.valueDate !== undefined && row.valueDate !== null) return row.valueDate;
  if (row.valueBoolean !== undefined && row.valueBoolean !== null) return row.valueBoolean;
  if (row.valueJson !== undefined && row.valueJson !== null) return row.valueJson;
  return null;
}

function buildJoinContexts(root: ReportQueryDefinition["root"], dataSets: DataSets): { contexts: JoinContext[]; cut: boolean } {
  const leadById = mapById(dataSets.leads);
  const opportunityById = mapById(dataSets.opportunities);
  const stageById = mapById(dataSets.stages);
  const activityTypeById = mapById(dataSets.activityTypes);
  const userById = mapById(dataSets.users);
  const caseTypeById = mapById(dataSets.caseTypes);
  const caseStatusById = mapById(dataSets.caseStatuses);
  const casePriorityById = mapById(dataSets.casePriorities);
  const opportunitiesByLeadId = groupBy(dataSets.opportunities, "leadId");
  const activitiesByLeadId = groupBy(dataSets.activities, "leadId");
  const activitiesByOpportunityId = groupBy(dataSets.activities, "opportunityId");
  const tasksByLeadId = groupBy(dataSets.tasks, "leadId");
  const tasksByOpportunityId = groupBy(dataSets.tasks, "opportunityId");
  const callsByLeadId = groupBy(dataSets.telephonyCalls, "leadId");
  const callsByOpportunityId = groupBy(dataSets.telephonyCalls, "opportunityId");
  const casesByLeadId = groupBy(dataSets.cases, "leadId");
  const casesByOpportunityId = groupBy(dataSets.cases, "opportunityId");
  const assignmentLogsByLeadId = dataSets.assignmentLogs.reduce((map, log) => {
    if (log.entityType === "LEAD") pushGrouped(map, log.entityId, log);
    return map;
  }, new Map<string, any[]>());
  const assignmentLogsByOpportunityId = dataSets.assignmentLogs.reduce((map, log) => {
    if (log.entityType === "OPPORTUNITY") pushGrouped(map, log.entityId, log);
    return map;
  }, new Map<string, any[]>());
  // Gap checklist Module 17, item 2 ("dataset catalog"). CommissionLedger has no leadId at all
  // -- partner/payout are Opportunity-only, same reality the funnel explorer's PARTNER dimension
  // already relies on.
  const commissionLedgersByOpportunityId = groupBy(dataSets.commissionLedgers, "opportunityId");
  const payoutsByPartnerId = groupBy(dataSets.payouts, "partnerId");
  const communicationsByLeadId = dataSets.communications.reduce((map, row) => {
    if (row.entityType === "LEAD") pushGrouped(map, row.entityId, row);
    return map;
  }, new Map<string, any[]>());
  const communicationsByOpportunityId = dataSets.communications.reduce((map, row) => {
    if (row.entityType === "OPPORTUNITY") pushGrouped(map, row.entityId, row);
    return map;
  }, new Map<string, any[]>());
  const journeyEnrollmentsByLeadId = dataSets.journeyEnrollments.reduce((map, row) => {
    if (row.recordType === "LEAD") pushGrouped(map, row.recordId, row);
    return map;
  }, new Map<string, any[]>());
  const journeyEnrollmentsByOpportunityId = dataSets.journeyEnrollments.reduce((map, row) => {
    if (row.recordType === "OPPORTUNITY") pushGrouped(map, row.recordId, row);
    return map;
  }, new Map<string, any[]>());
  const recordScoresByLeadId = dataSets.recordScores.reduce((map, row) => {
    if (row.recordType === "LEAD") pushGrouped(map, row.recordId, row);
    return map;
  }, new Map<string, any[]>());
  const recordScoresByOpportunityId = dataSets.recordScores.reduce((map, row) => {
    if (row.recordType === "OPPORTUNITY") pushGrouped(map, row.recordId, row);
    return map;
  }, new Map<string, any[]>());
  // Gap checklist Module 17, item 2 ("dataset catalog" -- custom fields). One dict per record
  // (fieldDefinitionId -> normalized value), not a fan-out list -- see FIELD_CATALOG's
  // "customField" comment for why this reads more like leadOwner (a single resolved satellite)
  // than task/case (which fan out into multiple context rows).
  const customFieldsByRecordId = dataSets.customFieldValues.reduce((map, row) => {
    const existing = map.get(row.recordId) ?? {};
    existing[row.fieldDefinitionId] = normalizedCustomFieldValue(row);
    map.set(row.recordId, existing);
    return map;
  }, new Map<string, Record<string, unknown>>());

  const maps: JoinMaps = { stageById, activityTypeById, userById, leadById, opportunityById, caseTypeById, caseStatusById, casePriorityById, payoutsByPartnerId, customFieldsByRecordId };

  if (root === "lead") {
    return joinAll(dataSets.leads, (lead) => expandContext({
      lead,
      leadOwner: userById.get(lead.ownerId),
    }, {
      opportunity: opportunitiesByLeadId.get(lead.id),
      activity: activitiesByLeadId.get(lead.id),
      assignmentLog: assignmentLogsByLeadId.get(lead.id),
      task: tasksByLeadId.get(lead.id),
      telephonyCall: callsByLeadId.get(lead.id),
      case: casesByLeadId.get(lead.id),
      communication: communicationsByLeadId.get(lead.id),
      journeyEnrollment: journeyEnrollmentsByLeadId.get(lead.id),
      recordScore: recordScoresByLeadId.get(lead.id),
    }, maps));
  }

  if (root === "opportunity") {
    return joinAll(dataSets.opportunities, (opportunity) => expandContext({
      opportunity,
      opportunityOwner: userById.get(opportunity.ownerId),
      lead: leadById.get(opportunity.leadId),
      stage: stageById.get(opportunity.stageId),
    }, {
      activity: activitiesByOpportunityId.get(opportunity.id),
      assignmentLog: assignmentLogsByOpportunityId.get(opportunity.id),
      task: tasksByOpportunityId.get(opportunity.id),
      telephonyCall: callsByOpportunityId.get(opportunity.id),
      case: casesByOpportunityId.get(opportunity.id),
      commissionLedger: commissionLedgersByOpportunityId.get(opportunity.id),
      communication: communicationsByOpportunityId.get(opportunity.id),
      journeyEnrollment: journeyEnrollmentsByOpportunityId.get(opportunity.id),
      recordScore: recordScoresByOpportunityId.get(opportunity.id),
    }, maps));
  }

  if (root === "application") {
    return joinAll(dataSets.applications.applications, (application) => expandContext({
      application,
      applicationOwner: userById.get(application.ownerId),
      lead: leadById.get(application.leadId),
      opportunity: opportunityById.get(application.opportunityId),
      customField: dataSets.applications.own.get(application.id) ?? {},
    }, {}, maps));
  }

  return joinAll(dataSets.activities, (activity) => expandContext({
    activity,
    activityType: activityTypeById.get(activity.typeId),
    activityCreator: userById.get(activity.createdBy),
    lead: leadById.get(activity.leadId),
    opportunity: opportunityById.get(activity.opportunityId),
  }, {}, maps));
}

// One record at a time, up to MAX_JOINED_ROWS joined rows.
function joinAll(records: any[], expand: (record: any) => JoinContext[]) {
  const contexts: JoinContext[] = [];
  for (const record of records) {
    for (const context of expand(record)) {
      if (contexts.length >= MAX_JOINED_ROWS) return { contexts, cut: true };
      contexts.push(context);
    }
  }
  return { contexts, cut: false };
}

function expandContext(
  base: JoinContext,
  multi: Partial<Record<ReportObject, any[] | undefined>>,
  maps: JoinMaps
) {
  let contexts: JoinContext[] = [base];
  for (const [object, values] of Object.entries(multi) as Array<[ReportObject, any[] | undefined]>) {
    const records = values?.length ? values : [null];
    const next: JoinContext[] = [];
    // One row over the limit is enough for joinAll to notice.
    for (const context of contexts) for (const record of records) if (next.length <= MAX_JOINED_ROWS) next.push({ ...context, [object]: record });
    contexts = next;
  }
  return contexts.map((context) => enrichContext(context, maps));
}

/** One row for each record: its first, which has the newest related records (they are read newest first). */
function firstPerRecord(contexts: JoinContext[], root: ReportQueryDefinition["root"]) {
  const seen = new Set<string>();
  return contexts.filter((context) => {
    const id = context[root]?.id;
    if (!id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function recordLink(context: JoinContext, root: ReportQueryDefinition["root"]): ReportExecutionResult["links"][number] {
  if (root === "target") return context.target?.page ? { type: "target", id: String(context.target.page) } : null;
  const type = root !== "activity" ? root : context.lead?.id ? "lead" : "opportunity";
  const id = context[type]?.id;
  return id ? { type, id: String(id) } : null;
}

function enrichContext(context: JoinContext, maps: JoinMaps) {
  const next = { ...context };
  if (next.lead && !next.leadOwner) next.leadOwner = maps.userById.get(next.lead.ownerId);
  if (next.opportunity) {
    if (!next.opportunityOwner) next.opportunityOwner = maps.userById.get(next.opportunity.ownerId);
    if (!next.stage) next.stage = maps.stageById.get(next.opportunity.stageId);
    if (!next.lead) next.lead = maps.leadById.get(next.opportunity.leadId);
  }
  if (next.activity) {
    if (!next.activityType) next.activityType = maps.activityTypeById.get(next.activity.typeId);
    if (!next.activityCreator) next.activityCreator = maps.userById.get(next.activity.createdBy);
    if (!next.lead) next.lead = maps.leadById.get(next.activity.leadId);
    if (!next.opportunity) next.opportunity = maps.opportunityById.get(next.activity.opportunityId);
  }
  if (next.assignmentLog && !next.assignedTo) next.assignedTo = maps.userById.get(next.assignmentLog.assignedToId);
  if (next.task && !next.taskOwner) next.taskOwner = maps.userById.get(next.task.ownerId);
  if (next.telephonyCall && !next.telephonyAgent) next.telephonyAgent = maps.userById.get(next.telephonyCall.agentId);
  if (next.case) {
    if (!next.caseType) next.caseType = maps.caseTypeById.get(next.case.typeId);
    if (!next.caseStatus) next.caseStatus = maps.caseStatusById.get(next.case.statusId);
    if (!next.casePriority) next.casePriority = maps.casePriorityById.get(next.case.priorityId);
    if (!next.caseOwner) next.caseOwner = maps.userById.get(next.case.ownerId);
  }
  if (next.commissionLedger) {
    if (!next.partner) next.partner = maps.userById.get(next.commissionLedger.partnerId);
    // Deliberately matched by partner, not by record -- see the "payout" FIELD_CATALOG comment.
    // Most recent payout wins when a partner has more than one (across payout cycles).
    if (!next.payout) {
      const partnerPayouts = maps.payoutsByPartnerId.get(next.commissionLedger.partnerId) ?? [];
      next.payout = [...partnerPayouts].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
    }
  }
  // Merged from whichever of lead/opportunity is present -- fieldDefinitionId is globally
  // unique, so a lead-scoped and an opportunity-scoped custom field can never collide here.
  if ((next.lead || next.opportunity) && !next.customField) {
    next.customField = {
      ...(next.lead ? maps.customFieldsByRecordId.get(next.lead.id) : undefined),
      ...(next.opportunity ? maps.customFieldsByRecordId.get(next.opportunity.id) : undefined),
    };
  }
  return next;
}

function mapById(rows: any[]) {
  return new Map(rows.map((row) => [row.id, row]));
}

function groupBy(rows: any[], key: string) {
  return rows.reduce((map, row) => {
    pushGrouped(map, row[key], row);
    return map;
  }, new Map<string, any[]>());
}

function pushGrouped(map: Map<string, any[]>, key: string | null | undefined, row: any) {
  if (!key) return;
  const existing = map.get(key) ?? [];
  existing.push(row);
  map.set(key, existing);
}

// A typed phone filter value is converted to the stored E.164 form (equals) or to digits (contains).
async function phoneAwareFilters<T extends Array<{ object: string; field: string }>>(user: TenantUser, filters: T): Promise<T> {
  if (!filters.some((filter) => (filter.object === "lead" || filter.object === "opportunity") && filter.field === "phone")) return filters;
  return normalizePhoneConditionValues(filters, await getTenantPhoneCountry(user.tenantId));
}

function matchesFilters(context: JoinContext, filters: Required<ReportQueryDefinition>["filters"]) {
  return filters.every((filter) => {
    const value = context[filter.object]?.[filter.field] ?? null;
    if (isLeadSource(filter)) return compareValue(sourceKey(value), filter.operator ?? "equals", sourceKey(filter.value));
    return compareValue(value, filter.operator ?? "equals", filter.value);
  });
}

function compareValue(actual: unknown, operator: ReportOperator, expected: unknown) {
  if (operator === "is_empty") return actual === null || actual === undefined || actual === "";
  if (operator === "is_not_empty") return actual !== null && actual !== undefined && actual !== "";
  if (operator === "equals") return String(actual ?? "") === String(expected ?? "");
  if (operator === "not_equals") return String(actual ?? "") !== String(expected ?? "");
  if (operator === "contains") return String(actual ?? "").toLowerCase().includes(String(expected ?? "").toLowerCase());

  const left = coerceComparable(actual);
  const right = coerceComparable(expected);
  if (left === null || right === null) return false;
  if (operator === "greater_than") return left > right;
  if (operator === "less_than") return left < right;
  if (operator === "gte") return left >= right;
  if (operator === "lte") return left <= right;
  return false;
}

function coerceComparable(value: unknown) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
  }
  return null;
}

// For the order of rows: only a written-out date counts as one. Date.parse also reads "Lead 1" as a date,
// and names were sorted by it.
const sortValue = (value: unknown) => (typeof value === "string" && !Number.isFinite(Number(value)) && !/^\d{4}-\d{2}-\d{2}/.test(value) ? null : coerceComparable(value));

export function sortContexts(contexts: JoinContext[], orderBy: Required<ReportQueryDefinition>["orderBy"]) {
  const rows = contexts.map((context) => {
    const value = context[orderBy.object]?.[orderBy.field];
    return { context, empty: value === null || value === undefined || value === "", value: sortValue(value), text: String(value ?? "") };
  });
  // One way of comparing for the whole column: numbers and dates only when every value is one.
  const asText = rows.some((row) => !row.empty && row.value === null);
  const compare = (a: (typeof rows)[number], b: (typeof rows)[number]) => {
    if (a.empty || b.empty) return Number(b.empty) - Number(a.empty);
    if (asText) return a.text === b.text ? 0 : a.text > b.text ? 1 : -1;
    return a.value! - b.value!;
  };
  return rows.sort((a, b) => (orderBy.direction === "desc" ? -compare(a, b) : compare(a, b))).map((row) => row.context);
}

function fieldKey(object: ReportObject, field: string) {
  return `${object}.${field}`;
}
