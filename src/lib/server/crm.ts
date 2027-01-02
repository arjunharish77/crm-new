import { addMoney } from "@/lib/money-sum";
import { createObjectDefinition } from "@/lib/repositories/object-definitions";
import { leadStatusKey } from "@/lib/lead-status-options";
import { redactForLog } from "@/lib/log-redaction";
import { mentionIdsFrom, saveMentions } from "@/lib/server/note-mentions";
import { assertCanWriteNotes, assertLeadAction, assertTypedAction, canReadRecordModule } from "@/lib/server/template-access";
import { AccessDeniedError, ModuleAccessError } from "@/lib/server/module-access-error";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { csvQuotedCell } from "@/lib/csv-safe";
import { sealSecret, type SecretContext } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";
import { recordCredentialChange } from "@/lib/server/secret-access";
import { UserError } from "@/lib/user-error";

// G5: webhook signing secrets are sealed for their workspace (AAD).
function webhookSecretContext(tenantId: string | null, subscriptionId: string): SecretContext {
  return { purpose: "webhook_subscription.secret", tenantId, ref: credentialRef("webhook_subscription.secret", subscriptionId) };
}
import { assertTenantModule, isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { canUseApplications } from "@/lib/application-access";
import { tenantPhoneColumns, getTenantPhoneCountry } from "@/lib/server/phone";
import { phonePartsOfStored, phonePartExportText, phoneExportText, phoneForImport, isPhoneCountry, isPhoneFormat, PhoneValidationError } from "@/lib/phone";
import { assertFeatureEnabled, isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { canOpenLinked, closeLinkedColumns } from "@/lib/server/open-links";
import { randomUUID } from "crypto";
import { execute, query, queryOne, jsonbParam, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import * as pgActivities from "@/lib/repositories/activities-postgres";
import * as pgNotes from "@/lib/repositories/notes-postgres";
import * as pgAutomations from "@/lib/repositories/automations-postgres";
import * as pgForms from "@/lib/repositories/forms-postgres";
import * as pgLeadLists from "@/lib/repositories/lead-lists-postgres";
import * as pgLeads from "@/lib/repositories/leads-postgres";
import * as pgOpportunities from "@/lib/repositories/opportunities-postgres";
import { getOpportunityBoard, getOpportunityBoardCards } from "@/lib/repositories/opportunity-board-postgres";
import * as pgTasks from "@/lib/repositories/tasks-postgres";
import * as pgRecordShare from "@/lib/repositories/record-share-postgres";
import * as pgReportsDashboards from "@/lib/repositories/reports-dashboards-postgres";
import * as pgViews from "@/lib/repositories/views-postgres";
import { SmartViewTab } from "@/types/smart-views";
import { formatExportDateValue, formatTenantDate, getTenantTimeZone, isBeforeOrAfter, isOnDay, withWorkspaceTimes } from "@/lib/server/date-format";
import { getActingUserById } from "@/lib/server/acting-user";
import { enqueueImportJob } from "@/lib/server/job-queue";
import { MAX_TRANSFER_ATTEMPTS, TRANSFER_LEASE_MS } from "@/lib/server/transfer-limits";
import { assertSafeOutboundUrl } from "@/lib/server/outbound-request-guard";
import { createUserNotification } from "@/lib/server/notifications";
import { DatabaseError } from "@/lib/db/errors";
import { applyRecordScopeClause, applyTaskScopeClause } from "@/lib/server/record-scope";
import { isModelScoringEnabled } from "@/lib/server/platform-modules";
import { fieldPermissionMap, maskFieldsForUser } from "@/lib/server/field-permissions";
import { canUseModule } from "@/lib/module-access";
import { hasReportFilters, NO_REPORT_FILTERS, reportFilterWhere, scopedRecordsSql, timeZoneBucketSql, type ReportFilters, type ReportRecordKind } from "@/lib/server/report-scope";
import { plainLabel } from "@/lib/report-format";
import { datasetName, datasetStatus, widgetDataset } from "@/lib/report-datasets";
import { isLeadStatusWidget, limitWidgetData, trendBuckets, trendRange, unfilteredNote, WIDGET_TIMEOUT_MS, widgetFilterSupport } from "@/lib/report-widget";
import { isNotAdditive, reportFigure, topBars, widgetBars, widgetRowValue, widgetTotal } from "@/lib/server/widget-metrics";
import { cleanSource, userIdForWrite, type ChangeSource } from "@/lib/change-source";
import { withTransaction } from "@/lib/db/transaction";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { flagNoteTexts, hasFlagCells, invalidFlagReason, planFlagIntake, takeFlagCells, type FlagAccessMap, type FlagCells } from "@/lib/contact-flag-intake";
import { applyFlagIntakeToLead, flagAccessForUser, type FlagIntake, type FlagIntakeResult } from "@/lib/server/contact-flag-intake";
import { applySuppressedAddressToLead, type FlagChangeContext } from "@/lib/server/contact-flags";
import { buildImportReportCsv, groupImportFailures, importRowFailureReason, reportEntry, type ImportReportEntry } from "@/lib/server/import-report";
import { forgetImportRows, ImportTakenOverError, isImportRowKept, keepImportRow, keptImportRows, STEPS_UNSURE_NOTE, withNote } from "@/lib/server/import-rows";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import type { NewOptions } from "@/lib/field-rules";
import { importFieldChecker } from "@/lib/server/import-field-check";
import { addNewOptions } from "@/lib/server/new-options";
import { findDuplicateForImport, findDuplicatesForImport, type ImportDuplicateAnswer } from "@/lib/server/import-duplicates";
import { hideContactsInText, hideLeadInText, isFieldHidden, maskHistoryValue, restoreContactsInText } from "@/lib/server/record-privacy";
import { searchableNotesSql } from "@/lib/server/closed-numbers";
import { heldNotesSql, withReadableHistory, withReadableNotes } from "@/lib/server/merged-fields";
import { escapeLike } from "@/lib/query-filters";
import { looseSource, oneSpelling, sourceKeySql } from "@/lib/source-match";
import { mayBeHiddenNumber, searchableName, searchableText, searchClause } from "@/lib/server/list-filters";
import { activityUpdate, checkOpportunityValues, MOST_NAME, MOST_WORDS, opportunityUpdate, tidySentLead } from "@/lib/record-input";
import { checkInput } from "@/lib/server/check-input";

export type TenantUser = {
  id: string;
  tenantId: string | null;
  name?: string | null;
  email?: string | null;
  roleId?: string | null;
  role?: { permissions?: any } | string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  teamId?: string | null;
  // WP04 fix: see record-scope.ts's ScopedUser.
  recordScopeActorId?: string | null;
  // What made a change when no person did (see change-source.ts), and the API key a call came in on.
  changeSource?: ChangeSource | null;
  apiKeyId?: string;
  // Only on the writer of an import: see lib/server/new-options.ts.
  newOptions?: NewOptions;
};

type ActivityFilterCondition = {
  field: string;
  operator?: string;
  value: string | number | boolean | null;
};

type ActivityFilterInput =
  | ActivityFilterCondition
  | {
      logic?: "AND" | "OR";
      conditions?: ActivityFilterCondition[];
    };

type NoteEntityType = "LEAD" | "OPPORTUNITY" | "ACTIVITY";

type DashboardWidgetInput = {
  title: string;
  type: string;
  config: Record<string, unknown>;
  layout?: {
    w?: number;
    h?: number;
    x?: number;
    y?: number;
  };
  visibility?: "PRIVATE" | "TEAM" | "TENANT";
  sharedWithTeamId?: string | null;
};

type SavedViewInput = {
  name: string;
  module: string;
  filters: Record<string, unknown>;
  tabs?: SmartViewTab[];
  scope?: "PRIVATE" | "SHARED" | "ROLE" | "TENANT_DEFAULT";
  isDefault?: boolean;
  isShared?: boolean;
  isPinned?: boolean;
  density?: "compact" | "comfortable" | "spacious";
  sort?: Record<string, unknown> | null;
  columns?: string[];
  groupBy?: string | null;
  quickActions?: string[];
  sharedUserIds?: string[];
  sharedTeamIds?: string[];
  sharedSalesGroupIds?: string[];
  sharedRoleIds?: string[];
  isArchived?: boolean;
  ownerId?: string;
};

type CustomReportInput = {
  name?: string;
  description?: string | null;
  module?: string;
  config?: Record<string, unknown>;
  chartType?: string;
  isPublic?: boolean;
  isActive?: boolean;
};

type LeadListInput = {
  name?: string;
  description?: string | null;
  type?: "STATIC" | "SMART";
  filters?: LeadFilterInput[] | null;
  leadIds?: string[];
};

type ImportModule = "LEAD" | "OPPORTUNITY" | "ACTIVITY";

type ImportMapping = {
  source: string;
  target: string;
};

type ImportInput = {
  module?: string;
  rows?: Record<string, unknown>[];
  mappings?: ImportMapping[];
  duplicateMode?: "SKIP" | "UPDATE" | "CREATE";
  fileName?: string;
};

type WebhookInput = {
  phoneFormat?: string;
  name?: string;
  url?: string;
  events?: string[];
  secret?: string;
  isActive?: boolean;
  rateLimitPerMinute?: number;
};

type GlobalSearchResults = {
  leads: Array<{ id: string; type: "lead"; name: string; company: string | null; email: string | null; phone: string | null }>;
  opportunities: Array<{ id: string; type: "opportunity"; title: string; amount: number | null; leadName: string | null }>;
  activities: Array<{ id: string; type: "activity"; notes: string | null; leadId: string | null; opportunityId: string | null }>;
  tasks: Array<{ id: string; type: "task"; title: string }>;
  partners: Array<{ id: string; type: "partner"; name: string; company: string | null }>;
  cases: Array<{ id: string; type: "case"; number: number; title: string; name: string | null }>;
  applications: Array<{ id: string; type: "application"; number: string; name: string | null; program: string | null }>;
};

const SEARCH_RESULTS_PER_KIND = 8;

// Cases and applications in the global search are their own lists' search: the same record access,
// hidden fields and module rules. Someone without the module simply gets none.
async function searchCases(user: TenantUser, term: string): Promise<GlobalSearchResults["cases"]> {
  if (!user.tenantId || (user as any).isPartner || !(await isModuleEnabledForTenant(user.tenantId, "SERVICE_DESK"))) return [];
  const { listCasesForTenant } = await import("@/lib/repositories/cases-postgres");
  const { data } = await listCasesForTenant(user, { q: term, limit: SEARCH_RESULTS_PER_KIND });
  return data.map((item: any) => ({ id: item.id, type: "case" as const, number: Number(item.caseNumber), title: item.subject, name: item.requesterName ?? null }));
}

async function searchApplications(user: TenantUser, term: string): Promise<GlobalSearchResults["applications"]> {
  if (!canUseApplications(user as any, "read") || !(await isModuleEnabledForTenant(user.tenantId, "PRODUCT_CATALOG"))) return [];
  const { listApplications } = await import("@/lib/repositories/applications-postgres");
  const { data } = await listApplications(user as any, term, 1, { limit: SEARCH_RESULTS_PER_KIND });
  return data.map((item: any) => ({ id: item.id, type: "application" as const, number: item.applicationNumber, name: item.applicantName ?? null, program: item.programName ?? null }));
}

export async function createAuditLog(
  user: TenantUser,
  action: string,
  entityType: string,
  entityId: string,
  before: unknown,
  after: unknown,
  diff: Record<string, unknown> | null,
  client?: Parameters<typeof pgLeads.createAuditLog>[7]
) {
  return pgLeads.createAuditLog(user, action, entityType, entityId, before, after, diff, client);
}

const AUDIT_SKIP_FIELDS = new Set([
  "tenantId",
  "objectId",
  "createdAt",
  "updatedAt",
  "deletedAt",
  "deletedBy",
  "hash",
  "type",
  "user",
  "lead",
  "opportunity",
  "duration",
  "assignedUserId",
]);

function auditValuesEqual(before: unknown, after: unknown) {
  return JSON.stringify(before ?? null) === JSON.stringify(after ?? null);
}

function buildFieldDiff(before: Record<string, any> | null, after: Record<string, any> | null) {
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  for (const key of keys) {
    if (AUDIT_SKIP_FIELDS.has(key)) continue;
    const beforeValue = before?.[key] ?? null;
    const afterValue = after?.[key] ?? null;
    if (!auditValuesEqual(beforeValue, afterValue)) {
      diff[key] = { before: beforeValue, after: afterValue };
    }
  }
  return diff;
}

// Field permissions (B10, wave 3): the shared module is the only implementation. Updates are
// filtered inside the repositories (which also know the existing record's type); reads and
// history use the same helpers.
function normalizeEntityType(entityType: string) {
  return entityType.toUpperCase() as NoteEntityType;
}

function valueAtPath(record: Record<string, unknown>, field: string) {
  const scoringAliases: Record<string, string> = {
    scoreBand: "predictiveScore.scoreBand",
    scoreValue: "predictiveScore.conversionProbability",
    confidence: "predictiveScore.confidence",
    stallRisk: "predictiveScore.stallRisk",
    conversionProbability: "predictiveScore.conversionProbability",
    winProbability: "predictiveScore.winProbability",
  };
  const parts = field.split(".");
  if (parts.length > 1) {
    const scoped = parts[0].toUpperCase();
    if (!record[parts[0]] && ["LEAD", "OPPORTUNITY", "ACTIVITY"].includes(scoped)) {
      return valueAtPath(record, parts.slice(1).join("."));
    }
  }
  if (scoringAliases[field]) {
    return valueAtPath(record, scoringAliases[field]);
  }
  return field.split(".").reduce<unknown>((current, key) => {
    if (!current || typeof current !== "object") return undefined;
    return (current as Record<string, unknown>)[key];
  }, record);
}

/** `timeZone`: conditionTimeZone's answer for these conditions; a "before" or "after" a day needs it. */
export function automationConditionMatches(record: Record<string, unknown>, nodeData: Record<string, unknown>, timeZone = "UTC"): boolean {
  const conditions = Array.isArray(nodeData.conditions) ? nodeData.conditions : [];
  if (conditions.length > 0) {
    const logic = String(nodeData.conditionLogic ?? nodeData.logic ?? "AND").toUpperCase();
    const checks: boolean[] = conditions.map((condition) => automationConditionMatches(record, condition as Record<string, unknown>, timeZone));
    return logic === "OR" ? checks.some(Boolean) : checks.every(Boolean);
  }

  const [actual, expected] = looseSource(nodeData.field, valueAtPath(record, String(nodeData.field ?? "")), nodeData.value);
  const operator = String(nodeData.operator ?? "equals");
  const expectedValues = Array.isArray(expected) ? expected.map(String) : [];

  if (!nodeData.field) return true;
  if (operator === "contains_data") return actual !== undefined && actual !== null && String(actual).length > 0;
  if (operator === "not_contains_data") return actual === undefined || actual === null || String(actual).length === 0;
  if ((operator === "equals" || operator === "in") && expectedValues.length > 0) return expectedValues.includes(String(actual ?? ""));
  if ((operator === "not_equals" || operator === "not_in") && expectedValues.length > 0) return !expectedValues.includes(String(actual ?? ""));
  const onDay = operator === "equals" || operator === "not_equals" ? isOnDay(actual, expected, timeZone) : null;
  if (onDay !== null) return operator === "equals" ? onDay : !onDay;
  if (operator === "not_equals") return String(actual ?? "") !== String(expected ?? "");
  if (operator === "contains") return String(actual ?? "").toLowerCase().includes(String(expected ?? "").toLowerCase());
  if (operator === "greater_than") return Number(actual) > Number(expected);
  if (operator === "less_than") return Number(actual) < Number(expected);
  if (operator === "greater_than_or_equal") return Number(actual) >= Number(expected);
  if (operator === "less_than_or_equal") return Number(actual) <= Number(expected);
  if (operator === "before" || operator === "after") return isBeforeOrAfter(actual, operator, expected, timeZone);
  return String(actual ?? "").toLowerCase() === String(expected ?? "").toLowerCase();
}

async function getObjectId(user: TenantUser, objectName: string) {
  const existing = await queryOne<{ id: string }>(
    `select id
     from "ObjectDefinition"
     where name = $1 and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'}
     limit 1`,
    user.tenantId ? [objectName, user.tenantId] : [objectName],
  );
  if (existing?.id) return existing.id;

  const supportedObjects = new Map([
    ["lead", "Lead"],
    ["opportunity", "Opportunity"],
    ["activity", "Activity"],
  ]);
  const label = supportedObjects.get(objectName);
  if (!label) throw new Error(`Missing object definition for ${objectName}`);

  return createObjectDefinition(user.tenantId, objectName, label);
}

type LeadFilterCondition = {
  field?: string;
  operator?: string;
  value?: unknown;
};

type LeadFilterInput =
  | LeadFilterCondition
  | {
      logic?: "AND" | "OR";
      conditions?: LeadFilterCondition[];
    };

export async function listLeadsForTenant(
  user: TenantUser,
  page: number,
  limit: number,
  filters: LeadFilterInput[] | null = null,
  options: pgLeads.LeadListOptions = {}
) {
  return pgLeads.listLeadsForTenant(user, page, limit, filters, options);
}

export async function getLeadStatusCountsForTenant(user: TenantUser) {
  return pgLeads.getLeadStatusCountsForTenant(user);
}

export async function createLeadForTenant(user: TenantUser, payload: Record<string, unknown>, idempotencyKey?: string | null, options?: pgLeads.LeadWriteOptions) {
  return options ? pgLeads.createLeadForTenant(user, payload, idempotencyKey, undefined, options) : pgLeads.createLeadForTenant(user, payload, idempotencyKey);
}

export async function getLeadForTenant(user: TenantUser, id: string) {
  return pgLeads.getLeadForTenant(user, id);
}

export async function updateLeadForTenant(
  user: TenantUser,
  id: string,
  payload: Record<string, unknown>,
  options?: pgLeads.LeadWriteOptions
) {
  return options ? pgLeads.updateLeadForTenant(user, id, payload, options) : pgLeads.updateLeadForTenant(user, id, payload);
}

export async function deleteLeadsForTenant(user: TenantUser, ids: string[]) {
  return pgLeads.deleteLeadsForTenant(user, ids);
}

export async function listOpportunityTypesForTenant(user: TenantUser) {
  if (!user.isPlatformAdmin && !(await isFeatureEnabledForTenant(user.tenantId, "opportunityEnabled"))) return []; // ~14 pages use this for filters/dropdowns: empty, not an error
  return pgOpportunities.listOpportunityTypesForTenant(user);
}

export async function listObjectDefinitionsForTenant(user: TenantUser) {
  return query(
    `select id, name, label, description, "isCustom", "createdAt", "updatedAt"
     from "ObjectDefinition"
     where ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'}
     order by label asc`,
    user.tenantId ? [user.tenantId] : [],
  );
}

export async function listOpportunitiesForTenant(user: TenantUser, limit: number) {
  return pgOpportunities.listOpportunitiesForTenant(user, limit);
}

export async function listOpportunitiesForTenantByType(
  user: TenantUser,
  limit: number,
  opportunityTypeId: string | null,
  filters: LeadFilterInput[] | null = null,
  page = 1,
  options: pgOpportunities.OpportunityListOptions = {}
) {
  return pgOpportunities.listOpportunitiesForTenantByType(user, limit, opportunityTypeId, filters, page, options);
}

/** The numbers on the tabs of the Opportunities page. */
export async function countOpportunitiesForTenant(...[user, ...asked]: Parameters<typeof pgOpportunities.countOpportunitiesForTenant>) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgOpportunities.countOpportunitiesForTenant(user, ...asked);
}

export async function getOpportunityBoardForTenant(...[user, ...asked]: Parameters<typeof getOpportunityBoard>) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return getOpportunityBoard(user, ...asked);
}

/** The next cards of one stage on the board. */
export async function getOpportunityBoardCardsForTenant(...[user, ...asked]: Parameters<typeof getOpportunityBoardCards>) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return getOpportunityBoardCards(user, ...asked);
}

export async function getOpportunityForTenant(user: TenantUser, id: string) {
  return pgOpportunities.getOpportunityForTenant(user, id);
}

export async function createOpportunityForTenant(user: TenantUser, payload: Record<string, unknown>, options?: { creatorOwns?: boolean }) {
  return pgOpportunities.createOpportunityForTenant(user, payload, undefined, options);
}

export async function getOpportunityHistoryForTenant(user: TenantUser, opportunityId: string) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgOpportunities.getOpportunityHistoryForTenant(user, opportunityId);
}

export async function listActivityTypesForTenant(user: TenantUser) {
  return pgActivities.listActivityTypesForTenant(user);
}

// System activity types (voice bot plan wave A): looked up by key, created on first use.
export async function ensureSystemActivityType(user: TenantUser, key: pgActivities.SystemActivityKey) {
  return pgActivities.ensureSystemActivityType(user, key);
}

export async function listActivitiesForTenant(
  user: TenantUser,
  limit: number,
  filters: ActivityFilterInput[] | null,
  page = 1,
  options: pgActivities.ActivityListOptions = {},
) {
  return pgActivities.listActivitiesForTenant(user, limit, filters, page, options);
}

export async function createActivityForTenant(user: TenantUser, payload: Record<string, unknown>, options: { system?: boolean; linksChecked?: boolean } = {}) {
  return pgActivities.createActivityForTenant(user, payload, options);
}

export async function updateActivityForTenant(user: TenantUser, id: string, payload: Record<string, unknown>) {
  return pgActivities.updateActivityForTenant(user, id, payload);
}

export async function getOpportunityStatsForTenant(user: TenantUser) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgOpportunities.getOpportunityStatsForTenant(user);
}

export async function getOpportunityStageCountsForTenant(user: TenantUser) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgOpportunities.getOpportunityStageCountsForTenant(user);
}

export async function getActivityStatsForTenant(user: TenantUser) {
  return pgActivities.getActivityStatsForTenant(user);
}

// The lead a saved change is about. Where lead names are hidden, its name is taken out of the change's
// text too (a task's title often has it).
const historyLeadId = (item: any): string => String(item.after?.leadId ?? item.before?.leadId ?? "");

async function leadNamesInHistory(user: TenantUser, items: any[]) {
  const ids = isFieldHidden(user as any, "leads", "name") ? [...new Set(items.map(historyLeadId).filter(Boolean))] : [];
  const rows = ids.length && user.tenantId ? await query<{ id: string; name: string | null }>('select id, name from "Lead" where "tenantId" = $1 and id = any($2::text[])', [user.tenantId, ids]) : [];
  return new Map(rows.map((row) => [row.id, row.name]));
}

export async function getGovernanceHistoryForTenant(
  user: TenantUser,
  entityType: string,
  entityId: string
) {
  const normalizedType = entityType.toUpperCase();
  // A record's history is only for people who can open that record (it used to answer for any
  // id in the tenant). Leads, opportunities and tasks go through their scoped readers; other
  // record types (settings, users, roles...) are admin-only. Not visible → "not found".
  try {
    await assertRecordVisibleForUser(user, normalizedType, entityId);
  } catch {
    throw new Error("HISTORY_NOT_FOUND");
  }
  const historyTypeId = normalizedType === "OPPORTUNITY" ? ((await getOpportunityForTenant(user, entityId)) as any)?.opportunityTypeId ?? null : null;
  const found = await query<any>(
    `select id, action, before, after, diff, "createdAt", "userId", metadata->'source' as source
     from "AuditLog"
     where "entityType" = $1 and "entityId" = $2 and ${user.tenantId ? '"tenantId" = $3' : '"tenantId" is null'}
     order by "createdAt" desc`,
    user.tenantId ? [normalizedType, entityId, user.tenantId] : [normalizedType, entityId],
  );

  // An activity's saved notes can be the words of a message held back from this person (merged-fields.ts).
  const data = normalizedType === "ACTIVITY" ? (await withReadableHistory(user as any, found.map((item) => ({ ...item, entityType: normalizedType, entityId })))) : found;
  const leadNames = await leadNamesInHistory(user, data);
  // Fields hidden from this user by field permissions stay hidden in the history too.
  const stripHidden = (item: any, value: any) => maskHistoryValue(user as any, normalizedType, value, historyTypeId, leadNames.get(historyLeadId(item)));
  const userIds = [...new Set(data.map((item) => item.userId).filter(Boolean))];
  const users = userIds.length
    ? await query<any>(
        `select id, name, email from "User" where id = any($1::text[]) and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'}`,
        user.tenantId ? [userIds, user.tenantId] : [userIds],
      )
    : [];
  const userMap = new Map(users.map((record) => [record.id, record]));
  const [opportunityTypes, activityTypes] = await Promise.all([
    listOpportunityTypesForTenant(user).catch(() => []),
    listActivityTypesForTenant(user).catch(() => []),
  ]);
  const stageMap = new Map(
    (opportunityTypes as any[]).flatMap((type) => [...(type.stages ?? []), ...(type.archivedStages ?? [])].map((stage: any) => [stage.id, stage.label || stage.name || stage.id]))
  );
  const opportunityTypeMap = new Map((opportunityTypes as any[]).map((type) => [type.id, type.name]));
  const activityTypeMap = new Map((activityTypes as any[]).map((type) => [type.id, type.name]));

  return data.map((item) => ({
    id: item.id,
    action: item.action,
    createdAt: item.createdAt,
    user: userMap.get(item.userId) ?? { name: "Unknown User", email: "" },
    // A change made on someone's behalf, such as a voice bot copying its answers (wave E).
    source: item.source && typeof item.source === "object" ? { kind: String(item.source.kind ?? ""), label: String(item.source.label ?? "") } : null,
    valueLabels: {
      stages: Object.fromEntries(stageMap),
      opportunityTypes: Object.fromEntries(opportunityTypeMap),
      activityTypes: Object.fromEntries(activityTypeMap),
    },
    changes: {
      before: stripHidden(item, item.before),
      after: stripHidden(item, item.after),
      diff: stripHidden(item, item.diff),
    },
  }));
}

export async function listAuditLogsForTenant(
  user: TenantUser,
  filters?: {
    entityType?: string;
    entityTypes?: string[];
    entityId?: string;
    action?: string;
    reviewStatus?: string;
    flagged?: boolean;
    legalHold?: boolean;
    dateFrom?: string;
    dateTo?: string;
    // Gap checklist Module 10's "user-level audit of productivity actions" item -- previously
    // no filter anywhere in this stack (repository/API/UI) could answer "what did user X do,"
    // only "what happened to record Y."
    userId?: string;
    // Round-2 plan F8: text search on the server (user name or email, record type or id).
    search?: string;
  }
) {
  const values: unknown[] = [];
  const clauses = [user.tenantId ? (() => {
    values.push(user.tenantId);
    return `"tenantId" = $${values.length}`;
  })() : '"tenantId" is null'];
  if (filters?.entityTypes?.length) {
    values.push(filters.entityTypes.map((t) => t.toUpperCase()));
    clauses.push(`"entityType" = any($${values.length}::text[])`);
  } else if (filters?.entityType) {
    values.push(filters.entityType.toUpperCase());
    clauses.push(`"entityType" = $${values.length}`);
  }
  if (filters?.entityId) {
    values.push(filters.entityId);
    clauses.push(`"entityId" = $${values.length}`);
  }
  if (filters?.action) {
    values.push(filters.action.toUpperCase());
    clauses.push(`action = $${values.length}`);
  }
  // The workspace audit log is for admins; anyone else gets only their own entries, whatever
  // userId they ask for (the API returned every entry to any signed-in user before).
  const auditAdmin = !!((user as any).isTenantAdmin || (user as any).isPlatformAdmin);
  const auditUserId = auditAdmin ? filters?.userId : user.id;
  if (auditUserId) {
    values.push(auditUserId);
    clauses.push(`"userId" = $${values.length}`);
  }
  // "Status" + "anomaly flags" + "retention/legal hold" sub-items -- gap checklist: "audit
  // review workflows".
  if (filters?.reviewStatus) {
    values.push(filters.reviewStatus);
    clauses.push(`"reviewStatus" = $${values.length}`);
  }
  if (filters?.flagged) {
    clauses.push(`flagged = true`);
  }
  if (filters?.legalHold) {
    clauses.push(`"legalHold" = true`);
  }
  if (filters?.dateFrom) {
    values.push(filters.dateFrom);
    clauses.push(`"createdAt" >= $${values.length}`);
  }
  if (filters?.dateTo) {
    values.push(filters.dateTo);
    clauses.push(`"createdAt" <= $${values.length}`);
  }
  const search = filters?.search?.trim();
  if (search) {
    values.push(`%${search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`);
    const p = `$${values.length}`;
    clauses.push(`("entityType" ilike ${p} or "entityId" ilike ${p} or action ilike ${p} or "userId" in (select u.id from "User" u where u.name ilike ${p} or u.email ilike ${p}))`);
  }

  const data = await withReadableHistory(user as any, await query<any>(
    `select id, action, "entityType", "entityId", before, after, diff, metadata, "createdAt", "userId",
            "reviewStatus", "reviewerId", "reviewedBy", "reviewedAt", "reviewNote", flagged, "flagReason", "legalHold"
     from "AuditLog"
     where ${clauses.join(" and ")}
     order by "createdAt" desc
     limit 200`,
    values,
  ));
  const leadNames = await leadNamesInHistory(user, data);
  const userIds = [...new Set(data.flatMap((item: any) => [item.userId, item.reviewerId, item.reviewedBy]).filter(Boolean))];
  const users = userIds.length
    ? await query<any>(
        `select id, name, email from "User" where id = any($1::text[]) and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'}`,
        user.tenantId ? [userIds, user.tenantId] : [userIds],
      )
    : [];
  const userMap = new Map(users.map((record: any) => [record.id, record]));

  return data.map((item: any) => ({
    id: item.id,
    action: item.action,
    entityType: item.entityType,
    entityId: item.entityId,
    createdAt: item.createdAt,
    user: userMap.get(item.userId) ?? { name: "Unknown User", email: "" },
    changes: {
      before: maskHistoryValue(user as any, item.entityType, item.before, undefined, leadNames.get(historyLeadId(item))),
      after: maskHistoryValue(user as any, item.entityType, item.after, undefined, leadNames.get(historyLeadId(item))),
      diff: maskHistoryValue(user as any, item.entityType, item.diff, undefined, leadNames.get(historyLeadId(item))),
    },
    metadata: maskHistoryValue(user as any, item.entityType, item.metadata, undefined, leadNames.get(historyLeadId(item))),
    reviewStatus: item.reviewStatus,
    reviewer: item.reviewerId ? (userMap.get(item.reviewerId) ?? null) : null,
    reviewedBy: item.reviewedBy ? (userMap.get(item.reviewedBy) ?? null) : null,
    reviewedAt: item.reviewedAt,
    reviewNote: item.reviewNote,
    flagged: item.flagged,
    flagReason: item.flagReason,
    legalHold: item.legalHold,
  }));
}

// Whether this user can open the record a note or history entry belongs to: leads, opportunities,
// activities and tasks through their own scoped readers (the same access as their lists).
// Anything else is admin-only. Not visible → "RECORD_NOT_FOUND", the same answer as a missing
// record.
export async function assertRecordVisibleForUser(user: TenantUser, entityType: string, entityId: string) {
  const type = entityType.toUpperCase();
  // A record in a module the user's role (or template) closes can't be opened either (audit, 16 Dec 2026).
  if (!canReadRecordModule(user as any, type)) throw new Error("RECORD_NOT_FOUND");
  let visible = false;
  if (type === "LEAD") visible = !!(await getLeadForTenant(user, entityId));
  else if (type === "OPPORTUNITY") visible = !!(await getOpportunityForTenant(user, entityId));
  else if (type === "ACTIVITY") visible = await pgActivities.isActivityVisibleForTenant(user as any, entityId);
  else if (type === "TASK") visible = !!(await pgTasks.getTaskForTenant(user as any, entityId));
  else visible = !!((user as any).isTenantAdmin || (user as any).isPlatformAdmin);
  if (!visible) throw new Error("RECORD_NOT_FOUND");
}

export async function listNotesForTenant(
  user: TenantUser,
  entityType: string,
  entityId: string
) {
  const normalizedType = normalizeEntityType(entityType);
  // Notes are only for people who can open the record (any id in the tenant worked before).
  await assertRecordVisibleForUser(user, normalizedType, entityId);
  const data = await query<any>(
    `select ${pgNotes.NOTE_COLUMNS}
     from "Note"
     where "entityType" = $1 and "entityId" = $2 and ${user.tenantId ? '"tenantId" = $3' : '"tenantId" is null'}
     order by "isPinned" desc, "createdAt" desc`,
    user.tenantId ? [normalizedType, entityId, user.tenantId] : [normalizedType, entityId],
  );
  const authorIds = [...new Set(data.map((item) => item.authorId).filter(Boolean))];
  const users = authorIds.length
    ? await query<any>(
        `select id, name, email from "User" where id = any($1::text[]) and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'}`,
        user.tenantId ? [authorIds, user.tenantId] : [authorIds],
      )
    : [];
  const userMap = new Map(users.map((item: any) => [item.id, item]));

  return data.map((item: any) => ({
    id: item.id,
    content: hideContactsInText(user as any, item.content),
    isPinned: item.isPinned ?? false,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    author: userMap.get(item.authorId) ?? { id: item.authorId, name: "Unknown User", email: "" },
  }));
}

export async function createNoteForTenant(
  user: TenantUser,
  entityType: string,
  entityId: string,
  content: string,
  mentions?: unknown,
) {
  const normalizedType = normalizeEntityType(entityType);
  await assertRecordVisibleForUser(user, normalizedType, entityId);
  // A "View only" role reads notes but can't add them (audit, 16 Dec 2026).
  assertCanWriteNotes(user as any, normalizedType);
  const now = new Date().toISOString();
  const data = await queryOne<any>(
    `insert into "Note" (
       id, "tenantId", "entityType", "entityId", content, "authorId", mentions, "isPinned", "createdAt", "updatedAt"
     ) values ($1, $2, $3, $4, $5, $6, $7, false, $8, $8)
     returning id, content, "authorId", "isPinned", "createdAt", "updatedAt"`,
    [randomUUID(), user.tenantId, normalizedType, entityId, content, user.id, [], now],
  );
  if (!data) throw new Error("NOTE_CREATE_FAILED");

  await createAuditLog(user, "CREATE", "NOTE", data.id, null, data, null);
  const told = await tellMentioned(user, data.id, normalizedType, entityId, mentions);

  return {
    ...data,
    ...told,
    author: { id: user.id, name: user.name ?? "Unknown User", email: user.email ?? "" },
  };
}

// Tells the people a note names. The note is saved by then, so a failure here never loses it.
async function tellMentioned(user: TenantUser, noteId: string, entityType: string, entityId: string, mentions: unknown): Promise<{ notTold: string[] }> {
  if (mentions === undefined || (entityType !== "LEAD" && entityType !== "OPPORTUNITY")) return { notTold: [] };
  return saveMentions({
    author: user, noteId, entityType, entityId, ids: mentionIdsFrom(mentions, user.id),
    open: async (viewer) => {
      await assertRecordVisibleForUser(viewer, entityType, entityId);
      const record: any = entityType === "LEAD" ? await getLeadForTenant(viewer, entityId) : await getOpportunityForTenant(viewer, entityId);
      return String((entityType === "LEAD" ? record?.name : record?.title) ?? "");
    },
  }).catch((error) => {
    console.error("NOTE_MENTIONS_FAILED", redactForLog(error));
    return { notTold: [] };
  });
}

// The record type a note belongs to, for the "View only roles can't change notes" rule.
async function assertNoteWritable(user: TenantUser, noteId: string) {
  const note = await queryOne<{ entityType: string }>(
    `select "entityType" from "Note" where id = $1 and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'} limit 1`,
    user.tenantId ? [noteId, user.tenantId] : [noteId],
  );
  if (note) assertCanWriteNotes(user as any, note.entityType);
}

export async function updateNoteForTenant(user: TenantUser, noteId: string, content: string, mentions?: unknown) {
  await assertNoteWritable(user, noteId);
  const data = await pgNotes.updateNoteContent(user, noteId, (stored) => restoreContactsInText(user as any, stored, content));
  const told = await tellMentioned(user, noteId, data.entityType, data.entityId, mentions);
  return {
    ...data,
    ...told,
    content: hideContactsInText(user as any, data.content),
    author: { id: user.id, name: user.name ?? "Unknown User", email: user.email ?? "" },
  };
}

export async function deleteNoteForTenant(user: TenantUser, noteId: string) {
  await assertNoteWritable(user, noteId);
  await pgNotes.deleteNote(user, noteId);
}

export async function toggleNotePinForTenant(user: TenantUser, noteId: string) {
  const existing = await queryOne<any>(
    `select id, "isPinned", "entityType", "entityId"
     from "Note"
     where id = $1 and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'}
     limit 1`,
    user.tenantId ? [noteId, user.tenantId] : [noteId],
  );
  if (!existing) throw new Error("NOTE_NOT_FOUND");
  // Pinning is for people who can open the note's record.
  try {
    await assertRecordVisibleForUser(user, existing.entityType, existing.entityId);
  } catch {
    throw new Error("NOTE_NOT_FOUND");
  }
  assertCanWriteNotes(user as any, existing.entityType);
  const data = await pgNotes.setNotePinned(user, noteId, !existing.isPinned);

  return {
    ...data,
    content: hideContactsInText(user as any, data.content),
    author: { id: user.id, name: user.name ?? "Unknown User", email: user.email ?? "" },
  };
}

export async function listDashboardWidgetsForTenant(user: TenantUser) {
  return pgReportsDashboards.listDashboardWidgetsForTenant(user);
}

export async function createDashboardWidgetForTenant(user: TenantUser, input: DashboardWidgetInput) {
  return pgReportsDashboards.createDashboardWidgetForTenant(user, input);
}

export async function seedDashboardPresetForTenant(user: TenantUser, persona?: string | null) {
  const selectedPersona = normalizeDashboardPersona(user, persona);
  const existingWidgets = await listDashboardWidgetsForTenant(user);
  const existingTitles = new Set(existingWidgets.map((widget: any) => widget.title));
  const presets = getDashboardPresetWidgets(selectedPersona);
  const created = [];

  for (const preset of presets) {
    if (existingTitles.has(preset.title)) continue;
    created.push(await createDashboardWidgetForTenant(user, preset));
  }

  return {
    persona: selectedPersona,
    created,
    widgets: await listDashboardWidgetsForTenant(user),
  };
}

export async function updateDashboardWidgetForTenant(
  user: TenantUser,
  id: string,
  input: Partial<DashboardWidgetInput>
) {
  return pgReportsDashboards.updateDashboardWidgetForTenant(user, id, input);
}

export async function deleteDashboardWidgetForTenant(user: TenantUser, id: string) {
  return pgReportsDashboards.deleteDashboardWidgetForTenant(user, id);
}

export async function getDashboardWidgetForTenant(user: TenantUser, id: string) {
  return pgReportsDashboards.getDashboardWidgetForTenant(user, id);
}

// Gap checklist Module 17, item 4 (advanced dashboard builder: cross-filtering/drill-down).
// Deliberately scoped to the two module-backed widget shapes where a single, unambiguous
// filterable field already exists: LEADS (status/source, whichever the clicked BAR was grouped
// by) and OPPORTUNITIES (always stage name). ACTIVITIES and every report-backed widget (19
// structurally different report shapes, each with its own grouping semantics) are excluded --
// applying a filter correctly to all of them would need per-report filtering logic, not a
// generic mechanism, so this stays an honest STAT/BAR-only feature rather than a broken
// promise of universal drill-down.
export type DashboardCrossFilter = { module: "LEADS" | "OPPORTUNITIES"; field: string; value: string } | null;

// `requested`: the dashboard's own dates, owner and team (#289). A widget uses the ones it can follow
// (lib/report-widget.ts widgetFilterSupport) and says on screen when it can't.
export async function getDashboardWidgetDataForTenant(user: TenantUser, id: string, crossFilter: DashboardCrossFilter = null, requested: ReportFilters = NO_REPORT_FILTERS) {
  const widget = await getDashboardWidgetForTenant(user, id);

  if (!widget) {
    return null;
  }

  // Records of a switched-off module, or of one this person's role can't open (#174).
  const dataset = widgetDataset(widget);
  const status = dataset ? datasetStatus(user as any, dataset) : "open";
  if (dataset && status !== "open") {
    const name = datasetName(dataset);
    throw new AccessDeniedError(status === "off" ? `${name[0].toUpperCase()}${name.slice(1)} are switched off in this workspace.` : `Your role can't open ${name}.`, "WIDGET_DATASET_CLOSED");
  }

  const support = widgetFilterSupport(widget, user);
  const filters: ReportFilters = {
    ...(support.dates ? { from: requested.from, to: requested.to } : { from: null, to: null }),
    ...(support.owner ? { ownerIds: requested.ownerIds, teamId: requested.teamId } : { ownerIds: null, teamId: null }),
  };
  return limitWidgetData(widget.type, await withWidgetTimeout(readWidgetData(user, widget, crossFilter, filters)));
}

// One slow widget gives up on its own (#294); the database stops its query soon after.
async function withWidgetTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("WIDGET_TIMEOUT")), WIDGET_TIMEOUT_MS); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function readWidgetData(user: TenantUser, widget: any, crossFilter: DashboardCrossFilter, filters: ReportFilters): Promise<any> {
  const reportKey = String((widget.config as any)?.reportKey ?? "");
  if (reportKey) {
    return getReportBackedWidgetData(user, widget, filters);
  }

  // Gap checklist Module 16's app-backed reports, "expose ... through ... widgets" half --
  // the piece the original pass explicitly left unattempted (see the comment above
  // marketplace-postgres.ts's App-backed report datasets section). Built per explicit user
  // decision, reusing the exact same STAT/BAR/TABLE rendering every other widget source
  // already has -- no new chart type.
  const savedReportId = (widget.config as any)?.savedReportId;
  if (savedReportId) {
    const { getDesignedPartForTenant } = await import("@/lib/server/designed-reports");
    const { kind, title } = (widget.config as any)?.part ?? {};
    const people = { ...(filters.ownerIds?.length === 1 ? { owner: filters.ownerIds[0] } : {}), ...(filters.teamId ? { team: filters.teamId } : {}) };
    return { ...(await getDesignedPartForTenant(user, String(savedReportId), { kind, title }, filters)), people };
  }
  const appReportKey = String((widget.config as any)?.appReportKey ?? "");
  if (appReportKey) {
    return getAppReportBackedWidgetData(user, widget);
  }

  const moduleName = String((widget.config as any)?.module ?? "").toUpperCase();
  // Made of stages, like the reports of them (lib/report-access.ts): closed when the stage is hidden.
  const byStage = widget.type === "FUNNEL" || widget.type === "SANKEY" || (moduleName === "OPPORTUNITIES" && (widget.type === "BAR" || crossFilter?.module === moduleName));
  if (byStage && isFieldHidden(user as any, "opportunities", "stageId")) throw new AccessDeniedError("This shows the stages of opportunities, which your role can't see.", "WIDGET_FIELD_HIDDEN");

  const metric = String((widget.config as any)?.metric ?? "COUNT").toUpperCase();
  const activeFilter = crossFilter && crossFilter.module === moduleName ? crossFilter : null;

  if (widget.type === "STAT") {
    if (moduleName === "LEADS") {
      if (!activeFilter) return countWidgetRecords(user, "lead", filters);
      return countWidgetRecords(user, "lead", filters, (bind) => leadWidgetCondition(user, activeFilter, bind));
    }

    if (moduleName === "OPPORTUNITIES") {
      const stageFilters = (widget.config as any)?.filters?.stage;
      return countWidgetRecords(user, "opportunity", filters, (bind) => {
        const conditions = ["true"];
        if (stageFilters?.isWon === false) conditions.push(`not coalesce(sd."isWon", false)`);
        if (stageFilters?.isLost === false) conditions.push(`not (coalesce(sd."isClosed", false) and not coalesce(sd."isWon", false))`);
        if (activeFilter) conditions.push(`coalesce(sd.name, 'Unassigned') = ${bind(activeFilter.value)}`);
        return conditions.join(" and ");
      });
    }

    if (moduleName === "ACTIVITIES") return countWidgetRecords(user, "activity", filters);

    return 0;
  }

  if (widget.type === "FUNNEL") {
    const stats = await pgOpportunities.getOpportunityStatsForTenant(user, await reportFilterWhere(user, "opportunity", filters));
    return stats.map(({ stage, count, value, isWon, isClosed, isLost }) => ({ stage, count, value, isWon, isClosed, isLost }));
  }

  // Gap checklist Module 17's chart-library expansion, "sankey diagram" sub-item -- visualizing
  // source->stage flow (per explicit user direction). Reuses recharts' own built-in `Sankey`
  // component (already ships with the pre-existing `recharts` dependency, confirmed by reading
  // its actual type definitions before assuming a new `d3-sankey`-class package was needed --
  // it wasn't) -- no new dependency added. Data reuses `listOpportunitiesForTenant`'s already-
  // decorated rows (`opportunity.lead`/`opportunity.stage` are joined in-memory there already),
  // the same source this widget's own BAR/FUNNEL siblings already read from.
  if (widget.type === "SANKEY") {
    // Counted in SQL over every visible opportunity (wave 3, B1); nodes keep their old order (most
    // recent first).
    const scoped = await scopedRecordsSql(user, "opportunity", filters, `"leadId", "stageId", "createdAt"`);
    // A hidden Source counts as empty ("Unknown"), as in the bar widget (leadWidgetField).
    const source = isFieldHidden(user as any, "leads", "source") ? "null::text" : "l.source";
    const flows = sourcesAsOne(await query<{ source: string; stage: string; value: number; lastAt: string }>(
      `select coalesce(${source}, 'Unknown') as source, coalesce(sd.name, 'Unassigned') as stage, count(*)::int as value, max(o."createdAt") as "lastAt"
       from (${scoped.sql}) o
       left join "Lead" l on l.id = o."leadId"
       left join "StageDefinition" sd on sd.id = o."stageId"
       group by 1, 2`,
      scoped.values,
    ), "source", "stage");
    const latestFirst = (key: "source" | "stage") => {
      const latest = new Map<string, number>();
      for (const flow of flows) latest.set(flow[key], Math.max(latest.get(flow[key]) ?? 0, new Date(flow.lastAt).getTime()));
      return [...latest.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
    };
    const sourceNames = latestFirst("source");
    const stageNames = latestFirst("stage");
    const nodes = [...sourceNames, ...stageNames].map((name) => ({ name }));
    const links = flows.map((flow) => ({ source: sourceNames.indexOf(flow.source), target: sourceNames.length + stageNames.indexOf(flow.stage), value: flow.value }));
    return { nodes, links };
  }

  // Gap checklist Module 17's chart-library expansion, "pivot table" sub-item -- row dimension +
  // column dimension + aggregation, reusing the semantic metric layer's own object/field/
  // aggregation model (per explicit user direction). A pivot widget references an existing
  // Metric (its own `groupBy` becomes the pivot's row dimension) plus one additional column
  // dimension picked at widget-creation time -- not a second query-definition UI.
  if (widget.type === "PIVOT") {
    const pivotConfig = (widget.config as any)?.pivot;
    if (!pivotConfig?.metricId || !pivotConfig?.columnGroupBy) return { rowLabels: [], columnLabels: [], cells: {} };
    const { getMetricForTenant } = await import("@/lib/server/metrics");
    const { executePivotQueryForTenant } = await import("@/lib/server/reporting-query");
    const metric = await getMetricForTenant(user, pivotConfig.metricId);
    if (!metric?.groupBy) return { rowLabels: [], columnLabels: [], cells: {} };
    const definition = {
      root: metric.root,
      aggregation: metric.aggregation,
      aggregateField: metric.aggregateField,
      filters: metric.filters,
      rowGroupBy: metric.groupBy,
      columnGroupBy: pivotConfig.columnGroupBy,
    };
    const result = await (hasReportFilters(filters) ? executePivotQueryForTenant(user, definition, filters) : executePivotQueryForTenant(user, definition));
    return { ...result, rowField: `${metric.groupBy.object}.${metric.groupBy.field}` };
  }

  if (widget.type === "TREND") {
    const kind = ({ LEADS: "lead", OPPORTUNITIES: "opportunity", ACTIVITIES: "activity" } as const)[moduleName];
    if (!kind) return [];
    // The dashboard's dates, or else the last 7 days, in the workspace's time zone, counted in SQL
    // over every visible record by the day it was created.
    const timeZone = await getTenantTimeZone(user.tenantId);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const range = trendRange(filters, today);
    const scoped = await scopedRecordsSql(user, kind, { ...filters, from: range.from, to: range.to }, '"createdAt"', { dateExpression: '"createdAt"', timeZone });
    const rows = await query<{ day: string; count: number }>(
      `select ${timeZoneBucketSql('"createdAt"', range.grain, `$${scoped.values.length + 1}`)} as day, count(*)::int as count from (${scoped.sql}) r group by 1`,
      [...scoped.values, timeZone],
    );
    const counts = new Map(rows.map((row) => [row.day, row.count]));
    return trendBuckets(range).map((day) => ({ group: day.split("-").reverse().join("/"), value: counts.get(day) ?? 0 }));
  }

  if (widget.type === "NBA") {
    // Dynamic import to avoid a circular import -- next-best-action.ts already imports
    // createAuditLog/automationConditionMatches from this file (same pattern communications.ts
    // uses to reach back into automations-postgres.ts).
    const { listRecommendationsForOwner } = await import("@/lib/server/next-best-action");
    const recommendations = await listRecommendationsForOwner(user, user.id);
    // listRecommendationsForOwner returns raw recommendation rows with no lead/opportunity
    // name join (the table only stores recordType/recordId) -- capped small by the tenant's
    // own maxVisibleRecommendationsPerUser (default 5), so an individual lookup per row here
    // is not a real N+1 risk.
    return Promise.all(
      recommendations.map(async (rec: any) => {
        const record = !(await canOpenLinked(user as any, rec.recordType === "OPPORTUNITY" ? "OPPORTUNITY" : "LEAD", rec.recordId)) ? null : rec.recordType === "OPPORTUNITY"
          ? await pgOpportunities.getOpportunityForTenant(user, rec.recordId).catch(() => null)
          : await pgLeads.getLeadForTenant(user, rec.recordId).catch(() => null);
        return {
          id: rec.id,
          recordType: rec.recordType,
          recordId: rec.recordId,
          recordName: (record as any)?.name ?? (record as any)?.title ?? "Unknown record",
          actionType: rec.actionType,
          reason: rec.reason,
          score: rec.score,
        };
      }),
    );
  }

  if (widget.type === "BAR") {
    if (moduleName === "LEADS") {
      // Counted in SQL over every visible lead (the newest 500 before), most recent group first.
      const groupField = leadWidgetField(user, String((widget.config as any)?.groupBy ?? "status") === "source" ? "source" : "status");
      const scoped = await scopedRecordsSql(user, "lead", filters, `status, source, "createdAt"`);
      const values = [...scoped.values];
      const filter = activeFilter ? ` where ${leadWidgetCondition(user, activeFilter, (value) => `$${values.push(value)}`)}` : "";
      const rows = await query<{ group: string; value: number }>(
        `select coalesce(${groupField}, 'Unknown') as "group", count(*)::int as value from (${scoped.sql}) l${filter} group by 1 order by max("createdAt") desc`,
        values,
      );
      return groupField === '"source"' ? sourcesAsOne(rows, "group") : rows;
    }

    if (moduleName === "OPPORTUNITIES") {
      // Computed inline (rather than delegating to getOpportunityStatsForTenant, which BAR used
      // before) so the active cross-filter can narrow the same raw rows STAT uses -- the result
      // is identical to before when no filter is active, since BAR only ever consumed `.count`.
      // Counted in SQL over every visible opportunity (the newest 500 before), in stage order.
      const scoped = await scopedRecordsSql(user, "opportunity", filters, '"stageId"');
      const values = [...scoped.values];
      const filter = activeFilter ? ` where coalesce(sd.name, 'Unassigned') = $${values.push(activeFilter.value)}` : "";
      const rows = await query<{ group: string; value: number; order: number }>(
        `select coalesce(sd.name, 'Unassigned') as "group", count(*)::int as value, min(coalesce(sd."order", ${Number.MAX_SAFE_INTEGER}))::float8 as "order"
         from (${scoped.sql}) o left join "StageDefinition" sd on sd.id = o."stageId"${filter}
         group by 1`,
        values,
      );
      return rows.sort((a, b) => Number(a.order) - Number(b.order)).map(({ group, value }) => ({ group, value }));
    }

    if (moduleName === "ACTIVITIES") {
      const activityStats = await pgActivities.getActivityStatsForTenant(user, await reportFilterWhere(user, "activity", filters));
      return activityStats.byType.map((item) => ({ group: item.type, value: item.count }));
    }
  }

  return [];
}

// Gap checklist Module 16's app-backed reports, "expose ... through ... widgets" half -- reuses
// getAppReportData's own permission check (install status + "reports":"read"/"write" grant) and
// TTL cache entirely; this only reshapes its {rows, columnSchema} into whatever the widget's own
// chart type expects. Dynamic import to avoid a circular import (marketplace-postgres.ts imports
// createAuditLog from this file), same pattern the call_app_action node's invokeAppAction import
// already uses.
async function getAppReportBackedWidgetData(user: TenantUser, widget: any) {
  const marketplace = await import("@/lib/repositories/marketplace-postgres");
  const appId = String(widget.config?.appReportAppId ?? "");
  const reportKey = String(widget.config?.appReportKey ?? "");
  const result = await marketplace.getAppReportData(user, appId, reportKey);
  const rows = Array.isArray(result.rows) ? (result.rows as Record<string, unknown>[]) : [];

  if (widget.type === "STAT") {
    const metric = String(widget.config?.metric ?? "__count__");
    if (metric === "__count__") return rows.length;
    // A column the app marks as a rate or percentage, or that is named like one, has no total.
    const column = (Array.isArray(result.columnSchema) ? result.columnSchema : []).find((item: any) => item?.key === metric) as { type?: string } | undefined;
    if (isNotAdditive(metric, column?.type)) return rows.length === 1 && Number.isFinite(Number(rows[0][metric] ?? NaN)) ? Number(rows[0][metric]) : null;
    return rows.reduce((sum, row) => sum + (Number(row[metric]) || 0), 0);
  }

  if (widget.type === "BAR") {
    const columns = Array.isArray(result.columnSchema) ? result.columnSchema : [];
    const groupField = String(widget.config?.groupField ?? columns[0]?.key ?? "");
    const valueField = String(widget.config?.valueField ?? columns[1]?.key ?? "");
    return rows.map((row) => ({ group: String(row[groupField] ?? "Unknown"), value: Number(row[valueField]) || 0 }));
  }

  // TABLE (and any other type this widget might be created as) -- raw rows, same shape
  // TableWidget already renders for every other data source (columns auto-derived from keys).
  return rows;
}

// The workspace's own first-response limit applies. Widgets made before it existed all carry the old
// fixed 24 hours, which no screen ever let anyone choose, so that isn't a choice to keep.
function widgetResponseHours(widget: any): number | undefined {
  const hours = Number(widget.config?.thresholdHours);
  return hours > 0 && hours !== 24 ? hours : undefined;
}

async function getReportBackedWidgetData(user: TenantUser, widget: any, filters: ReportFilters): Promise<any> {
  const reports = await import("@/lib/server/inbuilt-reports");
  const reportKey = String(widget.config?.reportKey ?? "");
  const metric = String(widget.config?.metric ?? "count");

  if (reportKey === "sla_response_breaches") {
    const report = await reports.getSlaResponseBreachReportForTenant(user, widgetResponseHours(widget), filters);
    if (widget.type === "STAT") return reportFigure(reportKey, report, report.rows, metric);
    return widgetBars(report.rows, metric, (row) => row.ownerName);
  }

  if (reportKey === "rep_performance") {
    const report = await reports.getRepPerformanceReportForTenant(user, filters);
    if (widget.type === "STAT") return widgetTotal(reportKey, report.rows, metric);
    // The highest by the measure shown (the report's own order is by won deals).
    return topBars(widgetBars(report.rows, metric, (row) => row.repName), Number(widget.config?.limit ?? 5));
  }

  if (reportKey === "reassignment_impact") {
    const report = await reports.getReassignmentImpactReportForTenant(user, widgetResponseHours(widget), filters);
    if (widget.type === "STAT") return reportFigure(reportKey, report, report.rows, metric);
    return widgetBars(report.rows, metric, (row) => row.bucket);
  }

  if (reportKey === "activity_call_volume_trends") {
    const report = await reports.getActivityCallVolumeTrendReportForTenant(user, filters.from ? trendRange(filters, new Date().toISOString().slice(0, 10)).grain : "day", null, null, filters);
    if (widget.type === "STAT") return reportFigure(reportKey, report, report.rows, metric);
    return widgetBars(report.rows, metric, (row) => String(row.periodStart).slice(0, 10));
  }

  if (reportKey === "commission_payout_summary") {
    // A partner's own widgets show only their own rows; the report itself stays closed to partners.
    const { getOwnCommissionSummary, isPartnerLogin } = await import("@/lib/server/partner-own-commission");
    const report = isPartnerLogin(user) ? await getOwnCommissionSummary(user) : await reports.getCommissionPayoutSummaryReportForTenant(user);
    if (metric === "payoutStatusCounts") {
      const counts = Object.entries(report.payoutStatusCounts).map(([group, value]) => ({ group, value }));
      return widget.type === "STAT" ? counts.reduce((sum, item) => sum + item.value, 0) : counts;
    }
    if (widget.type === "STAT") return reportFigure(reportKey, report, report.rows, metric);
    return widgetBars(report.rows, metric, (row) => row.partnerName);
  }

  if (reportKey === "data_quality") {
    const report = await reports.getDataQualityReportForTenant(user, Number(widget.config?.staleDays ?? 30), filters);
    // One lead can have several problems, so the list of problems has no total of its own.
    if (widget.type === "STAT") return widgetRowValue(report.totals, metric);
    return report.issues.map((issue: any) => ({ group: issue.label, value: issue.count }));
  }

  if (reportKey === "predictive_scoring") {
    return getPredictiveScoringWidgetData(user, widget.type, metric, filters);
  }

  // Gap checklist Module 17, item 4/25 (new chart types + embedded analytics surfaces): wires
  // real data from this session's new reports into the new PIE/STACKED_BAR/TABLE/HEATMAP widget
  // types, rather than leaving them reachable only with placeholder/empty data.
  if (reportKey === "marketing_attribution_summary") {
    const model = String(widget.config?.model ?? "LINEAR").toUpperCase() as any;
    const report = await reports.getMarketingAttributionSummaryReportForTenant(user, model);
    if (widget.type === "STAT") return report.bySource.length;
    return report.bySource.slice(0, Number(widget.config?.limit ?? 8)).map((row: any) => ({ group: row.source, value: row.credit }));
  }

  if (reportKey === "sender_reputation") {
    const report = await reports.getSenderReputationReportForTenant(user, Number(widget.config?.days ?? 30));
    if (widget.type === "STAT") return reportFigure(reportKey, report, report.byChannel, metric);
    return report.byChannel.map((row: any) => ({ group: row.channel, sent: row.sent, failed: row.failed, bounced: row.bounced }));
  }

  if (reportKey === "funnel_explorer") {
    const { getFunnelExplorerForTenant } = reports;
    const report = await getFunnelExplorerForTenant(user, String(widget.config?.segment ?? "SOURCE").toUpperCase() as any, filters);
    if (widget.type === "STAT") return report.reEntryCount;
    if (widget.type === "TABLE") return report.segments;
    return report.stageAging.map((row: any) => ({ stage: row.stageName, count: row.openCount, isWon: false, isClosed: false, isLost: false })); // open ones only
  }

  if (reportKey === "campaign_roi") {
    const report = await reports.getCampaignRoiReportForTenant(user);
    if (widget.type === "STAT") return report.journeys.length;
    return report.journeys.slice(0, Number(widget.config?.limit ?? 10));
  }

  if (reportKey === "cohort_funnel_progression") {
    const report = await reports.getCohortReportForTenant(user, "month", String(widget.config?.dimension ?? "CREATED_DATE").toUpperCase() as any, filters);
    if (widget.type === "STAT") return report.rows.length;
    // Heatmap grid: cohort (row) x stage (col), cell value = reach rate percent.
    return report.rows.flatMap((cohortRow: any) =>
      cohortRow.stages.map((stage: any) => ({
        row: cohortRow.cohortLabel,
        col: stage.stageName,
        value: stage.reachRate === null || stage.reachRate === undefined ? null : Math.round(stage.reachRate * 100),
      })),
    );
  }

  return widget.type === "STAT" ? 0 : [];
}

// --- Dashboard widgets counted in SQL (round-2 plan wave 3, B1) ---
// Every record the viewer can see (record access, as the lists), not the newest 500. A field the
// viewer's field permissions hide counts as empty ("Unknown"), the same as the masked list rows.
const LEAD_WIDGET_FIELDS = new Set(["status", "source"]);

function leadWidgetField(user: TenantUser, field: string) {
  if (!LEAD_WIDGET_FIELDS.has(field) || fieldPermissionMap(user, "leads", null)[field] === "hidden") return "null::text";
  return `"${field}"`;
}

function leadWidgetCondition(user: TenantUser, { field, value }: { field: string; value: unknown }, bind: (value: unknown) => string) {
  const sql = `coalesce(${leadWidgetField(user, field)}, 'Unknown')`;
  return field === "source" ? `${sourceKeySql(sql)} = ${sourceKeySql(`${bind(value)}::text`)}` : `${sql} = ${bind(value)}`;
}

/** Counted groups in which "Website" and "website " are one source, in the order the first of them had. `also`: what else makes a group. */
function sourcesAsOne<T extends { value: number; lastAt?: string }>(rows: T[], source: keyof T, also?: keyof T): T[] {
  const name = oneSpelling(rows.map((row) => row[source]), rows.map((row) => row.value)), groups = new Map<string, T>();
  for (const row of rows) {
    const label = name(row[source]) ?? "Unknown", key = JSON.stringify([label.toLowerCase(), also ? row[also] : null]), had = groups.get(key);
    if (!had) groups.set(key, { ...row, [source]: label });
    else Object.assign(had, { value: had.value + row.value }, row.lastAt && new Date(row.lastAt) > new Date(had.lastAt!) ? { lastAt: row.lastAt } : {});
  }
  return [...groups.values()];
}

async function countWidgetRecords(user: TenantUser, kind: ReportRecordKind, filters: ReportFilters, condition?: (bind: (value: unknown) => string) => string) {
  const scoped = await scopedRecordsSql(user, kind, filters, kind === "opportunity" ? '"stageId"' : "id");
  const values = [...scoped.values];
  const bind = (value: unknown) => `$${values.push(value)}`;
  const where = condition ? ` where ${condition(bind)}` : "";
  const join = kind === "opportunity" ? ' left join "StageDefinition" sd on sd.id = r."stageId"' : "";
  const row = await queryOne<{ count: number }>(`select count(*)::int as count from (${scoped.sql}) r${join}${where}`, values);
  return row?.count ?? 0;
}

async function visibleRecordScores(user: TenantUser, kind: "lead" | "opportunity", filters: ReportFilters) {
  const scoped = await scopedRecordsSql(user, kind, filters, "id");
  const recordType = kind === "lead" ? "LEAD" : "OPPORTUNITY";
  return query<any>(
    `select rs."scoreBand", rs."fitScore", rs."stallRisk", rs."conversionProbability"
     from (${scoped.sql}) r join "RecordScore" rs on rs."recordId" = r.id and rs."recordType" = '${recordType}' and rs."tenantId" ${user.tenantId ? `= $${scoped.values.length + 1}` : "is null"}`,
    user.tenantId ? [...scoped.values, user.tenantId] : scoped.values,
  );
}

async function getPredictiveScoringWidgetData(user: TenantUser, widgetType: string, metric: string, filters: ReportFilters) {
  // Model scoring is off: the widget renders empty (a number for STAT, no rows otherwise).
  if (!isModelScoringEnabled()) return widgetType === "STAT" ? 0 : [];
  // Every visible record's score (it asked for 5,000 records and got 1,000 before wave 3).
  const [leadScores, opportunityScores] = await Promise.all([visibleRecordScores(user, "lead", filters), visibleRecordScores(user, "opportunity", filters)]);
  const allScores = [...leadScores, ...opportunityScores];
  // The average over the leads that have a chance to convert; none of them means no average.
  const averageOf = (scores: any[]) => {
    const known = scores.map((score) => score.conversionProbability).filter((value) => value !== null && value !== undefined).map(Number);
    return known.length ? Math.round(known.reduce((sum, value) => sum + value, 0) / known.length) : null;
  };

  const countByBand = (scores: any[]) => {
    const counts = new Map<string, number>([
      ["HOT", 0],
      ["WARM", 0],
      ["COLD", 0],
      ["RISK", 0],
    ]);
    for (const score of scores) counts.set(score.scoreBand, (counts.get(score.scoreBand) ?? 0) + 1);
    return [...counts.entries()].map(([group, value]) => ({ group, value }));
  };

  if (widgetType === "STAT") {
    if (metric === "hotLeads") return leadScores.filter((score: any) => score.scoreBand === "HOT").length;
    if (metric === "highRiskOpportunities") return opportunityScores.filter((score: any) => score.scoreBand === "RISK").length;
    if (metric === "staleHighFitLeads") {
      return leadScores.filter((score: any) => Number(score.fitScore ?? 0) >= 70 && Number(score.stallRisk ?? 0) >= 60).length;
    }
    if (metric === "avgConversionProbability") {
      return averageOf(leadScores);
    }
    return allScores.length;
  }

  if (metric === "opportunityScoreDistribution") return countByBand(opportunityScores);
  if (metric === "scoreToConversionPerformance") {
    return countByBand(leadScores).map((bucket) => {
      return { group: bucket.group, value: averageOf(leadScores.filter((score: any) => score.scoreBand === bucket.group)) };
    });
  }
  return countByBand(leadScores);
}

// Gap checklist Module 17's advanced dashboard builder, "export/schedule for a whole dashboard"
// sub-item -- per explicit user direction, one combined PDF. A "dashboard" here is a
// DashboardTab -- exports every widget the viewer owns on that tab (never another user's shared
// widgets, matching the exact tab-membership rule the client itself already uses:
// `(widget.tabId ?? defaultTabId) === tabId`), rendering each widget's already-computed data
// through `getDashboardWidgetDataForTenant` unchanged -- no second data-fetching path.
export async function exportDashboardTabPdfForTenant(user: TenantUser, tabId: string, filters: ReportFilters = NO_REPORT_FILTERS): Promise<{ tabName: string; buffer: Buffer }> {
  const { listDashboardTabsForTenant } = await import("@/lib/repositories/dashboard-tabs-postgres");
  const { renderDashboardTabPdf } = await import("@/lib/server/report-pdf");

  const tabs = await listDashboardTabsForTenant(user);
  const tab = tabs.find((item: any) => item.id === tabId);
  if (!tab) throw new Error("DASHBOARD_TAB_NOT_FOUND");
  const defaultTabId = tabs.find((item: any) => item.isDefault)?.id ?? tabs[0]?.id ?? null;

  const allWidgets = await listDashboardWidgetsForTenant(user);
  const tabWidgets = allWidgets.filter((widget: any) => widget.isOwner !== false && (widget.tabId ?? defaultTabId) === tabId);

  // A widget this person can't see, or that takes too long, keeps its place with one line; the others
  // are still exported. Four at a time, as on screen.
  const active = { dates: Boolean(filters.from || filters.to), people: Boolean(filters.ownerIds || filters.teamId) };
  const read = async (widget: any) => {
    const note = unfilteredNote(widget, active, user);
    const item = { title: note ? `${widget.title} (${note.toLowerCase()})` : widget.title, type: widget.type, config: widget.config ?? null };
    try {
      return { ...item, data: await getDashboardWidgetDataForTenant(user, widget.id, null, filters) };
    } catch (error) {
      if (error instanceof Error && error.message === "WIDGET_TIMEOUT") return { ...item, data: null, unavailable: "This took too long to work out." };
      if (!isRefusal(error)) throw error;
      return { ...item, data: null, unavailable: true };
    }
  };
  const widgets: Awaited<ReturnType<typeof read>>[] = [];
  for (let at = 0; at < tabWidgets.length; at += 4) widgets.push(...await Promise.all(tabWidgets.slice(at, at + 4).map(read)));

  const buffer = await renderDashboardTabPdf({
    tabName: tab.name, generatedAt: new Date().toISOString(), timeZone: await getTenantTimeZone(user.tenantId), widgets,
    filters: await filtersInWords(user, filters),
    leadStatus: tabWidgets.some((widget: any) => isLeadStatusWidget(widget)) ? await leadStatusNames(user) : undefined,
  });
  return { tabName: tab.name, buffer };
}

// "01/12/2026 to 23/12/2026, Asha Rao, North team", for the top of a printed dashboard.
async function filtersInWords(user: TenantUser, filters: ReportFilters): Promise<string | null> {
  if (!hasReportFilters(filters)) return null;
  const day = (value: string) => value.split("-").reverse().join("/");
  const names = async (table: "User" | "Team", ids: string[]) =>
    (await query<{ name: string | null }>(`select name from "${table}" where "tenantId" = $1 and id::text = any($2::text[]) order by name`, [user.tenantId, ids])).map((row) => row.name || "Unnamed");
  return [
    filters.from && filters.to ? `${day(filters.from)} to ${day(filters.to)}` : filters.from ? `From ${day(filters.from)}` : filters.to ? `Until ${day(filters.to)}` : null,
    ...(filters.ownerIds ? await names("User", filters.ownerIds) : []),
    ...(filters.teamId ? (await names("Team", [filters.teamId])).map((name) => `Team: ${name}`) : []),
  ].filter(Boolean).join(", ") || null;
}

// What the workspace calls its lead statuses, for text made on the server.
export async function leadStatusNames(user: TenantUser): Promise<(value: string) => string> {
  const { listLeadStatusesForTenant } = await import("@/lib/repositories/lead-statuses-postgres");
  const names = new Map((await listLeadStatusesForTenant(user as any, { includeInactive: true })).map((status) => [status.key, status.label]));
  return (value) => names.get(leadStatusKey(value)) ?? plainLabel(value.toLowerCase());
}

// Refused because of the person's role or a module that is off, not because something broke.
function isRefusal(error: unknown) {
  return error instanceof AccessDeniedError || error instanceof ModuleAccessError
    || (error instanceof Error && /^(?:FORBIDDEN$|FEATURE_DISABLED:|MODULE_DISABLED)/.test(error.message));
}

function normalizeDashboardPersona(user: TenantUser, persona?: string | null) {
  const requested = String(persona ?? "").toLowerCase();
  if (["admin", "manager", "rep", "partner"].includes(requested)) return requested;
  const rolePermissions = typeof user.role === "object" && user.role ? (user.role as any).permissions : null;
  if ((user as any).isPartner || rolePermissions?.isPartnerRole) return "partner";
  if ((user as any).isTenantAdmin || rolePermissions?.recordAccess === "ALL" || isTenantAdminPermissions(rolePermissions)) return "admin";
  if (rolePermissions?.recordAccess === "TEAM") return "manager";
  return "rep";
}

// Layouts are in the dashboard grid's units: 12 columns, rows of 32px (charts 8 rows, numbers 4).
// They used to be in an old two-column scheme (w 1 or 2, h 1), which drew every widget tiny.
function getDashboardPresetWidgets(persona: string): DashboardWidgetInput[] {
  const presets: Record<string, DashboardWidgetInput[]> = {
    admin: [
      { title: "Org-wide Funnel", type: "FUNNEL", config: { opportunityTypeId: null }, layout: { x: 0, y: 0, w: 6, h: 8 } },
      { title: "Source-wise Lead Volume", type: "BAR", config: { module: "LEADS", metric: "COUNT", groupBy: "source" }, layout: { x: 6, y: 0, w: 6, h: 8 } },
      { title: "SLA Breaches", type: "STAT", config: { reportKey: "sla_response_breaches", metric: "totals.responseBreaches" }, layout: { x: 0, y: 16, w: 4, h: 4 } },
      { title: "Rep Wins", type: "BAR", config: { reportKey: "rep_performance", metric: "wonOpportunities", limit: 5 }, layout: { x: 0, y: 8, w: 6, h: 8 } },
      { title: "Data Quality Flags", type: "BAR", config: { reportKey: "data_quality", metric: "issues", staleDays: 14 }, layout: { x: 6, y: 8, w: 6, h: 8 } },
      { title: "Reassignment Impact", type: "BAR", config: { reportKey: "reassignment_impact", metric: "wonConversionRate" }, layout: { x: 4, y: 16, w: 8, h: 8 } },
    ],
    manager: [
      { title: "Team Opportunity Funnel", type: "FUNNEL", config: { opportunityTypeId: null }, layout: { x: 0, y: 0, w: 6, h: 8 } },
      { title: "Team Activity Volume", type: "BAR", config: { module: "ACTIVITIES", metric: "COUNT" }, layout: { x: 6, y: 0, w: 6, h: 8 } },
      { title: "Rep Activity Comparison", type: "BAR", config: { reportKey: "rep_performance", metric: "activitiesCreated", limit: 5 }, layout: { x: 0, y: 8, w: 6, h: 8 } },
      { title: "Team Reassignment Impact", type: "BAR", config: { reportKey: "reassignment_impact", metric: "wonConversionRate" }, layout: { x: 6, y: 8, w: 6, h: 8 } },
      { title: "Overdue Follow-ups", type: "STAT", config: { reportKey: "activity_call_volume_trends", metric: "overdue" }, layout: { x: 0, y: 16, w: 4, h: 4 } },
    ],
    rep: [
      { title: "My Leads", type: "STAT", config: { module: "LEADS", metric: "COUNT" }, layout: { x: 0, y: 0, w: 4, h: 4 } },
      { title: "My Conversion", type: "STAT", config: { reportKey: "rep_performance", metric: "conversionRate" }, layout: { x: 4, y: 0, w: 4, h: 4 } },
      { title: "My Follow-ups Due", type: "STAT", config: { reportKey: "activity_call_volume_trends", metric: "overdue" }, layout: { x: 8, y: 0, w: 4, h: 4 } },
      { title: "My Activity Trend", type: "TREND", config: { reportKey: "activity_call_volume_trends", metric: "activities" }, layout: { x: 0, y: 4, w: 12, h: 8 } },
    ],
    partner: [
      { title: "My Referred Leads", type: "STAT", config: { module: "LEADS", metric: "COUNT" }, layout: { x: 0, y: 0, w: 6, h: 4 } },
      { title: "My Commission Total", type: "STAT", config: { reportKey: "commission_payout_summary", metric: "totals.netCommission" }, layout: { x: 6, y: 0, w: 6, h: 4 } },
      { title: "My Payout History", type: "BAR", config: { reportKey: "commission_payout_summary", metric: "payoutStatusCounts" }, layout: { x: 0, y: 4, w: 6, h: 8 } },
      { title: "My Lead Status", type: "BAR", config: { module: "LEADS", metric: "COUNT", groupBy: "status" }, layout: { x: 6, y: 4, w: 6, h: 8 } },
    ],
  };

  return presets[persona] ?? presets.rep;
}

export async function listFormsForTenant(user: TenantUser, options: { archived?: boolean } = {}) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgForms.listFormsForTenant(user, options);
}

export async function listAvailableFormsForPlacement(user: TenantUser, placement: string) {
  if (!user.isPlatformAdmin && !(await isFeatureEnabledForTenant(user.tenantId, "formBuilderEnabled"))) return []; // lead/opportunity pages embed this panel: empty, not an error
  return pgForms.listAvailableFormsForPlacement(user, placement);
}

export async function createFormForTenant(user: TenantUser, payload: Record<string, unknown>) {
  return pgForms.createFormForTenant(user, payload);
}

export async function getFormForTenant(user: TenantUser, formId: string) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgForms.getFormForTenant(user, formId);
}

export async function updateFormForTenant(user: TenantUser, formId: string, payload: Record<string, unknown>) {
  return pgForms.updateFormForTenant(user, formId, payload);
}

export async function deleteFormForTenant(user: TenantUser, formId: string) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  await pgForms.deleteFormForTenant(user, formId);
  await createAuditLog(user as any, "DELETE", "FORM", formId, null, null, null).catch(() => undefined);
}

export async function archiveFormForTenant(user: TenantUser, formId: string) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const archived = await pgForms.archiveFormForTenant(user, formId);
  await createAuditLog(user as any, "ARCHIVE", "FORM", formId, null, archived, null).catch(() => undefined);
  return archived;
}

export async function restoreFormForTenant(user: TenantUser, formId: string) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const restored = await pgForms.restoreFormForTenant(user, formId);
  await createAuditLog(user as any, "RESTORE", "FORM", formId, null, restored, null).catch(() => undefined);
  return restored;
}

export async function getPublicForm(identifier: string) {
  return pgForms.getPublicForm(identifier);
}

export async function submitPublicForm(identifier: string, payload: Record<string, unknown>, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  return pgForms.submitPublicForm(identifier, payload, meta);
}

export async function recordFormProgressEvent(identifier: string, input: { sessionId: string; tabId: string }) {
  return pgForms.recordFormProgressEvent(identifier, input);
}

export async function getRecordShareForTenant(user: TenantUser, recordType: pgRecordShare.RecordShareType, recordId: string) {
  return pgRecordShare.getRecordShareForTenant(user, recordType, recordId);
}

export async function upsertRecordShareForTenant(user: TenantUser, recordType: pgRecordShare.RecordShareType, recordId: string, input: pgRecordShare.RecordShareInput) {
  return pgRecordShare.upsertRecordShareForTenant(user, recordType, recordId, input);
}

export async function getFormStatsForTenant(user: TenantUser, formId: string) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgForms.getFormStatsForTenant(user, formId);
}

export async function getFormSubmissionsForTenant(user: TenantUser, formId: string, limit: number, offset: number) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgForms.getFormSubmissionsForTenant(user, formId, limit, offset);
}

export async function exportFormSubmissionsForTenant(user: TenantUser, formId: string) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgForms.exportFormSubmissionsForTenant(user, formId);
}

export async function getLeadsReportForTenant(user: TenantUser) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  const leads = await listLeadsForTenant(user, 1, 500);
  const bySource = new Map<string, number>(), sourceName = oneSpelling(leads.data.map((item: any) => item.source));
  leads.data.forEach((item: any) => {
    const key = sourceName(item.source) ?? "Unknown";
    bySource.set(key, (bySource.get(key) ?? 0) + 1);
  });
  return {
    total: leads.meta.total,
    bySource: [...bySource.entries()].map(([source, count]) => ({ source, count })),
  };
}

export async function getOpportunitiesReportForTenant(user: TenantUser) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  const opportunities = await listOpportunitiesForTenant(user, 500);
  const byStage = new Map<string, { stage: string; count: number; value: number }>();
  let totalRevenue = 0;
  opportunities.data.forEach((item: any) => {
    const key = item.stage?.name || "Unassigned";
    const current = byStage.get(key) ?? { stage: key, count: 0, value: 0 };
    current.count += 1;
    current.value = addMoney(current.value, Number(item.amount ?? 0));
    totalRevenue = addMoney(totalRevenue, Number(item.amount ?? 0));
    byStage.set(key, current);
  });
  return {
    total: opportunities.meta.total,
    totalRevenue,
    byStage: [...byStage.values()],
  };
}

export async function getActivitiesReportForTenant(user: TenantUser) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  const activities = await listActivitiesForTenant(user, 500, null);
  return {
    total: activities.meta.total,
    byType: (await getActivityStatsForTenant(user)).byType,
  };
}

/** `whole` is for the server's own checks: each report with its conditions, never to be sent on. */
export async function listCustomReportsForTenant(user: TenantUser, options: { whole?: boolean } = {}) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  const reports = (await pgReportsDashboards.listCustomReportsForTenant(user)).filter((report) => pgReportsDashboards.savedReportListed(user, report));
  return options.whole ? reports : reports.map((report) => pgReportsDashboards.savedReportForViewer(user, report));
}

export async function getCustomReportForTenant(user: TenantUser, reportId: string) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  const report = await pgReportsDashboards.getCustomReportForTenant(user, reportId);
  return report && pgReportsDashboards.savedReportListed(user, report) ? pgReportsDashboards.savedReportForViewer(user, report) : null;
}

/** The rows of a published report from the report builder, for anyone who can open it: its filters stay on the server. */
export async function runCustomReportForTenant(user: TenantUser, reportId: string, limit?: number) {
  const report = await pgReportsDashboards.getCustomReportForTenant(user, reportId);
  const definition = Number(report?.currentVersion ?? 0) > 0 ? report.config?.queryDefinition : null;
  if (!definition?.root || !Array.isArray(definition.fields)) throw new Error("CUSTOM_REPORT_NOT_FOUND");
  const { executeReportQueryForTenant } = await import("@/lib/server/reporting-query");
  return executeReportQueryForTenant(user, limit ? { ...definition, limit } : definition);
}

export async function createCustomReportForTenant(user: TenantUser, input: CustomReportInput) {
  return pgReportsDashboards.createCustomReportForTenant(user, input);
}

export async function updateCustomReportForTenant(user: TenantUser, reportId: string, input: CustomReportInput) {
  return pgReportsDashboards.updateCustomReportForTenant(user, reportId, input);
}

export async function deleteCustomReportForTenant(user: TenantUser, reportId: string) {
  return pgReportsDashboards.deleteCustomReportForTenant(user, reportId);
}

export async function exportCustomReportForTenant(user: TenantUser, reportId: string) {
  return (await exportCustomReportFileForTenant(user, reportId)).csv;
}

/** The file, and whether it was worked out from the newest records only (REPORT_ROW_CAP). */
export async function exportCustomReportFileForTenant(user: TenantUser, reportId: string): Promise<{ csv: string; partial: boolean }> {
  const data = await pgReportsDashboards.getCustomReportForTenant(user, reportId);
  // A report that's gone or not shared with this person fails the export instead of producing
  // an empty file that looks like a report with no rows.
  if (!data) throw new Error("CUSTOM_REPORT_NOT_FOUND");
  // A report that hasn't been published has nothing to export yet (its config is empty, which
  // used to fall through to a whole-module summary).
  if (Number((data as any).currentVersion ?? 0) === 0) throw new Error("CUSTOM_REPORT_NOT_PUBLISHED");
  const timeZone = await getTenantTimeZone(user.tenantId);

  // A designed report has several tables and its own dates: exports.ts writes its file.
  if ((data.config as any)?.design) throw new Error("CUSTOM_REPORT_IS_DESIGNED");
  const queryDefinition = (data.config as any)?.queryDefinition;
  if (queryDefinition?.root && Array.isArray(queryDefinition?.fields)) {
    const { executeReportQueryForTenant } = await import("@/lib/server/reporting-query");
    const result = await executeReportQueryForTenant(user, queryDefinition, { everyRow: Number(queryDefinition.limit) >= 1000 });
    // Phone columns carry their calling code and national number beside them; the report builder's
    // own field list never offers those two.
    const phoneColumns = new Set(["lead.phone", "opportunity.phone", "telephonyCall.fromNumber", "telephonyCall.toNumber"]);
    const output: Array<{ header: string; value: (row: Record<string, unknown>) => unknown }> = [];
    // As on screen: what the workspace calls its lead statuses, not their stored codes.
    const isLeadStatus = (column: { object?: string; field?: string }) => column.object === "lead" && column.field === "status";
    const leadStatus = result.columns.some(isLeadStatus) ? await leadStatusNames(user) : null;
    for (const column of result.columns) {
      const header = column.label || column.key;
      const isPhone = phoneColumns.has(`${column.object}.${column.field}`);
      if (leadStatus && isLeadStatus(column)) output.push({ header, value: (row) => (typeof row[column.key] === "string" && row[column.key] ? leadStatus(row[column.key] as string) : row[column.key]) });
      else output.push({ header, value: (row) => (isPhone ? phoneExportText(row[column.key]) : row[column.key]) });
      if (isPhone) {
        output.push({ header: `${header} Country Code`, value: (row) => phonePartExportText(phonePartsOfStored(row[column.key])?.phoneCountryCode) });
        output.push({ header: `${header} National Number`, value: (row) => phonePartExportText(phonePartsOfStored(row[column.key])?.phoneNational) });
      }
    }
    const csv = [
      output.map((item) => csvValue(item.header, timeZone)).join(","),
      ...result.rows.map((row) => output.map((item) => csvValue(item.value(row), timeZone)).join(",")),
    ].join("\n");
    return { csv, partial: result.meta.partial };
  }

  return { csv: await exportSummaryReportRows(user, data.module, timeZone), partial: false };
}

async function exportSummaryReportRows(user: TenantUser, module: string, timeZone: string) {
  let rows: Array<Record<string, unknown>> = [];
  const moduleName = String(module).toUpperCase();
  if (moduleName === "LEADS") {
    const report = await getLeadsReportForTenant(user);
    rows = report.bySource.map((item) => ({ source: item.source, count: item.count }));
  } else if (moduleName === "OPPORTUNITIES") {
    const report = await getOpportunitiesReportForTenant(user);
    rows = report.byStage.map((item) => ({ stage: item.stage, count: item.count, value: item.value }));
  } else if (moduleName === "ACTIVITIES") {
    const report = await getActivitiesReportForTenant(user);
    rows = report.byType.map((item: any) => ({ type: item.type, count: item.count }));
  }

  if (rows.length === 0) return "id,name\n";
  const headers = Object.keys(rows[0]);
  return [headers.map((header) => csvValue(header, timeZone)).join(","), ...rows.map((row) => headers.map((key) => csvValue(row[key], timeZone)).join(","))].join("\n");
}

function csvValue(value: unknown, timeZone: string) {
  if (value === null || value === undefined) return "";
  const formattedValue = formatExportDateValue(value, timeZone);
  const normalized = Array.isArray(formattedValue) ? formattedValue.join("; ") : typeof formattedValue === "object" ? JSON.stringify(formattedValue) : String(formattedValue);
  return csvQuotedCell(normalized);
}

export async function listSavedViewsForTenant(user: TenantUser, module: string) {
  return pgViews.listSavedViewsForTenant(user, module);
}

export async function createSavedViewForTenant(user: TenantUser, input: SavedViewInput) {
  return pgViews.createSavedViewForTenant(user, input);
}

export async function updateSavedViewForTenant(user: TenantUser, id: string, input: Partial<SavedViewInput>) {
  return pgViews.updateSavedViewForTenant(user, id, input);
}

export async function cloneSavedViewForTenant(user: TenantUser, id: string) {
  return pgViews.cloneSavedViewForTenant(user, id);
}

export async function deleteSavedViewForTenant(user: TenantUser, id: string) {
  return pgViews.deleteSavedViewForTenant(user, id);
}

export async function recordSavedViewOpened(user: TenantUser, id: string) {
  return pgViews.recordSavedViewOpened(user, id);
}

export async function addSavedViewCommentForTenant(user: TenantUser, id: string, body: string) {
  return pgViews.addSavedViewCommentForTenant(user, id, body);
}

export async function requestSavedViewAccessForTenant(user: TenantUser, id: string) {
  return pgViews.requestSavedViewAccessForTenant(user, id);
}

export async function getSavedViewSummaryForTenant(user: TenantUser, id: string) {
  return pgViews.getSavedViewSummaryForTenant(user, id);
}

export async function previewSavedViewShareTargets(user: TenantUser, targets: pgViews.SavedViewShareTargets) {
  if (!user.tenantId) return [];
  return pgViews.resolveSavedViewShareTargets(user.tenantId, targets);
}

export async function listLeadListsForTenant(user: TenantUser) {
  return pgLeadLists.listLeadListsForTenant(user);
}

export async function createLeadListForTenant(user: TenantUser, input: LeadListInput) {
  const list = await pgLeadLists.createLeadListForTenant(user, input);
  await createAuditLog(user, "CREATE", "LEAD_LIST", list.id, null, list, null).catch((auditError) => {
    console.error("Lead list audit log failed", redactForLog(auditError));
  });
  return list;
}

export async function getLeadListForTenant(user: TenantUser, id: string) {
  return pgLeadLists.getLeadListForTenant(user, id);
}

export async function getLeadListPageForTenant(user: TenantUser, id: string, options: { page?: number; limit?: number; search?: string | null }) {
  return pgLeadLists.getLeadListPageForTenant(user, id, options);
}

export async function getLeadListUsageForTenant(user: TenantUser, id: string) {
  return pgLeadLists.getLeadListUsageForTenant(user, id);
}

export async function renameLeadListForTenant(user: TenantUser, id: string, input: { name?: unknown; description?: unknown }) {
  const { before, list } = await pgLeadLists.renameLeadListForTenant(user, id, input);
  await createAuditLog(user, "UPDATE", "LEAD_LIST", list.id, { name: before.name, description: before.description }, { name: list.name, description: list.description }, null).catch((auditError) => {
    console.error("Lead list audit log failed", redactForLog(auditError));
  });
  return list;
}

export async function deleteLeadListForTenant(user: TenantUser, id: string) {
  const { list, members } = await pgLeadLists.deleteLeadListForTenant(user, id);
  await createAuditLog(user, "DELETE", "LEAD_LIST", list.id, { name: list.name, description: list.description, type: list.type, filters: list.filters }, null, { members }).catch((auditError) => {
    console.error("Lead list audit log failed", redactForLog(auditError));
  });
}

export async function addLeadsToLeadListForTenant(user: TenantUser, id: string, leadIds: string[]) {
  const list = await pgLeadLists.addLeadsToLeadListForTenant(user, id, leadIds);
  const addedLeadIds = Array.isArray((list as any).addedLeadIds) ? (list as any).addedLeadIds : [];
  await createAuditLog(user, "UPDATE", "LEAD_LIST", id, null, null, { addedLeadIds }).catch((auditError) => {
    console.error("Lead list audit log failed", redactForLog(auditError));
  });
  for (const leadId of addedLeadIds) {
    await runAutomationsForEvent(user, "LEAD_ADDED_TO_LIST", "LEAD", leadId, { id: leadId, leadId, listId: id });
  }
  return list;
}

export async function removeLeadFromLeadListForTenant(user: TenantUser, id: string, leadId: string) {
  await pgLeadLists.removeLeadFromLeadListForTenant(user, id, leadId);
  await createAuditLog(user, "UPDATE", "LEAD_LIST", id, null, null, { removedLeadId: leadId }).catch((auditError) => {
    console.error("Lead list audit log failed", redactForLog(auditError));
  });
}

// Permission template actions (16 Dec 2026): Import for leads, or for the row's opportunity / activity
// type (an update is checked against the matched record's type).
async function assertImportRowAllowed(user: TenantUser, module: ImportModule, payload: Record<string, unknown>, existingId?: string | null) {
  if (module === "LEAD") return assertLeadAction(user as any, "import");
  const table = module === "OPPORTUNITY" ? '"Opportunity"' : '"Activity"';
  const column = module === "OPPORTUNITY" ? '"opportunityTypeId"' : '"typeId"';
  const existing = existingId ? await queryOne<{ typeId: string | null }>(`select ${column}::text as "typeId" from ${table} where id = $1 and "tenantId" = $2 limit 1`, [existingId, user.tenantId]) : null;
  const typeId = existing?.typeId ?? (module === "OPPORTUNITY" ? payload.opportunityTypeId : payload.typeId);
  await assertTypedAction(user as any, module === "OPPORTUNITY" ? "opportunities" : "activities", "import", [typeId ? String(typeId) : null]);
}

function importErrorMessage(error: unknown, fallback: string) {
  if (error instanceof AccessDeniedError) return error.userMessage;
  return error instanceof Error ? error.message : fallback;
}

function normalizeImportModule(module: string | undefined): ImportModule {
  const normalized = String(module ?? "").toUpperCase();
  if (normalized === "LEAD" || normalized === "OPPORTUNITY" || normalized === "ACTIVITY") return normalized;
  throw new Error("UNSUPPORTED_IMPORT_MODULE");
}

// A column mapped to "customFields.<key>" fills that custom field (saved with the record).
function nestCustomFieldTargets(mapped: Record<string, unknown>) {
  const customFields: Record<string, unknown> = {};
  for (const key of Object.keys(mapped)) {
    if (!key.startsWith("customFields.")) continue;
    customFields[key.slice("customFields.".length)] = mapped[key];
    delete mapped[key];
  }
  if (Object.keys(customFields).length) mapped.customFields = customFields;
  return mapped;
}

function mapImportRow(row: Record<string, unknown>, mappings: ImportMapping[] | undefined) {
  if (!Array.isArray(mappings) || mappings.length === 0) {
    return nestCustomFieldTargets(Object.fromEntries(Object.entries(row).filter(([key, value]) => key.trim() && value !== "")));
  }

  const mapped: Record<string, unknown> = {};
  for (const mapping of mappings) {
    if (!mapping.source || !mapping.target) continue;
    const value = row[mapping.source];
    if (value !== undefined && value !== "") mapped[mapping.target] = value;
  }
  return nestCustomFieldTargets(mapped);
}

// A row as it is looked up and written: "2026-12-28 10:00" in a file is the workspace's 10:00, for the
// duplicate lookup as for the record (27 Dec 2026). The record's own dates are read here, for the preview
// and the run alike: an update wrote an opportunity's 05/01/2027 as 1 May (1 Jan 2027).
const IMPORT_TIMES: Record<string, string[]> = { ACTIVITY: ["dueAt", "completedAt"], OPPORTUNITY: ["expectedCloseDate"] };
// A lead's wrong email is left out and a text that is too long is shortened, as for every lead nobody types
// (lib/record-input.ts); `notes` gets a sentence for each, for the preview and the report. An email that isn't
// one is then no email at all: an update leaves the lead's own. An opportunity or activity with a value that can't be
// saved fails its row, with the sentence its window would give.
async function importRowPayload(tenantId: string | null | undefined, importModule: string, row: Record<string, unknown>, mappings: ImportMapping[] | undefined, notes: string[] = []): Promise<Record<string, unknown>> {
  const payload = await withWorkspaceTimes(tenantId, mapImportRow(row, mappings), IMPORT_TIMES[importModule] ?? []);
  if (importModule === "OPPORTUNITY") { checkOpportunityValues(payload, {}); return checkInput(opportunityUpdate, payload); }
  if (importModule !== "LEAD") return checkInput(activityUpdate, payload);
  const { values, left } = tidySentLead(payload);
  for (const [field, value] of Object.entries(values)) { if (value === null) delete payload[field]; else payload[field] = value; }
  for (const { field } of left) notes.push(field === "email" ? "The email isn't a valid address, so this row is imported without it." : `The ${field} is longer than ${field === "name" ? MOST_NAME : MOST_WORDS} characters, so it is shortened.`);
  return payload;
}

// The duplicate lookup itself is in lib/server/import-duplicates.ts: the preview and the run ask for
// a batch of rows at a time (findDuplicatesForImport); the single lookup is kept for a row whose
// key an earlier row of the same batch has just written.

// `flagIntake` (P3 WP-3M, leads only): the row's do-not-contact cells, applied in the same transaction after
// the suppressed-address rule; only ever turns a flag on (a duplicate merge keeps the stricter value).
// `also`: last in the same transaction (the row's outcome, lib/server/import-rows.ts).
type AlsoOnUpdate = (client: Queryable, result: { updated: boolean; flags: FlagIntakeResult | null }) => Promise<void>;
async function updateImportedRecord(user: TenantUser, module: ImportModule, id: string, payload: Record<string, unknown>, flagIntake: FlagIntake | undefined, also: AlsoOnUpdate): Promise<void> {
  if (module === "LEAD") {
    // The parts only ever come from the phone, never from an imported column.
    payload = pgLeads.stripPhoneParts(payload);
    if (payload.phone !== undefined) payload = { ...payload, ...(await tenantPhoneColumns(user.tenantId, payload.phone)) };
  }
  const table = module === "LEAD" ? "Lead" : module === "OPPORTUNITY" ? "Opportunity" : "Activity";
  const allowedFields = new Set(
    module === "LEAD"
      ? ["name", "email", "phone", "phoneCountryCode", "phoneNational", "company", "source", "status", "ownerId"]
      : module === "OPPORTUNITY"
        ? ["title", "amount", "expectedCloseDate", "priority", "stageId", "ownerId"]
        : ["outcome", "notes", "dueAt", "completedAt", "opportunityId"]
  );
  const updatePayload = Object.fromEntries(
    Object.entries(payload).filter(([key, value]) => allowedFields.has(key) && value !== undefined)
  );
  const customFields = payload.customFields && typeof payload.customFields === "object" ? payload.customFields as Record<string, unknown> : null;
  const leadFlags = module === "LEAD" && !!user.tenantId && !!flagIntake;
  if (Object.keys(updatePayload).length === 0 && !customFields && !(leadFlags && hasFlagCells(flagIntake!.cells))) {
    await withTransaction(user as any, (client) => also(client, { updated: false, flags: null }));
    return;
  }
  let flagResult: FlagIntakeResult | null = null;
  const object = module as "LEAD" | "OPPORTUNITY" | "ACTIVITY";
  const tenantClause = (index: number) => (user.tenantId ? `"tenantId" = $${index}` : '"tenantId" is null');
  const tenantValues = user.tenantId ? [user.tenantId] : [];
  await withTransaction(user as any, async (client) => {
    const before = await queryOne<any>(`select * from "${table}" where id = $1 and ${tenantClause(2)} for update`, [id, ...tenantValues], client);
    if (!before) throw new Error("IMPORT_UPDATE_TARGET_NOT_FOUND");
    const { loadCustomFieldValues } = await import("@/lib/repositories/custom-field-values-postgres");
    const loadCustom = async (): Promise<Record<string, unknown>> =>
      user.tenantId ? ((await loadCustomFieldValues(user.tenantId, object, [id], client)).get(id) as Record<string, unknown> | undefined) ?? {} : {};
    const customBefore = await loadCustom();
    let after = before;
    if (Object.keys(updatePayload).length) {
      const values: unknown[] = [];
      const assignments = Object.entries({
        ...updatePayload,
        ...(module === "LEAD" && updatePayload.phone !== undefined ? { phoneReviewReason: null } : {}),
        updatedAt: new Date().toISOString(),
        ...(module === "ACTIVITY" ? { updatedBy: userIdForWrite(user), updatedSource: cleanSource(user.changeSource) } : {}),
      }).map(([key, value]) => {
        values.push(value);
        return `"${key}" = $${values.length}`;
      });
      values.push(id, ...tenantValues);
      after = await queryOne<any>(
        `update "${table}" set ${assignments.join(", ")} where id = $${values.length - tenantValues.length} and ${tenantClause(values.length)} returning *`,
        values,
        client,
      );
      if (!after) throw new Error("IMPORT_UPDATE_TARGET_NOT_FOUND");
    }
    await saveImportedCustomFields(user, module, id, customFields, client);
    const customAfter = await loadCustom();
    const diff: Record<string, { before: unknown; after: unknown }> = {};
    if (leadFlags) {
      // An imported lead whose address is suppressed gets Do not Email (owner decision Q3), then the row's flags.
      const suppressedAddressFlagged = after.email ? await applySuppressedAddressToLead(client, user.tenantId!, id, after.email) : false;
      flagResult = await applyFlagIntakeToLead(client, user.tenantId!, id, flagIntake!, { suppressedAddressFlagged });
      const turnedOn = new Set([...(flagResult?.plan.toSet ?? []), ...(suppressedAddressFlagged ? ["doNotEmail"] : [])]);
      for (const flag of turnedOn) diff[flag] = { before: false, after: true };
    }
    for (const key of Object.keys(updatePayload)) {
      // The phone's parts follow the phone and are not shown in history.
      if (key === "phoneCountryCode" || key === "phoneNational") continue;
      const was = before[key] instanceof Date ? before[key].toISOString() : before[key] ?? null;
      const now = after[key] instanceof Date ? after[key].toISOString() : after[key] ?? null;
      if (JSON.stringify(was) !== JSON.stringify(now)) diff[key] = { before: was, after: now };
    }
    for (const key of new Set([...Object.keys(customBefore), ...Object.keys(customAfter)])) {
      if (JSON.stringify(customBefore[key] ?? null) !== JSON.stringify(customAfter[key] ?? null)) diff[`customFields.${key}`] = { before: customBefore[key] ?? null, after: customAfter[key] ?? null };
    }
    if (Object.keys(diff).length) await createAuditLog(user, "UPDATE", module, id, before, after, diff, client);
    await also(client, { updated: true, flags: flagResult });
  });
}

// An import that updates an existing record saves its custom field columns too (the record's own
// type decides which type-specific fields apply). Hidden or read-only fields are skipped.
async function saveImportedCustomFields(user: TenantUser, module: ImportModule, id: string, values: Record<string, unknown> | null, client?: Queryable) {
  if (!values || !user.tenantId) return;
  const { saveCustomFieldValues } = await import("@/lib/repositories/custom-field-values-postgres");
  const { sanitizeWritePayload } = await import("@/lib/server/field-permissions");
  const typeRow = module === "LEAD" ? null : await queryOne<{ typeId: string | null }>(
    module === "OPPORTUNITY" ? `select "opportunityTypeId" as "typeId" from "Opportunity" where id = $1 and "tenantId" = $2` : `select "typeId" from "Activity" where id = $1 and "tenantId" = $2`,
    [id, user.tenantId],
    client,
  );
  const permissionModule = module === "LEAD" ? "leads" : module === "OPPORTUNITY" ? "opportunities" : "activities";
  const allowed = sanitizeWritePayload(user, permissionModule, values, typeRow?.typeId ?? null).sanitized;
  const { fieldRuleModeFor } = await import("@/lib/server/field-rules");
  await saveCustomFieldValues(user.tenantId, module, id, typeRow?.typeId ?? null, allowed, client, { rules: fieldRuleModeFor(user, permissionModule, typeRow?.typeId ?? null) });
}

// `also`: last in the record's own transaction (the row's outcome, lib/server/import-rows.ts). What follows a new
// record (its assignment, automations) runs after it, as for every other record.
async function createImportedRecord(user: TenantUser, module: ImportModule, payload: Record<string, unknown>, flagIntake: FlagIntake | undefined, also: (client: Queryable, id: string | null) => Promise<void>): Promise<void> {
  if (module === "ACTIVITY") { await pgActivities.createActivityForTenant(user, payload, { also }); return; }
  const afterCommit: CreateUnitOfWork["afterCommit"] = [];
  await withTransaction(user as any, async (tx) => {
    const unit: CreateUnitOfWork = { tx, afterCommit };
    const record: { id?: unknown } | null = module === "LEAD"
      ? await pgLeads.createLeadForTenant({ ...user, bulkCreate: true } as TenantUser, payload, undefined, unit, flagIntake ? { contactFlags: flagIntake } : {})
      : await pgOpportunities.createOpportunityForTenant(user, payload, unit);
    await also(tx, typeof record?.id === "string" ? record.id : null);
  });
  for (const step of afterCommit) await step();
}

// P3 WP-3M: the do-not-contact flags live on the lead. An opportunity import row's flag columns are applied
// to the opportunity's linked lead (the lead the row names), under the same rules as a lead import update
// (only ever turned on; the importer's leads field permissions), in the opportunity's transaction, so before its
// automations run. Activities have no lead fields: their flag cells are ignored with a note.
async function applyImportFlagsToLinkedLead(client: Queryable, user: TenantUser, opportunityId: string, intake: FlagIntake): Promise<FlagIntakeResult | "NO_LINKED_LEAD"> {
  if (!user.tenantId) return "NO_LINKED_LEAD";
  const leadId = (await client.query<{ leadId: string | null }>(
    `select o."leadId" from "Opportunity" o join "Lead" l on l."tenantId" = o."tenantId" and l.id = o."leadId" where o."tenantId" = $1 and o.id = $2`,
    [user.tenantId, opportunityId])).rows?.[0]?.leadId;
  if (!leadId) return "NO_LINKED_LEAD";
  return (await applyFlagIntakeToLead(client, user.tenantId, leadId, { ...intake, context: { ...intake.context, via: { entityType: "OPPORTUNITY", entityId: opportunityId } } })) ?? "NO_LINKED_LEAD";
}

function importFlagContext(user: TenantUser, importJobId: string): FlagChangeContext {
  return { source: "BULK", actor: { kind: "USER", userId: user.id }, sourceRef: `import:${importJobId}`, batchId: importJobId };
}

const SUPPRESSED_ADDRESS_NOTE = "Do not Email: turned on automatically (the address is on the suppression list)";
const FLAGS_IGNORED_FOR_ACTIVITIES = "Do-not-contact columns were ignored: they are lead fields, not activity fields";

function importFlagNotes(result: FlagIntakeResult | null | undefined): string[] {
  if (!result) return [];
  return [...(result.suppressedAddressFlagged ? [SUPPRESSED_ADDRESS_NOTE] : []), ...flagNoteTexts(result.plan.notes)];
}

function linkedLeadNotes(result: FlagIntakeResult | "NO_LINKED_LEAD" | null): string[] {
  if (!result) return [];
  if (result === "NO_LINKED_LEAD") return ["Do-not-contact values were not applied: the opportunity has no linked lead"];
  return flagNoteTexts(result.plan.notes).map(note => `Linked lead's ${note}`);
}

/** Validates a row's flag cells before anything is written; returns them (removed from the payload). */
function importRowFlagCells(importModule: ImportModule, payload: Record<string, unknown>, access: FlagAccessMap): { cells: FlagCells; ignoredNote: string | null } {
  const cells = takeFlagCells(payload);
  if (importModule === "ACTIVITY") return { cells: {}, ignoredNote: hasFlagCells(cells) ? FLAGS_IGNORED_FOR_ACTIVITIES : null };
  const plan = planFlagIntake(cells, access, null);
  if (plan.invalid.length) throw new Error(`CONTACT_FLAG_VALUE_INVALID: ${invalidFlagReason(plan.invalid)}`);
  return { cells, ignoredNote: null };
}

/** Rows the preview looks at together: their duplicates, and the stored values of the records they would update, are read once per batch. */
const IMPORT_PREVIEW_BATCH = 500;

/**
 * Rows whose duplicates the run looks up together. Smaller than the preview's batch on purpose: the
 * answers are as the workspace was when the batch was looked up, so a record somebody else adds
 * while these rows are being written is not seen until the next batch.
 */
const IMPORT_RUN_LOOKUP_ROWS = 100;

const IMPORT_JOB_COLUMNS = 'id, module, "filePath", status, stats, errors, "createdAt", "userId"';

/**
 * An import an AI app prepared (lib/server/mcp/imports.ts), kept in the job's `mapping`: which app, and
 * what its check found (`foreign`: the numbers of the rows whose phone was read as another country's).
 * Such a job always waits for a person. Nothing from the rows themselves belongs in here.
 */
export type PreparedImport = { app: string; add: number; skip: number; fail: number; foreign: number[] };

/** The latest 50, and every one that still waits for somebody, however old it is. */
export async function listImportJobsForTenant(user: TenantUser) {
  const own = user.tenantId ? '"tenantId" = $1' : '"tenantId" is null';
  return query(
    `select ${IMPORT_JOB_COLUMNS}, (mapping->'prepared') - 'foreign' as prepared,
            case when mapping->'prepared' is not null then (select u.name from "User" u where u.id = "ImportJob"."userId" and u."tenantId" = "ImportJob"."tenantId") end as "preparedBy"
     from "ImportJob"
     where ${own} and (status = 'PENDING_APPROVAL' or id in (select id from "ImportJob" where ${own} order by "createdAt" desc limit 50))
     order by "createdAt" desc`,
    user.tenantId ? [user.tenantId] : [],
  );
}

// P3 WP-3M: one import's downloadable row report (every row's outcome and reason; CSV-safe cells).
export async function getImportJobReportForTenant(user: TenantUser, jobId: string) {
  if (!user.tenantId) return null;
  const job = await queryOne<any>(
    `select id, module, "filePath", status, stats, errors, report from "ImportJob" where id = $1 and "tenantId" = $2`,
    [jobId, user.tenantId],
  );
  if (!job) return null;
  return { id: String(job.id), module: String(job.module), fileName: job.filePath ? String(job.filePath) : null, csv: buildImportReportCsv(job) };
}

// Staged validation: classifies every row as would-create/would-update/would-skip/error
// against the exact same mapping + duplicate-detection logic the real run uses, without
// writing anything -- lets an admin catch a bad mapping or an unexpectedly large
// duplicateMode=UPDATE blast radius before committing to it.
// `everyFailure`: failReasons names every row that won't be imported, instead of a few for each reason.
// `newOptions`: a person's own import, whose new values may become options of dropdowns; the answer then names them.
export async function previewImportForTenant(user: TenantUser, input: ImportInput, { everyFailure = false, newOptions = false }: { everyFailure?: boolean; newOptions?: boolean } = {}) {
  const importModule = normalizeImportModule(input.module);
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const duplicateMode = input.duplicateMode === "UPDATE" || input.duplicateMode === "CREATE" ? input.duplicateMode : "SKIP";
  let wouldCreate = 0;
  let wouldUpdate = 0;
  let wouldSkip = 0;
  const rowErrors: Array<{ row: number; message: string; reason: string }> = [];
  const rowWarnings: Array<{ row: number; message: string }> = [];
  let flagCellsSkipped = 0;
  let phonesReadAsInternational = 0;
  if (importModule === "LEAD") assertLeadAction(user as any, "import");
  const defaultPhoneCountry = importModule === "LEAD" ? await getTenantPhoneCountry(user.tenantId) : "IN";
  const flagAccess = flagAccessForUser(user as never);

  // Owner's answer 36 (25 Dec 2026): rows the workspace's field rules will refuse are counted here too,
  // by the same judgement the run's save makes (lib/server/import-field-check.ts). Rows are looked at a
  // batch at a time: first what needs no reading (flags, phone); then the duplicates of the whole batch
  // in one query (26 Dec 2026: it was one query per row, lib/server/import-duplicates.ts) and the stored
  // values of the records the batch would update, read once; then row by row, in the file's order, the
  // right to import and, for a row with custom columns, its custom values.
  const fieldChecker = importFieldChecker(user as never, importModule, newOptions);
  const fail = (row: number, message: string, reason = message) => rowErrors.push({ row, message, reason });
  const failureOf = (error: unknown) => (error instanceof AccessDeniedError ? error.userMessage : error instanceof Error ? importRowFailureReason(error.message) : "Row could not be evaluated");
  // The run writes the rows one after another, so a row that repeats the email (or lead and title) of
  // an earlier NEW row of the same file is a duplicate of the record that row creates: skipped, or an
  // update of it. The preview counted both as new until 26 Dec 2026. Each row counted as a create is
  // remembered by the key the lookup matches by, under a name of its own in place of the id it
  // doesn't have yet. Not for activities (import-duplicates.ts says why), nor when duplicates are created anyway.
  const createdEarlier = new Map<string, { id: string; typeId: string | null }>();
  for (let start = 0; start < rows.length; start += IMPORT_PREVIEW_BATCH) {
    const batchRows: Array<{ index: number; payload: Record<string, unknown> }> = [];
    for (let index = start; index < Math.min(rows.length, start + IMPORT_PREVIEW_BATCH); index++) {
      try {
        const leftOut: string[] = [], payload = await importRowPayload(user.tenantId, importModule, rows[index], input.mappings, leftOut);
        // P3 WP-3M: an unaccepted flag value fails the row; a flag the importer can't edit is skipped.
        const { cells, ignoredNote } = importRowFlagCells(importModule, payload, flagAccess);
        const skippedNotes = flagNoteTexts(planFlagIntake(cells, flagAccess, null).notes.filter(note => note.outcome === "NOT_EDITABLE"));
        flagCellsSkipped += skippedNotes.length;
        for (const message of [...skippedNotes, ...(ignoredNote ? [ignoredNote] : []), ...leftOut]) rowWarnings.push({ row: index + 1, message });
        if (importModule === "LEAD" && payload.phone !== undefined) {
          const read = phoneForImport(payload.phone, defaultPhoneCountry);
          payload.phone = read.phone;
          if (read.warning) { phonesReadAsInternational += 1; rowWarnings.push({ row: index + 1, message: read.warning }); }
        }
        batchRows.push({ index, payload });
      } catch (error) {
        fail(index + 1, failureOf(error));
      }
    }
    const duplicates = await findDuplicatesForImport(user, importModule, batchRows.map((item) => item.payload));
    const hasCustomColumns = (payload: Record<string, unknown>) => !!payload.customFields && typeof payload.customFields === "object";
    // The stored values of the existing records this batch would update, for the rows with custom columns.
    if (fieldChecker && duplicateMode === "UPDATE") {
      const existing = batchRows.flatMap((item, position) => (duplicates[position].id && !duplicates[position].error && hasCustomColumns(item.payload) ? [duplicates[position].id!] : []));
      if (existing.length) await fieldChecker.load(existing);
    }
    for (const [position, item] of batchRows.entries()) {
      const found = duplicates[position];
      try {
        if (found.error) throw found.error;
        const earlier = !found.id && found.sameAs && duplicateMode !== "CREATE" ? createdEarlier.get(found.sameAs) ?? null : null;
        const duplicateId = found.id ?? earlier?.id ?? null;
        const skips = !!duplicateId && duplicateMode === "SKIP";
        const updates = !!duplicateId && duplicateMode === "UPDATE";
        // The right to import: an update is checked against the matched record's type; a record an
        // earlier row creates has that row's type.
        if (!skips) await assertImportRowAllowed(user, importModule, earlier && updates && importModule === "OPPORTUNITY" ? { ...item.payload, opportunityTypeId: earlier.typeId } : item.payload, updates && found.id ? found.id : null);
        if (importModule === "LEAD" && !skips && !updates && !item.payload.name) { fail(item.index + 1, "Lead name is required."); continue; }
        // The first new row with its key: a later row with the same key is a duplicate of the record it creates.
        const createsAs = !duplicateId && found.sameAs && duplicateMode !== "CREATE" && !createdEarlier.has(found.sameAs) ? `new-row-${item.index + 1}` : null;
        // A skipped row writes nothing, so its values are not looked at.
        const judged = !!fieldChecker && !skips && hasCustomColumns(item.payload);
        const problem = judged ? await fieldChecker!.check(item.payload, updates ? duplicateId : null, createsAs) : null;
        if (problem) { fail(item.index + 1, problem.message, problem.reason); continue; }
        if (skips) wouldSkip += 1;
        else if (updates) wouldUpdate += 1;
        else {
          wouldCreate += 1;
          if (createsAs) {
            createdEarlier.set(found.sameAs!, { id: createsAs, typeId: importModule === "OPPORTUNITY" && item.payload.opportunityTypeId ? String(item.payload.opportunityTypeId) : null });
            if (!judged) fieldChecker?.created(createsAs, item.payload);
          }
        }
      } catch (error) {
        fail(item.index + 1, failureOf(error));
      }
    }
  }
  rowErrors.sort((a, b) => a.row - b.row);

  return {
    ...(newOptions ? { newOptions: fieldChecker?.plannedOptions() ?? [] } : {}),
    total: rows.length,
    wouldCreate,
    wouldUpdate,
    wouldSkip,
    wouldFail: rowErrors.length,
    isDestructive: duplicateMode === "UPDATE" && wouldUpdate > 0,
    sampleErrors: rowErrors.slice(0, 10).map(({ row, message }) => ({ row, message })),
    // Every row that won't be imported, by reason, with a few example rows.
    failReasons: everyFailure ? groupImportFailures(rowErrors, rowErrors.length) : groupImportFailures(rowErrors),
    flagCellsSkipped,
    phonesReadAsInternational,
    sampleWarnings: rowWarnings.slice(0, 10),
  };
}

// The uploaded file's own name, for "Import: <file name>" on the records it touched. Only the
// last path part, at most 200 characters.
export function importFileLabel(name: unknown) {
  const base = typeof name === "string" ? name.split(/[\\/]/).pop()!.trim() : "";
  return base ? base.slice(0, 200) : "inline.csv";
}

// duplicateMode=UPDATE overwrites existing records in bulk -- the one genuinely destructive
// shape an import can take (CREATE-only and SKIP-duplicates are purely additive) -- so it
// starts life gated behind an explicit approval step instead of going straight to the queue.
// So does every import an AI app prepared (`prepared`), whatever it does: it is never queued here.
export async function queueImportForTenant(user: TenantUser, input: ImportInput, { prepared, client }: { prepared?: PreparedImport; client?: Queryable } = {}) {
  const importModule = normalizeImportModule(input.module);
  if (importModule === "LEAD") assertLeadAction(user as any, "import");
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const duplicateMode = input.duplicateMode === "UPDATE" || input.duplicateMode === "CREATE" ? input.duplicateMode : "SKIP";
  const now = new Date().toISOString();
  const jobId = randomUUID();
  const defaultPhoneCountry = importModule === "LEAD" ? await getTenantPhoneCountry(user.tenantId, client) : undefined;
  const waits = duplicateMode === "UPDATE" || !!prepared;
  const initialStatus = waits ? "PENDING_APPROVAL" : "QUEUED";

  await execute(
    `insert into "ImportJob" (
       id, "tenantId", "userId", module, "filePath", status, mapping, rows, stats, errors, "cancelRequested", "createdAt", "updatedAt"
     ) values ($1, $2, $3, $4, $11, $5, $6, $7, $8, $9, false, $10, $10)`,
    [
      jobId,
      user.tenantId,
      user.id,
      importModule,
      initialStatus,
      jsonbParam({ fields: input.mappings ?? [], duplicateMode, defaultPhoneCountry, ...(prepared ? { prepared } : {}) }),
      jsonbParam(rows),
      jsonbParam({ total: rows.length, processed: 0, created: 0, updated: 0, skipped: 0, failed: 0 }),
      jsonbParam([]),
      now,
      importFileLabel(input.fileName),
    ],
    client,
  );
  await createAuditLog(user, "CREATE", "IMPORT_JOB", jobId, null, { module: importModule, duplicateMode, rowCount: rows.length, status: initialStatus, ...(prepared ? { preparedWith: prepared.app } : {}) }, null, client);

  if (!waits) await enqueueImportJob(jobId, user.tenantId).catch(() => undefined);

  return queryOne<any>(`select ${IMPORT_JOB_COLUMNS} from "ImportJob" where id = $1`, [jobId], client);
}

export async function approveImportJob(user: TenantUser, jobId: string) {
  // One an AI app prepared runs with the rights of the person who prepared it: are those still there?
  const { assertPreparedImportMayStart } = await import("@/lib/server/mcp/imports");
  await assertPreparedImportMayStart(user, jobId);
  const job = await queryOne<any>(
    `update "ImportJob"
     set status = 'QUEUED', "updatedAt" = $1
     where id = $2 and status = 'PENDING_APPROVAL' and ${user.tenantId ? '"tenantId" = $3' : '"tenantId" is null'}
     returning ${IMPORT_JOB_COLUMNS}`,
    user.tenantId ? [new Date().toISOString(), jobId, user.tenantId] : [new Date().toISOString(), jobId],
  );
  if (!job) throw new Error("IMPORT_JOB_NOT_PENDING_APPROVAL");
  await createAuditLog(user, "UPDATE", "IMPORT_JOB", jobId, null, null, { status: { before: "PENDING_APPROVAL", after: "QUEUED" } });
  await enqueueImportJob(jobId, user.tenantId).catch(() => undefined);
  return job;
}

// Rejected, or cancelled before it started: it never runs, so the people in its rows aren't kept.
export async function rejectImportJob(user: TenantUser, jobId: string) {
  const job = await queryOne<any>(
    `update "ImportJob"
     set status = 'REJECTED', rows = null, "updatedAt" = $1
     where id = $2 and status = 'PENDING_APPROVAL' and ${user.tenantId ? '"tenantId" = $3' : '"tenantId" is null'}
     returning ${IMPORT_JOB_COLUMNS}`,
    user.tenantId ? [new Date().toISOString(), jobId, user.tenantId] : [new Date().toISOString(), jobId],
  );
  if (!job) throw new Error("IMPORT_JOB_NOT_PENDING_APPROVAL");
  await createAuditLog(user, "UPDATE", "IMPORT_JOB", jobId, null, null, { status: { before: "PENDING_APPROVAL", after: "REJECTED" } });
  return job;
}

// Cooperative cancel: a job still QUEUED (worker hasn't picked it up yet) can be cancelled
// outright; one already PROCESSING can only ask nicely via cancelRequested, checked between
// rows in processImportJob below -- there's no way to interrupt a row already mid-write.
export async function cancelImportJob(user: TenantUser, jobId: string) {
  const queuedCancel = await queryOne<any>(
    `update "ImportJob"
     set status = 'CANCELLED', rows = null, "updatedAt" = $1
     where id = $2 and status = 'QUEUED' and ${user.tenantId ? '"tenantId" = $3' : '"tenantId" is null'}
     returning ${IMPORT_JOB_COLUMNS}`,
    user.tenantId ? [new Date().toISOString(), jobId, user.tenantId] : [new Date().toISOString(), jobId],
  );
  if (queuedCancel) {
    await createAuditLog(user, "UPDATE", "IMPORT_JOB", jobId, null, null, { status: { before: "QUEUED", after: "CANCELLED" } });
    return queuedCancel;
  }
  const flagged = await queryOne<any>(
    `update "ImportJob"
     set "cancelRequested" = true, "updatedAt" = $1
     where id = $2 and status = 'PROCESSING' and ${user.tenantId ? '"tenantId" = $3' : '"tenantId" is null'}
     returning ${IMPORT_JOB_COLUMNS}`,
    user.tenantId ? [new Date().toISOString(), jobId, user.tenantId] : [new Date().toISOString(), jobId],
  );
  if (!flagged) throw new Error("IMPORT_JOB_NOT_CANCELLABLE");
  await createAuditLog(user, "UPDATE", "IMPORT_JOB", jobId, null, null, { cancelRequested: { before: false, after: true } });
  return flagged;
}

// Worker-invoked: atomically claims the job (QUEUED -> PROCESSING) so a duplicate/retried
// job message can't double-process the same rows, then runs the same per-row mapping +
// duplicate-detection + create/update logic the old synchronous runImportForTenant used.
// WP07 (F04): BACKGROUND_JOB, disposition B -- its one caller is the worker's own
// "imports.process" dynamic job, with no ambient tenant context; the ImportJob row is claimed
// by id alone, tenant unknown until the row resolves it.
// Round-2 plan wave 3, B4: an import holds a lease while it runs and saves its progress every 25
// rows. If the worker stops part-way, the lease runs out and transfers.recoverStale queues it
// again; the next run picks up from the last row that wrote a record (lib/server/import-rows.ts)
// instead of finding it "processing" and giving up (which left it stuck forever). After MAX_TRANSFER_ATTEMPTS it is marked failed instead.
export async function processImportJob(importJobId: string) {
  const claimed = await queryOneAsSystem<any>(
    `update "ImportJob"
     set status = 'PROCESSING', attempts = attempts + 1, "leaseExpiresAt" = now() + ($3 || ' milliseconds')::interval, "updatedAt" = $1
     where id = $2 and (status = 'QUEUED' or (status = 'PROCESSING' and "leaseExpiresAt" < now()))
     returning id, "tenantId", "userId", module, "filePath", mapping, rows, progress, attempts`,
    [new Date().toISOString(), importJobId, String(TRANSFER_LEASE_MS)],
  );
  if (!claimed) return null;
  const attempt = Number(claimed.attempts);
  if (attempt > MAX_TRANSFER_ATTEMPTS) {
    await failStaleImportJob(importJobId, attempt);
    return null;
  }

  const requester = await getActingUserById(claimed.userId);
  const user: TenantUser = requester ? (requester as TenantUser) : { id: claimed.userId, tenantId: claimed.tenantId };
  // P3 WP-3M (found by its native check): the worker has no request context, so with ENFORCE_TENANT_RLS=true
  // every query below without an explicit client (the duplicate lookup, the progress and final status
  // writes) ran with an empty workspace and saw no rows. The claimed job is one workspace's work: run the
  // rest in that workspace's context (the restricted login and its row security then apply as intended).
  return runWithTenantContext(
    { tenantId: claimed.tenantId ?? null, userId: claimed.userId ?? null, roleId: (requester as { roleId?: string | null } | null)?.roleId ?? null, requestId: null },
    () => processClaimedImportJob(importJobId, claimed, attempt, user),
  );
}

async function processClaimedImportJob(importJobId: string, claimed: any, attempt: number, user: TenantUser) {
  // Every record this import creates or updates says "Import: <file name>".
  const writer: TenantUser = { ...user, changeSource: { kind: "IMPORT", id: importJobId, label: claimed.filePath ?? null } };
  // New values of its dropdowns may become options, except when an AI app prepared it (lib/server/new-options.ts).
  if (!claimed.mapping?.prepared) writer.newOptions = [];
  const importModule = claimed.module as ImportModule;
  const rows: Record<string, unknown>[] = Array.isArray(claimed.rows) ? claimed.rows : [];
  const mappings: ImportMapping[] | undefined = claimed.mapping?.fields;
  const duplicateMode: "SKIP" | "UPDATE" | "CREATE" = claimed.mapping?.duplicateMode ?? "SKIP";

  const defaultPhoneCountry = isPhoneCountry(claimed.mapping?.defaultPhoneCountry) ? claimed.mapping.defaultPhoneCountry : await getTenantPhoneCountry(user.tenantId);
  if (importModule === "LEAD" && !isPhoneCountry(claimed.mapping?.defaultPhoneCountry)) {
    await execute(`update "ImportJob" set mapping = coalesce(mapping, '{}'::jsonb) || $1::jsonb where id = $2 and attempts = $3`, [JSON.stringify({ defaultPhoneCountry }), importJobId, attempt]);
  }

  // A resumed run continues from the saved row with the counts so far, and then from the last row that wrote
  // a record after it: what earlier runs did there is taken over, never done again (INT-21).
  const saved = claimed.progress && typeof claimed.progress === "object" ? claimed.progress : {};
  const savedNext = Math.max(0, Math.min(rows.length, Number(saved.next ?? 0) || 0));
  const rowErrors: Array<{ row: number; message: string }> = Array.isArray(saved.errors) ? saved.errors : [];
  let created = Number(saved.created ?? 0) || 0;
  let updated = Number(saved.updated ?? 0) || 0;
  let skipped = Number(saved.skipped ?? 0) || 0;
  let cancelled = false;
  // P3 WP-3M: every row's outcome and reason (the downloadable report). Saved with the progress. Until 1 Jan 2027
  // it was saved every 500 rows: what an import interrupted before then can't account for is a recorded gap.
  const report: ImportReportEntry[] = Array.isArray(saved.report) ? saved.report : [];
  const gaps: Array<[number, number]> = Array.isArray(saved.gaps) ? saved.gaps : [];
  const reportNext = Number.isInteger(saved.reportNext) ? Number(saved.reportNext) : 0;
  if (savedNext > reportNext) gaps.push([reportNext, savedNext]);
  let inProgress = report.length; // entries that are in the saved progress
  const earlier = attempt > 1 && user.tenantId ? await keptImportRows(importJobId, savedNext) : null;
  if (earlier?.last) {
    report.push(...earlier.entries);
    rowErrors.push(...earlier.errors);
    created += earlier.created; updated += earlier.updated; skipped += earlier.skipped;
    const last = report[report.length - 1];
    if (last[1] === "C") report[report.length - 1] = withNote(last, STEPS_UNSURE_NOTE);
  }
  const startIndex = Math.max(savedNext, earlier?.last ?? 0);
  let reached = startIndex;
  // What the next row that writes a record takes with it: the outcomes since the last save.
  let keptReport = report.length, keptErrors = rowErrors.length;
  const flagAccess = flagAccessForUser(user as never);
  const flagContext = importFlagContext(writer, importJobId);

  // Saves progress and renews the lease; null when another run has taken this job over. Only the outcomes since
  // the last save are sent: the database adds them to the report it has.
  const checkpoint = async (next: number) => {
    const row = await queryOneAsSystem<{ cancelRequested: boolean }>(
      `update "ImportJob"
       set progress = $2::jsonb || jsonb_build_object('report', coalesce(progress->'report', '[]'::jsonb) || $5::jsonb),
           "leaseExpiresAt" = now() + ($4 || ' milliseconds')::interval, "updatedAt" = now()
       where id = $1 and status = 'PROCESSING' and attempts = $3
       returning "cancelRequested"`,
      [importJobId, jsonbParam({ next, created, updated, skipped, errors: rowErrors, gaps, reportNext: next }), attempt, String(TRANSFER_LEASE_MS), jsonbParam(report.slice(inProgress))],
    );
    inProgress = keptReport = report.length;
    keptErrors = rowErrors.length;
    return row;
  };
  // A row whose record is saved, and with it every outcome before it.
  const done = (entry: ImportReportEntry) => {
    if (entry[1] === "C") created += 1; else updated += 1;
    keptReport = report.push(entry);
    keptErrors = rowErrors.length;
  };

  // The duplicates of the next IMPORT_RUN_LOOKUP_ROWS rows in one query (26 Dec 2026: it was one query
  // per row), read from the rows as they are mapped: what follows for a row (flags, phone) doesn't
  // touch the values the lookup matches by. Rows are still written one after another, and a row must
  // see what an earlier row wrote: once a row of the batch creates or updates a record, a later row
  // of the batch that shares its key is looked up by itself again, as every row was before.
  let lookedUp: { from: number; answers: ImportDuplicateAnswer[]; written: Set<string> } | null = null;
  const duplicateOf = async (index: number, payload: Record<string, unknown>) => {
    if (!lookedUp || index < lookedUp.from || index >= lookedUp.from + lookedUp.answers.length) {
      const batch: Array<Record<string, unknown> | null> = [];
      for (let at = index; at < Math.min(rows.length, index + IMPORT_RUN_LOOKUP_ROWS); at++) {
        try { batch.push(await importRowPayload(user.tenantId, importModule, rows[at], mappings)); } catch { batch.push(null); }
      }
      lookedUp = { from: index, answers: await findDuplicatesForImport(writer, importModule, batch), written: new Set() };
    }
    const { answers, written } = lookedUp;
    const answer = answers[index - lookedUp.from];
    const again = answer.alone || answer.touches.some((key) => written.has(key));
    const id = again ? await findDuplicateForImport(writer, importModule, payload) : answer.id;
    if (!again && answer.error) throw answer.error;
    return { id, writes: () => { for (const key of answer.touches) written.add(key); } };
  };

  for (let index = startIndex; index < rows.length; index++) {
    const row = rows[index];
    if (index % 25 === 0 || index === startIndex) {
      await addNewOptions(writer);
      const current = await checkpoint(index);
      if (!current) return null; // lost the lease to a newer run
      if (current.cancelRequested) {
        cancelled = true;
        break;
      }
    }
    reached = index + 1;
    const noted = writer.newOptions?.length ?? 0;
    let wrote = null as ImportReportEntry | null;
    const keep = async (client: Queryable, entry: ImportReportEntry) => {
      if (user.tenantId) await keepImportRow(client, { importJobId, attempt }, [...report.slice(keptReport), entry], rowErrors.slice(keptErrors));
      wrote = entry;
    };
    try {
      const leftOut: string[] = [], payload = await importRowPayload(user.tenantId, importModule, row, mappings, leftOut);
      const { cells, ignoredNote } = importRowFlagCells(importModule, payload, flagAccess);
      const extraNotes = [...(ignoredNote ? [ignoredNote] : []), ...leftOut];
      const intake: FlagIntake = { cells, access: flagAccess, context: flagContext };
      if (importModule === "LEAD" && payload.phone !== undefined) {
        const read = phoneForImport(payload.phone, defaultPhoneCountry);
        payload.phone = read.phone;
        if (read.warning) extraNotes.push(read.warning);
      }
      const duplicate = await duplicateOf(index, payload);
      const duplicateId = duplicate.id;
      if (duplicateId && duplicateMode === "SKIP") {
        skipped += 1;
        report.push(reportEntry(index + 1, "S", duplicateId, `Duplicate of an existing ${importModule.toLowerCase()} (Skip duplicates).`,
          [...(hasFlagCells(cells) ? ["Its do-not-contact values were not applied (the row was skipped)"] : []), ...extraNotes]));
        continue;
      }
      // From here the row writes (an update or a create): a later row of this batch with its key looks again.
      duplicate.writes();
      if (duplicateId && duplicateMode === "UPDATE") {
        await assertImportRowAllowed(writer, importModule, payload, duplicateId);
        await updateImportedRecord(writer, importModule, duplicateId, payload, importModule === "LEAD" ? intake : undefined, async (client, result) => {
          const linked = importModule === "OPPORTUNITY" && hasFlagCells(cells) ? await applyImportFlagsToLinkedLead(client, writer, duplicateId, intake) : null;
          await keep(client, reportEntry(index + 1, "U", duplicateId, result.updated ? "Matched an existing record (Update duplicates)." : "Matched an existing record; nothing to change.",
            [...importFlagNotes(result.flags), ...linkedLeadNotes(linked), ...extraNotes]));
        });
        done(wrote!);
        continue;
      }
      let flagResult: FlagIntakeResult | null = null;
      await assertImportRowAllowed(writer, importModule, payload, null);
      await createImportedRecord(writer, importModule, payload, importModule === "LEAD" ? { ...intake, onResult: (result) => { flagResult = result; } } : undefined, async (client, recordId) => {
        const linked = importModule === "OPPORTUNITY" && recordId && hasFlagCells(cells) ? await applyImportFlagsToLinkedLead(client, writer, recordId, intake) : null;
        await keep(client, reportEntry(index + 1, "C", recordId, null, [...importFlagNotes(flagResult), ...linkedLeadNotes(linked), ...extraNotes]));
      });
      done(wrote!);
    } catch (error) {
      if (error instanceof ImportTakenOverError) return null; // nothing of this row was written: the newer run does it
      if (wrote && user.tenantId && await isImportRowKept(user.tenantId, importJobId, index + 1)) {
        // The record is there; a step after it failed. "Failed" would have it imported again.
        console.error("A step after an imported record failed", redactForLog(error));
        done(wrote[1] === "C" ? withNote(wrote, STEPS_UNSURE_NOTE) : wrote);
        continue;
      }
      writer.newOptions?.splice(noted);
      const message = importErrorMessage(error, "Import failed");
      rowErrors.push({ row: index + 1, message });
      report.push(reportEntry(index + 1, "F", null, importRowFailureReason(message)));
    }
  }

  await addNewOptions(writer);
  const processed = created + updated + skipped + rowErrors.length;
  const stats = { total: rows.length, processed, created, updated, skipped, failed: rowErrors.length };
  const finalStatus = cancelled ? "CANCELLED" : rowErrors.length > 0 ? "COMPLETED_WITH_ERRORS" : "COMPLETED";

  const data = await queryOne<any>(
    `update "ImportJob"
     set status = $1, stats = $2, errors = $3, rows = null, progress = null, "leaseExpiresAt" = null, "updatedAt" = $4, report = $7
     where id = $5 and attempts = $6
     returning ${IMPORT_JOB_COLUMNS}`,
    [finalStatus, jsonbParam(stats), jsonbParam(rowErrors), new Date().toISOString(), importJobId, attempt,
      jsonbParam({ version: 1, entries: report, gaps, processedUntil: cancelled ? reached : rows.length })],
  );
  if (!data) return null; // a newer run took over and will finish it
  await forgetImportRows(importJobId, user.tenantId).catch(() => undefined);
  await createAuditLog(user, "UPDATE", "IMPORT_JOB", importJobId, null, data, stats);
  await createUserNotification({
    tenantId: claimed.tenantId,
    userId: claimed.userId,
    title: cancelled ? "Import cancelled" : rowErrors.length > 0 ? "Import completed with errors" : "Import completed",
    message: `${importModule} import: ${created} created, ${updated} updated, ${skipped} skipped, ${rowErrors.length} failed.`,
    data: { type: "imports.process", importJobId, stats },
  }).catch(() => undefined);
  return data;
}

// An import that ran out of attempts: failed, with the counts it reached, and the requester told.
// `neverStarted`: one that waited too long in the queue; none of its rows were imported.
// Its rows (names, phones, emails) go with it, as when an import finishes: a failed import is never run
// again, and its row report and its undo use `report`. (The counts below still see the rows: an update
// reads the values from before it.)
export async function failStaleImportJob(importJobId: string, attempts: number, neverStarted = false) {
  // What its last runs created after the last save (INT-21): without it the report and the undo would miss those records.
  const kept = neverStarted ? null : await keptImportRows(importJobId);
  const job = await queryOneAsSystem<any>(
    `update "ImportJob"
     set status = 'FAILED', rows = null, progress = null, "leaseExpiresAt" = null, "updatedAt" = now(),
         stats = jsonb_build_object('total', coalesce(jsonb_array_length(rows), 0), 'processed', greatest(coalesce((progress->>'next')::int, 0), $6::int),
                                    'created', coalesce((progress->>'created')::int, 0) + $7::int, 'updated', coalesce((progress->>'updated')::int, 0) + $8::int,
                                    'skipped', coalesce((progress->>'skipped')::int, 0) + $9::int, 'failed', coalesce(jsonb_array_length(progress->'errors'), 0) + jsonb_array_length($5::jsonb)),
         errors = coalesce(progress->'errors', '[]'::jsonb) || $5::jsonb || jsonb_build_array(jsonb_build_object('row', 0, 'message', $2::text)),
         report = jsonb_build_object('version', 1, 'entries', (case when jsonb_typeof(progress->'report') = 'array' then progress->'report' else '[]'::jsonb end) || $4::jsonb,
                                     'gaps', (case when jsonb_typeof(progress->'gaps') = 'array' then progress->'gaps' else '[]'::jsonb end) || jsonb_build_array(jsonb_build_array(coalesce((progress->>'reportNext')::int, 0), coalesce((progress->>'next')::int, 0))),
                                     'processedUntil', greatest(coalesce((progress->>'next')::int, 0), $6::int))
     where id = $1 and status = $3
     returning "tenantId", "userId", module`,
    [importJobId, neverStarted ? "The import never started. Nothing was imported." : `The import stopped ${attempts - 1} times part-way and was not finished. Rows before the stop were imported.`, neverStarted ? "QUEUED" : "PROCESSING",
      jsonbParam(kept?.entries ?? []), jsonbParam(kept?.errors ?? []), kept?.last ?? 0, kept?.created ?? 0, kept?.updated ?? 0, kept?.skipped ?? 0],
  );
  if (!job) return;
  await forgetImportRows(importJobId, job.tenantId).catch(() => undefined);
  await createUserNotification({
    tenantId: job.tenantId,
    userId: job.userId,
    title: "Import failed",
    message: neverStarted
      ? `${job.module} import never started, so nothing was imported. Import the file again if you still need it.`
      : `${job.module} import stopped part-way and could not be finished. Check the import's results before running it again.`,
    data: { type: "imports.process", importJobId, failed: true },
  }).catch(() => undefined);
}

export async function listImportTemplatesForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  return query<any>(
    `select id, name, module, mapping, "duplicateMode", "createdAt", "updatedAt"
     from "ImportTemplate" where "tenantId" = $1 and "deletedAt" is null order by name asc`,
    [user.tenantId],
  );
}

export async function createImportTemplateForTenant(
  user: TenantUser,
  input: { name?: string; module?: string; mappings?: ImportMapping[]; duplicateMode?: "SKIP" | "UPDATE" | "CREATE" }
) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const name = String(input.name ?? "").trim();
  if (!name) throw new UserError("IMPORT_TEMPLATE_NAME_REQUIRED", "Give the import template a name.");
  const importModule = normalizeImportModule(input.module);
  const now = new Date().toISOString();
  try {
    const template = await queryOne<any>(
      `insert into "ImportTemplate" (id, "tenantId", name, module, mapping, "duplicateMode", "createdBy", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $8)
       returning id, name, module, mapping, "duplicateMode", "createdAt", "updatedAt"`,
      [randomUUID(), user.tenantId, name, importModule, jsonbParam(input.mappings ?? []), input.duplicateMode ?? "SKIP", user.id, now],
    );
    if (!template) throw new Error("IMPORT_TEMPLATE_INSERT_FAILED");
    return template;
  } catch (error) {
    if (error instanceof DatabaseError && error.code === "23505") throw new Error("DUPLICATE_IMPORT_TEMPLATE_NAME");
    throw error;
  }
}

// Delete archives the template (decision 31); restore within 30 days.
export async function deleteImportTemplateForTenant(user: TenantUser, templateId: string) {
  const { archiveItemForTenant } = await import("@/lib/server/archive-items");
  return archiveItemForTenant(user as any, "import-template", templateId);
}

export async function listWebhooksForTenant(user: TenantUser) {
  await assertTenantModule(user, "DATA_PLATFORM");
  return query(
    `select id,
            coalesce(nullif(url, ''), 'Webhook') as name,
            url,
            events,
            "isActive",
            (secret is not null and secret <> '') as "hasSecret",
            "rateLimitPerMinute",
            "phoneFormat",
            "createdAt",
            "updatedAt"
     from "WebhookSubscription"
     where ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'}
     order by "createdAt" desc`,
    user.tenantId ? [user.tenantId] : [],
  );
}

export async function createWebhookForTenant(user: TenantUser, input: WebhookInput) {
  await assertTenantModule(user, "DATA_PLATFORM");
  if (input.phoneFormat !== undefined && !isPhoneFormat(input.phoneFormat)) throw new PhoneValidationError("Select a valid phone output format.");
  const name = String(input.name ?? "").trim();
  const url = String(input.url ?? "").trim();
  if (!name || !url) throw new UserError("WEBHOOK_NAME_URL_REQUIRED", "Give the webhook a name and an address.");
  // F07 fix (WP06): rejected at save time with a clear error, in addition to the delivery-time
  // recheck in webhook-outbox.ts (a hostname's DNS record can change between the two).
  await assertSafeOutboundUrl(url);
  const now = new Date().toISOString();
  const rateLimitPerMinute = Number.isFinite(input.rateLimitPerMinute) && Number(input.rateLimitPerMinute) > 0 ? Math.round(Number(input.rateLimitPerMinute)) : 60;
  const webhookId = randomUUID();
  const webhook = await queryOne<any>(
    `insert into "WebhookSubscription" (
       id, "tenantId", url, events, secret, "isActive", "rateLimitPerMinute", "createdAt", "updatedAt", "phoneFormat"
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9)
     returning id, coalesce(nullif(url, ''), 'Webhook') as name, url, events, "isActive", (secret is not null and secret <> '') as "hasSecret", "rateLimitPerMinute", "phoneFormat", "createdAt", "updatedAt"`,
    [
      webhookId,
      user.tenantId,
      url,
      JSON.stringify(Array.isArray(input.events) && input.events.length > 0 ? input.events : ["LEAD_CREATED"]),
      input.secret ? sealSecret(String(input.secret), webhookSecretContext(user.tenantId, webhookId)) : null,
      input.isActive !== false,
      rateLimitPerMinute,
      now,
      input.phoneFormat ?? "E164",
    ],
  );
  if (!webhook) throw new Error("WEBHOOK_CREATE_FAILED");
  await createAuditLog(user, "CREATE", "WEBHOOK", webhook.id, null, webhook, null);
  return webhook;
}

// Covers both editing the event subscription list and pause/resume (isActive) -- there was
// previously no update path at all for a WebhookSubscription (create/delete only), so a
// subscription's events could never actually be changed once created.
export async function updateWebhookForTenant(user: TenantUser, id: string, input: Partial<WebhookInput>) {
  if (input.phoneFormat !== undefined && !isPhoneFormat(input.phoneFormat)) throw new PhoneValidationError("Select a valid phone output format.");
  await assertTenantModule(user, "DATA_PLATFORM");
  const existing = await queryOne<any>(
    `select id, url, events, "isActive", secret, "rateLimitPerMinute", "phoneFormat" from "WebhookSubscription" where id = $1 and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'}`,
    user.tenantId ? [id, user.tenantId] : [id],
  );
  if (!existing) throw new Error("WEBHOOK_NOT_FOUND");

  const nextUrl = input.url !== undefined ? String(input.url).trim() : existing.url;
  // F07 fix (WP06): only revalidate when the URL is actually being changed -- an existing,
  // already-delivering subscription's unchanged URL shouldn't suddenly fail to save because a
  // different field was edited.
  if (input.url !== undefined) await assertSafeOutboundUrl(nextUrl);
  const nextEvents = Array.isArray(input.events) && input.events.length > 0 ? input.events : existing.events;
  const nextIsActive = input.isActive !== undefined ? Boolean(input.isActive) : existing.isActive;
  const nextSecret = input.secret !== undefined ? (input.secret ? sealSecret(String(input.secret), webhookSecretContext(user.tenantId, id)) : null) : existing.secret;
  const nextRateLimit = Number.isFinite(input.rateLimitPerMinute) && Number(input.rateLimitPerMinute) > 0 ? Math.round(Number(input.rateLimitPerMinute)) : existing.rateLimitPerMinute;

  const webhook = await queryOne<any>(
    `update "WebhookSubscription"
     set url = $1, events = $2, "isActive" = $3, secret = $4, "rateLimitPerMinute" = $5, "updatedAt" = $6, "phoneFormat" = ${user.tenantId ? '$9' : '$8'}
     where id = $7 and ${user.tenantId ? '"tenantId" = $8' : '"tenantId" is null'}
     returning id, coalesce(nullif(url, ''), 'Webhook') as name, url, events, "isActive", (secret is not null and secret <> '') as "hasSecret", "rateLimitPerMinute", "phoneFormat", "createdAt", "updatedAt"`,
    user.tenantId
      ? [nextUrl, JSON.stringify(nextEvents), nextIsActive, nextSecret, nextRateLimit, new Date().toISOString(), id, user.tenantId, input.phoneFormat ?? existing.phoneFormat ?? "E164"]
      : [nextUrl, JSON.stringify(nextEvents), nextIsActive, nextSecret, nextRateLimit, new Date().toISOString(), id, input.phoneFormat ?? existing.phoneFormat ?? "E164"],
  );
  if (!webhook) throw new Error("WEBHOOK_UPDATE_FAILED");
  // The signing secret is never returned or written to the audit log (round-2 plan S2).
  const { secret: _existingSecret, ...existingWithoutSecret } = existing;
  await createAuditLog(user, "UPDATE", "WEBHOOK", id, { ...existingWithoutSecret, hasSecret: !!_existingSecret }, webhook, { isActive: { before: existing.isActive, after: nextIsActive } });
  // G5 §3.5: a replaced or removed signing secret gets its own CREDENTIAL_CHANGED row (name only).
  if (input.secret !== undefined && user.tenantId) {
    await recordCredentialChange({ actor: user, purpose: "webhook_subscription.secret", tenantId: user.tenantId, rowId: id, fields: ["secret"] });
  }
  return webhook;
}

export async function deleteWebhookForTenant(user: TenantUser, id: string) {
  await assertTenantModule(user, "DATA_PLATFORM");
  await execute(
    `delete from "WebhookSubscription"
     where id = $1 and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'}`,
    user.tenantId ? [id, user.tenantId] : [id],
  );
  await createAuditLog(user, "DELETE", "WEBHOOK", id, null, null, null);
}

export { getTelephonySettingsForTenant, saveTelephonySettingsForTenant, listTelephonyCallLogsForTenant, createTelephonyCallLogForTenant, getAgentPopupContextForTenant } from "@/lib/server/telephony-settings";
export { buildClickToCallPayloadForTenant } from "@/lib/server/telephony-click-to-call";

/** Every result is found by, and names, only leads whose name this person may have: an application's applicant too. */
export async function searchTenantData(user: TenantUser, term: string): Promise<GlobalSearchResults> {
  const normalized = term.trim();

  if (!normalized) {
    return { leads: [], opportunities: [], activities: [], tasks: [], partners: [], cases: [], applications: [] };
  }

  // Global search applies the same record access as each record's own list (step 0,
  // 2026-10-02). It used to search the whole tenant, so a user with "Own records" access could
  // read the name of any lead or opportunity by typing it. Merged-away leads/opportunities are
  // excluded like everywhere else; partner results link to an admin-only page, so only admins
  // get them.
  const pattern = `%${escapeLike(normalized)}%`;
  const openLead = (values: unknown[], tenantIdParam: number | null) => {
    if (!canUseModule(user as any, "leads", "read")) return ["false"];
    const clauses: string[] = [];
    applyRecordScopeClause(clauses, values, user, "LEAD", tenantIdParam, "l");
    return clauses;
  };
  const scoped = (table: "Lead" | "Opportunity" | "Activity" | "Task", match: string | ((values: unknown[], tenantIdParam: number | null) => string)) => {
    const values: unknown[] = [pattern];
    const clauses: string[] = [];
    let tenantIdParam: number | null = null;
    if (user.tenantId) {
      values.push(user.tenantId);
      tenantIdParam = values.length;
      clauses.push(`"tenantId" = $${tenantIdParam}`);
    } else {
      clauses.push('"tenantId" is null');
    }
    clauses.unshift(typeof match === "string" ? match : match(values, tenantIdParam));
    if (table === "Lead") { clauses.push('"mergedIntoId" is null'); applyRecordScopeClause(clauses, values, user, "LEAD", tenantIdParam); }
    if (table === "Opportunity") { clauses.push('"mergedIntoId" is null'); applyRecordScopeClause(clauses, values, user, "OPPORTUNITY", tenantIdParam); }
    if (table === "Activity") pgActivities.applyActivityScopeClause(clauses, values, user, tenantIdParam);
    if (table === "Task") applyTaskScopeClause(clauses, values, user, tenantIdParam);
    return { where: clauses.join(" and "), values };
  };
  // Phone too (UI/UX plan §11.6 M): reps search by the number on their screen. Digits-only
  // comparison, so "+91 90000 00601" finds "+919000000601".
  // The digits come from the bound search term ($1) inside SQL; only "has 4+ digits" is decided here.
  // Audit (16 Dec 2026): only fields the user may see are matched (a hidden phone or email can't be
  // probed by searching for it), and only modules the role and templates let them view are searched.
  const leadHidden = new Set(Object.entries(fieldPermissionMap(user, "leads", null)).filter(([, access]) => access === "hidden").map(([field]) => field));
  const matchPhone = !leadHidden.has("phone") && normalized.replace(/\D/g, "").length >= 4;
  const leadMatchOn = (row: "" | "l.", columns = ["name", "email", "company"]) => [
    ...columns.filter((column) => !leadHidden.has(column)).map((column) => `${column === "email" ? `${row}email` : searchableName(user as any, `${row}${column}`)} ilike $1`),
    ...(matchPhone && columns.includes("name") ? [`regexp_replace(coalesce(${row}phone, ''), '\\D', '', 'g') like '%' || regexp_replace($1, '\\D', '', 'g') || '%'`] : []),
  ];
  const leadMatch = leadMatchOn("");
  // "$1::text is null" is never true; it keeps the term's type known when a hidden field isn't searched.
  const only = (...conditions: Array<string | false>) => searchClause(["$1::text is null", ...conditions]);
  const digitsHidden = mayBeHiddenNumber(user as any, normalized);
  const leadQuery = scoped("Lead", only(...leadMatch));
  const canSearch = (module: string) => !!(user.isTenantAdmin || user.isPlatformAdmin) || canUseModule(user as any, module, "read");
  // By title or by its lead's name, email, company or phone, as in the opportunity list.
  // The name, email and phone are the opportunity's own; the company only of a lead this person can open.
  const opportunityQuery = scoped("Opportunity", (values, tenantIdParam) => only(
    !isFieldHidden(user as any, "opportunities", "title") && `${searchableName(user as any, "title")} ilike $1`,
    leadMatch.length > 0 && `exists (select 1 from "Lead" l where l.id = "Opportunity"."leadId" and ${only(...leadMatchOn("l.", ["name", "email"]), !leadHidden.has("company") && `(${[...leadMatchOn("l.", ["company"]), ...openLead(values, tenantIdParam)].join(" and ")})`)})`,
  ));
  const opportunityLead = '(select l.name from "Lead" l where l.id = "Opportunity"."leadId")';
  // A sent email's text that may show a hidden field can't be found by its words (merged-fields.ts).
  const heldNotes = heldNotesSql(user as any);
  const activityQuery = scoped("Activity", (values) => only(!isFieldHidden(user as any, "activities", "notes") && !digitsHidden && `(${searchableText(user as any, searchableNotesSql(user as any, values, "notes"))} ilike $1${heldNotes ? ` and not ${heldNotes}` : ""})`));
  const taskQuery = scoped("Task", only(!digitsHidden && `${searchableText(user as any, "title", '"Task"."leadId"')} ilike $1`));
  const canSearchPartners = !!(user.isTenantAdmin || user.isPlatformAdmin);
  const partnerTenantWhere = user.tenantId ? '"PartnerProfile"."tenantId" = $2' : '"PartnerProfile"."tenantId" is null';
  const partnerValues = user.tenantId ? [pattern, user.tenantId] : [pattern];
  const [leads, opportunities, activities, tasks, partners, cases, applications] = await Promise.all([
    canSearch("leads") ? query<any>(`select id, name, company, email, phone, "phoneReviewReason" from "Lead" where ${leadQuery.where} order by "updatedAt" desc limit 8`, leadQuery.values) : Promise.resolve([]),
    canSearch("opportunities") ? query<any>(`select id, title, amount, "opportunityTypeId", ${opportunityLead} as "leadName" from "Opportunity" where ${opportunityQuery.where} order by "updatedAt" desc limit 8`, opportunityQuery.values) : Promise.resolve([]),
    canSearch("activities") ? query<any>(`select id, notes, "leadId", "opportunityId", "typeId" from "Activity" where ${activityQuery.where} order by "updatedAt" desc limit 8`, activityQuery.values) : Promise.resolve([]),
    canSearch("tasks") ? query<any>(`select id, title, (select l.name from "Lead" l where l.id = "Task"."leadId") as "leadName" from "Task" where ${taskQuery.where} order by "updatedAt" desc limit 8`, taskQuery.values) : Promise.resolve([]),
    canSearchPartners
      ? query<any>(
          `select "PartnerProfile".id, "PartnerProfile"."legalBusinessName", "User".name, "User".email
           from "PartnerProfile"
           join "User" on "User".id = "PartnerProfile"."userId"
           where (
             "PartnerProfile"."legalBusinessName" ilike $1
             or "User".name ilike $1
             or "User".email ilike $1
           ) and ${partnerTenantWhere}
           order by "PartnerProfile"."updatedAt" desc
           limit 8`,
          partnerValues,
        )
      : Promise.resolve([]),
    searchCases(user, normalized),
    searchApplications(user, normalized),
  ]);

  // Results follow the field rules too: hidden lead fields, opportunity fields and activity notes are left out.
  const visibleLeads = leads.map((item: any) => maskFieldsForUser(user, "leads", item));
  const visibleOpportunities = opportunities.map((item: any) => maskFieldsForUser(user, "opportunities", item, item.opportunityTypeId));
  // Linked only to records this person can open. Closed last: which numbers the notes may show depends on the lead.
  const visibleActivities = (await closeLinkedColumns(user as any, await withReadableNotes(user as any, activities), { leadLink: ["leadId"], opportunity: ["opportunityId"] })).map((item: any) => pgActivities.maskActivityForUser(user as any, item));
  return {
    leads: visibleLeads.map((item: any) => ({
      id: item.id,
      type: "lead" as const,
      name: item.name,
      company: item.company ?? null,
      email: item.email ?? null,
      phone: item.phone ?? null,
      phoneReviewReason: item.phoneReviewReason ?? null,
    })),
    opportunities: visibleOpportunities.map((item: any) => ({
      id: item.id,
      type: "opportunity" as const,
      title: item.title,
      amount: item.amount == null ? null : Number(item.amount),
      leadName: leadHidden.has("name") ? null : hideContactsInText(user as any, item.leadName) ?? null,
    })),
    activities: visibleActivities.map((item: any) => ({
      id: item.id,
      type: "activity" as const,
      notes: item.notes ?? null,
      leadId: item.leadId ?? null,
      opportunityId: item.opportunityId ?? null,
    })),
    tasks: tasks.map((item: any) => ({
      id: item.id,
      type: "task" as const,
      title: hideLeadInText(user as any, item.title, item.leadName),
    })),
    partners: partners.map((item: any) => ({
      id: item.id,
      type: "partner" as const,
      name: item.name ?? item.legalBusinessName,
      company: item.legalBusinessName ?? null,
    })),
    cases,
    applications,
  };
}

export async function listAutomationsForTenant(user: TenantUser, options: { archived?: boolean } = {}) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgAutomations.listAutomationsForTenant(user, options);
}

export async function getAutomationForTenant(user: TenantUser, id: string) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgAutomations.getAutomationForTenant(user, id);
}

export async function createActivityTypeForTenant(user: TenantUser, payload: Record<string, unknown>) {
  const objectId = await getObjectId(user, "activity");
  const now = new Date().toISOString();
  const nextOrder = payload.order !== undefined
    ? Number(payload.order)
    : Number(
        (
          await queryOne<{ nextOrder: number }>(
            `select coalesce(max("order"), -1) + 1 as "nextOrder"
             from "ActivityType"
             where ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'}`,
            user.tenantId ? [user.tenantId] : [],
          )
        )?.nextOrder ?? 0,
      );

  const data = await queryOne<any>(
    `insert into "ActivityType" (
       id, "tenantId", "objectId", name, icon, color, "defaultOutcome", "defaultSLA", "order", "isActive", "createdAt", "updatedAt"
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     returning id, name, icon, color, "defaultOutcome", "defaultSLA", "order", "isActive", "createdAt", "updatedAt"`,
    [
      randomUUID(),
      user.tenantId,
      objectId,
      String(payload.name ?? "").trim(),
      payload.icon ? String(payload.icon) : null,
      payload.color ? String(payload.color) : null,
      payload.defaultOutcome ? String(payload.defaultOutcome) : null,
      payload.defaultSLA ? Number(payload.defaultSLA) : null,
      nextOrder,
      payload.isActive !== false,
      now,
    ],
  );
  if (!data) throw new Error("ACTIVITY_TYPE_CREATE_FAILED");
  return data;
}

async function isSystemActivityType(user: TenantUser, id: string) {
  const row = await queryOne<{ isSystem: boolean }>(
    `select "isSystem" from "ActivityType" where id = $1 and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'}`,
    user.tenantId ? [id, user.tenantId] : [id],
  );
  return !!row?.isSystem;
}

export async function updateActivityTypeForTenant(user: TenantUser, id: string, payload: Record<string, unknown>) {
  const updatePayload: Record<string, unknown> = {
    updatedAt: new Date().toISOString(),
  };
  // A system type's name and on/off state are the CRM's (it finds and uses it by key); its
  // icon, colour, default outcome, SLA and order can still be changed.
  const system = await isSystemActivityType(user, id);
  if (system && (("name" in payload) || payload.isActive === false)) {
    const current = await queryOne<{ name: string }>(`select name from "ActivityType" where id = $1`, [id]);
    if (payload.isActive === false || (("name" in payload) && String(payload.name ?? "").trim() !== current?.name)) throw new Error("ACTIVITY_TYPE_SYSTEM");
  }

  for (const key of ["name", "icon", "color", "defaultOutcome"]) {
    if (key in payload) {
      updatePayload[key] = payload[key] === "" ? null : payload[key];
    }
  }

  if ("defaultSLA" in payload) {
    updatePayload.defaultSLA = payload.defaultSLA ? Number(payload.defaultSLA) : null;
  }

  if ("order" in payload) {
    updatePayload.order = Number(payload.order ?? 0);
  }

  if ("isActive" in payload) {
    updatePayload.isActive = payload.isActive !== false;
  }

  const entries = Object.entries(updatePayload);
  const values = entries.map(([, value]) => value);
  const assignments = entries.map(([key], index) => `"${key}" = $${index + 1}`).join(", ");
  values.push(id);
  const idIndex = values.length;
  const tenantClause = user.tenantId ? (() => {
    values.push(user.tenantId);
    return `"tenantId" = $${values.length}`;
  })() : '"tenantId" is null';
  const data = await queryOne<any>(
    `update "ActivityType"
     set ${assignments}
     where id = $${idIndex} and ${tenantClause}
     returning id, name, icon, color, "defaultOutcome", "defaultSLA", "order", "isActive", "systemKey", "isSystem", "createdAt", "updatedAt"`,
    values,
  );
  if (!data) throw new Error("ACTIVITY_TYPE_NOT_FOUND");
  return data;
}

export async function deleteActivityTypeForTenant(user: TenantUser, id: string) {
  if (await isSystemActivityType(user, id)) throw new Error("ACTIVITY_TYPE_SYSTEM");
  await execute(
    `delete from "ActivityType" where id = $1 and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'}`,
    user.tenantId ? [id, user.tenantId] : [id],
  );
}

export async function createAutomationForTenant(user: TenantUser, payload: Record<string, unknown>) {
  return pgAutomations.createAutomationForTenant(user, payload);
}

export async function updateAutomationForTenant(user: TenantUser, id: string, payload: Record<string, unknown>) {
  return pgAutomations.updateAutomationForTenant(user, id, payload);
}

export async function deleteAutomationForTenant(user: TenantUser, id: string) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgAutomations.deleteAutomationForTenant(user, id);
}

export async function archiveAutomationForTenant(user: TenantUser, id: string) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgAutomations.archiveAutomationForTenant(user, id);
}

export async function restoreAutomationForTenant(user: TenantUser, id: string) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgAutomations.restoreAutomationForTenant(user, id);
}

export async function listAutomationExecutionsForTenant(user: TenantUser, automationId: string) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgAutomations.listAutomationExecutionsForTenant(user, automationId);
}

export async function testAutomationForTenant(
  user: TenantUser,
  automationId: string,
  input: { entityType: string; entityId: string }
) {
  return pgAutomations.testAutomationForTenant(user, automationId, input);
}

export async function runAutomationsForEvent(
  user: TenantUser,
  eventType: string,
  entityType: string,
  entityId: string,
  record: Record<string, unknown>
) {
  return pgAutomations.runAutomationsForEvent(user, eventType, entityType, entityId, record);
}

export async function processDueAutomationJobsForTenant(user: TenantUser, limit = 25) {
  return pgAutomations.processDueAutomationJobsForTenant(user, limit);
}

export async function enrollRecordsInAutomation(
  user: TenantUser,
  automationId: string,
  entityType: "LEAD" | "OPPORTUNITY",
  recordIds: string[]
) {
  return pgAutomations.enrollRecordsInAutomation(user, automationId, entityType, recordIds);
}

export async function listAutomationEnrollmentJobsForTenant(user: TenantUser, automationId: string) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return pgAutomations.listAutomationEnrollmentJobsForTenant(user, automationId);
}

export async function processDueAutomationJobs(limit = 50) {
  return pgAutomations.processDueAutomationJobs(limit);
}

export async function updateOpportunityForTenant(
  user: TenantUser,
  id: string,
  payload: Record<string, unknown>,
  options?: pgOpportunities.OpportunityWriteOptions
) {
  return options ? pgOpportunities.updateOpportunityForTenant(user, id, payload, options) : pgOpportunities.updateOpportunityForTenant(user, id, payload);
}

export async function deleteOpportunityForTenant(user: TenantUser, id: string) {
  return pgOpportunities.deleteOpportunityForTenant(user, id);
}

export async function deleteOpportunitiesForTenant(user: TenantUser, ids: string[]) {
  return pgOpportunities.deleteOpportunitiesForTenant(user, ids);
}
