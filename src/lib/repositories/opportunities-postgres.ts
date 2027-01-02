import { notFirstCaptureSql } from "@/lib/capture/rules";
import { noticeAdResult } from "@/lib/server/capture/results-notice";
import { createObjectDefinition } from "@/lib/repositories/object-definitions";
import type { CreateUnitOfWork } from "./create-unit-of-work";
import type { TransactionClient } from "@/lib/db/transaction";
import { randomUUID } from "crypto";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { FieldRuleError, type NewOptions } from "@/lib/field-rules";
import { appendWhere, buildLeadWhere } from "@/lib/repositories/leads-postgres";
import { runAutomationsForEvent } from "@/lib/repositories/automations-postgres";
import { distributeRecord } from "@/lib/server/distribution-engine";
import { refreshNextBestActionsForRecord } from "@/lib/server/next-best-action";
import { recordAttributionTouch } from "@/lib/server/marketing-journeys";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { enqueueWebhookEvent } from "@/lib/server/webhook-outbox";
import { enqueueAppEvent } from "@/lib/server/marketplace-events";
import { moveToRecycleBin } from "@/lib/server/recycle-bin";
import { invalidateReportRollupsForTenant } from "@/lib/server/report-rollups";
import { assertFilterGroupsSupported, buildGroupedFilterClause, escapeLike, normalizeFilterGroups, type FilterColumnEntry } from "@/lib/query-filters";
import { normalizePhoneFilterValues } from "@/lib/phone-filters";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { filterTimeZone, listFilterColumns, searchableName, searchClause } from "@/lib/server/list-filters";
import { hideContactsInText, isFieldHidden, restoreContactsInText } from "@/lib/server/record-privacy";
import { substituteUserTokens } from "@/lib/server/user-token-filters";
import { canUseModule } from "@/lib/module-access";
import { fieldPermissionMap, maskCustomFieldsForUser, maskFieldsForUser, sanitizeWritePayload } from "@/lib/server/field-permissions";
import { customFieldFilterColumns, customFieldInputOf, customFieldsByRecord, saveCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { fieldRuleModeFor } from "@/lib/server/field-rules";
import { canOpenLinked } from "@/lib/server/open-links";
import { withWorkspaceTimes } from "@/lib/server/date-format";
import { addOpenLeadClause, applyRecordScopeClause } from "@/lib/server/record-scope";
import { checkStageMove, stageWithRules } from "@/lib/server/stage-rules";
import { customKeyOf, readStageRules, type StageRules } from "@/lib/stage-rules";
import { isModelScoringEnabled } from "@/lib/server/platform-modules";
import type { ChangeSource } from "@/lib/change-source";
import { writeAuditRow, writeDeleteAuditRows } from "@/lib/server/audit-write";
import { personName } from "@/lib/person-name";
import { nextTaskStateSql } from "@/lib/next-task";
import { checkOpportunityValues } from "@/lib/record-input";
import { UserError } from "@/lib/user-error";

type TenantUser = {
  apiKeyId?: string;
  // Who really made a change done under this user (automation, form, import, voice bot...); see
  // change-source.ts.
  changeSource?: ChangeSource | null;
  // Only on the actor of an entrance from outside: see lib/server/new-options.ts.
  newOptions?: NewOptions;
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[] | null;
  teamId?: string | null;
  isPlatformAdmin?: boolean;
  // WP04 fix: see record-scope.ts's ScopedUser -- lets a marketplace-app actor's OWN/TEAM check
  // run against a designated internal user without changing what `id` itself means for audit
  // attribution.
  recordScopeActorId?: string | null;
};

type FilterCondition = {
  field?: string;
  operator?: string;
  value?: unknown;
};

type FilterInput =
  | FilterCondition
  | {
      logic?: "AND" | "OR";
      conditions?: FilterCondition[];
    };

export const OPPORTUNITY_COLUMNS =
  '"duplicateWarnings", id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "expectedCloseDate", priority, tags, "ownerId", "createdAt", "updatedAt"';

// WP09 (F12): predictive-score fields compile as an inline `id in (select ...)` subquery against
// "RecordScore" (see the `subquery` descriptor on FilterColumnEntry in query-filters.ts) -- same
// fix and same reasoning as leads-postgres.ts's identical change.
const OPPORTUNITY_RECORD_SCORE_SUBQUERY = { table: '"RecordScore"', matchColumn: '"recordId"', recordType: "OPPORTUNITY", enabled: isModelScoringEnabled };

const NEXT_TASK_STATE_SQL = nextTaskStateSql('"Opportunity"', "opportunityId");
/** When an opportunity came into the stage it is in (its latest move there, or its creation). */
export const STAGE_SINCE_SQL = `coalesce((select max(h."changedAt") from "OpportunityStageHistory" h where h."tenantId" = "Opportunity"."tenantId" and h."opportunityId" = "Opportunity".id and h."toStageId" = "Opportunity"."stageId"), "Opportunity"."createdAt")`;
/** YES once more full days than the stage allows have passed; twin of stageTime (lib/stage-rules.ts). */
export const STAGE_OVERDUE_SQL = `coalesce((select case when not s."isClosed" and jsonb_typeof(s.rules -> 'days') = 'number' and ${STAGE_SINCE_SQL} <= now() - ((s.rules ->> 'days')::int + 1) * interval '24 hours' then 'YES' else 'NO' end from "StageDefinition" s where s.id = "Opportunity"."stageId"), 'NO')`;

/** Open, won or lost, by the flags of its stage. */
const STAGE_CATEGORY_SQL = `coalesce((select case when s."isClosed" and s."isWon" then 'WON' when s."isClosed" then 'LOST' else 'OPEN' end from "StageDefinition" s where s.id = "Opportunity"."stageId"), 'OPEN')`;

const contactSql = (field: "name" | "phone" | "email") => `(select contact.${field} from "Lead" contact where contact.id = "Opportunity"."leadId" and contact."tenantId" = "Opportunity"."tenantId" and contact."deletedAt" is null)`;

const OPPORTUNITY_FILTER_COLUMNS = new Map<string, FilterColumnEntry>([
  ["id", { column: "id", kind: "text" }],
  ["leadId", { column: "leadId", kind: "text" }],
  ["opportunityTypeId", { column: "opportunityTypeId", kind: "select" }],
  ["stageId", { column: "stageId", kind: "select" }],
  // Open / Won / Lost from the stage's flags (UI/UX plan Phase 2 quick views).
  ["stageCategory", { column: "stageCategory", kind: "select", expression: STAGE_CATEGORY_SQL }],
  ["title", { column: "title", kind: "text" }],
  // Its own name, phone and email of the student, whoever may open the lead.
  ["leadName", { column: "leadName", kind: "text", expression: contactSql("name") }],
  ["phone", { column: "phone", kind: "text", expression: contactSql("phone") }],
  ["email", { column: "email", kind: "text", expression: contactSql("email") }],
  ["amount", { column: "amount", kind: "number" }],
  ["expectedCloseDate", { column: "expectedCloseDate", kind: "date" }],
  ["closedAt", { column: "closedAt", kind: "date" }],
  ["priority", { column: "priority", kind: "select" }],
  ["ownerId", { column: "ownerId", kind: "user" }],
  ["createdAt", { column: "createdAt", kind: "date" }],
  ["updatedAt", { column: "updatedAt", kind: "date" }],
  // Since when it has been in its stage, and whether that is longer than the stage's rules allow.
  ["stageSince", { column: "stageSince", kind: "date", expression: STAGE_SINCE_SQL }],
  ["stageOverdue", { column: "stageOverdue", kind: "select", expression: STAGE_OVERDUE_SQL }],
  ["nextTaskState", { column: "nextTaskState", kind: "select", expression: NEXT_TASK_STATE_SQL }],
  ["lastActivityAt", { column: "lastActivityAt", kind: "date", expression: `(select max(a."createdAt") from "Activity" a where a."tenantId" = "Opportunity"."tenantId" and a."opportunityId" = "Opportunity".id and ${notFirstCaptureSql("a.outcome")})` }],
  ["tags", { column: "tags", kind: "tags" }],
  ["predictiveScoreBand", { column: "scoreBand", kind: "select", subquery: OPPORTUNITY_RECORD_SCORE_SUBQUERY }],
  ["predictiveConfidence", { column: "confidence", kind: "number", subquery: OPPORTUNITY_RECORD_SCORE_SUBQUERY }],
  ["predictiveConversionProbability", { column: "conversionProbability", kind: "number", subquery: OPPORTUNITY_RECORD_SCORE_SUBQUERY }],
  ["predictiveWinProbability", { column: "winProbability", kind: "number", subquery: OPPORTUNITY_RECORD_SCORE_SUBQUERY }],
  ["predictiveStallRisk", { column: "stallRisk", kind: "number", subquery: OPPORTUNITY_RECORD_SCORE_SUBQUERY }],
  ["predictiveExpectedCloseRisk", { column: "expectedCloseRisk", kind: "number", subquery: OPPORTUNITY_RECORD_SCORE_SUBQUERY }],
]);

function transactionContext(user: TenantUser) {
  return { id: user.id, tenantId: user.tenantId };
}

export function buildWhere(user: TenantUser, filters: FilterInput[] | null, opportunityTypeId?: string | null, customColumns?: Map<string, FilterColumnEntry>, timeZone?: string) {
  const clauses: string[] = [];
  const values: unknown[] = [];

  let tenantIdParam: number | null = null;
  if (user.tenantId) {
    values.push(user.tenantId);
    tenantIdParam = values.length;
    clauses.push(`"tenantId" = $${tenantIdParam}`);
  } else {
    clauses.push('"tenantId" is null');
  }
  // Same soft-merge exclusion as buildLeadWhere in leads-postgres.ts -- a merged-away
  // Opportunity row survives (mergeLeadsForTenant/dedupe-postgres.ts) rather than being
  // deleted, so it must be filtered out of every normal read path explicitly.
  clauses.push('"mergedIntoId" is null');
  // F03 fix (WP04): OWN/TEAM/ALL, not a binary OWN-vs-everything-else check -- see
  // record-scope.ts (shared with leads-postgres.ts's identical fix) for why "TEAM Records"
  // previously fell through to unrestricted tenant-wide visibility.
  applyRecordScopeClause(clauses, values, user, "OPPORTUNITY", tenantIdParam);
  if (opportunityTypeId) {
    values.push(opportunityTypeId);
    clauses.push(`"opportunityTypeId" = $${values.length}`);
  }

  buildGroupedFilterClause(clauses, values, filters, opportunityFilterColumns(user, customColumns), timeZone, user.tenantId);

  return { sql: clauses.length ? `where ${clauses.join(" and ")}` : "", values };
}

const opportunityFilterColumns = (user: TenantUser, customColumns?: Map<string, FilterColumnEntry>) => {
  // The Leads settings of the permission template hide the name, phone and email here too, so also from a filter.
  const hidden = ([["leadName", "name"], ["phone", "phone"], ["email", "email"]] as const).filter(([, field]) => isFieldHidden(user, "leads", field));
  const columns = hidden.length ? new Map([...OPPORTUNITY_FILTER_COLUMNS, ...hidden.map(([column]) => [column, { ...OPPORTUNITY_FILTER_COLUMNS.get(column)!, hidden: true }] as const)]) : OPPORTUNITY_FILTER_COLUMNS;
  return listFilterColumns(user, '"Opportunity"', columns, customColumns);
};

/**
 * `where …` (unqualified "Opportunity" columns) for the opportunities this person's list shows with
 * these filters. A filter that can't be applied is refused, never skipped. strictFilters: one without a value too.
 */
export async function opportunityListWhere(user: TenantUser, filters: FilterInput[] | FilterInput | null, opportunityTypeId: string | null = null, strictFilters = false) {
  const substituted = await substituteUserTokens(normalizeFilterGroups(filters) as FilterInput[], user);
  const resolvedFilters = JSON.stringify(substituted).includes('"phone"') ? normalizePhoneFilterValues(substituted, await getTenantPhoneCountry(user.tenantId), ["phone"]) : substituted;
  const customColumns = await customFieldFilterColumns(user.tenantId, "OPPORTUNITY", '"Opportunity"', resolvedFilters);
  const columns = opportunityFilterColumns(user, customColumns);
  assertFilterGroupsSupported(resolvedFilters, columns, strictFilters);
  return buildWhere(user, resolvedFilters, opportunityTypeId, customColumns, await filterTimeZone(user.tenantId, resolvedFilters, columns));
}

async function getPredictiveScoreMap(tenantId: string | null, recordIds: string[]) {
  // Stored model scores are kept but not shown while model scoring is off.
  if (!recordIds.length || !isModelScoringEnabled()) return new Map<string, any>();
  const rows = await query<any>(
    `select id, "recordType", "recordId", "fitScore", "engagementScore", "conversionProbability",
            "winProbability", "stallRisk", "scoreBand", confidence, reasons, source,
            "expectedResponseLikelihood", "duplicateRisk", "staleRisk", "expectedCloseRisk",
            "suggestedCloseDate", "suggestedCloseDateDeltaDays", "nextBestAction", "nextBestActivityType",
            "topDrivers", "missingDataWarnings", "similarRecordIds", "suggestedDataImprovements",
            "overrideReason", "overrideUntil", "overrideOwnerId", "overriddenAt", "callEngagementScore",
            "calculatedAt", "updatedAt"
     from "RecordScore"
     where "recordType" = 'OPPORTUNITY'
       and "recordId" = any($1::text[])
       and ${tenantId ? '"tenantId" = $2' : '"tenantId" is null'}`,
    tenantId ? [recordIds, tenantId] : [recordIds],
  );
  return new Map(rows.map((score) => [score.recordId, score]));
}

async function getPendingNbaCountMap(tenantId: string | null, recordIds: string[]) {
  if (!recordIds.length) return new Map<string, number>();
  const rows = await query<{ recordId: string; count: number }>(
    `select "recordId", count(*)::int as count
     from "NextBestActionRecommendation"
     where "recordType" = 'OPPORTUNITY'
       and "recordId" = any($1::text[])
       and (status = 'PENDING' or (status = 'SNOOZED' and ("snoozedUntil" is null or "snoozedUntil" <= now())))
       and ${tenantId ? '"tenantId" = $2' : '"tenantId" is null'}
     group by "recordId"`,
    tenantId ? [recordIds, tenantId] : [recordIds],
  );
  return new Map(rows.map((row) => [row.recordId, row.count]));
}

async function getObjectId(user: TenantUser, client?: Queryable) {
  const existing = await queryOne<{ id: string }>(
    `select id from "ObjectDefinition" where name = 'opportunity' and ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'} limit 1`,
    user.tenantId ? [user.tenantId] : [],
    client,
  );
  if (existing?.id) return existing.id;
  return createObjectDefinition(user.tenantId, "opportunity", "Opportunity", client);
}

export async function listOpportunityTypesForTenant(user: TenantUser, client?: Queryable) {
  const types = await query<any>(
    `select id, "tenantId", name, description, icon, color, "order", "isActive", "programId"
     from "OpportunityType"
     where ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'}
     order by "order" asc`,
    user.tenantId ? [user.tenantId] : [],
    client,
  );
  const stages = await query<any>(
    `select id, "tenantId", "opportunityTypeId", name, "order", probability, color, "isClosed", "isWon", "archivedAt", rules
     from "StageDefinition"
     where ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'}
     order by "order" asc`,
    user.tenantId ? [user.tenantId] : [],
    client,
  );
  // A stage's rules, less the names of fields hidden from this person.
  const rulesOf = (stage: any): StageRules => {
    const rules = readStageRules(stage.rules);
    return rules.required.length ? { ...rules, required: rules.required.filter((field) => !isFieldHidden(user, "opportunities", customKeyOf(field) ?? field, stage.opportunityTypeId)) } : rules;
  };
  // `stages` are the ones you can choose; removed stages (decision 34) are kept apart so old
  // history and audit entries still show their names.
  return types.map((type) => ({
    ...type,
    stages: stages.filter((stage) => stage.opportunityTypeId === type.id && !stage.archivedAt).map((stage) => ({ ...stage, label: stage.name, rules: rulesOf(stage) })),
    archivedStages: stages.filter((stage) => stage.opportunityTypeId === type.id && stage.archivedAt).map((stage) => ({ ...stage, label: stage.name })),
  }));
}

// Only the leads these opportunities point to, under the same lead access rules (it used to load
// the tenant's first 500 leads, so an opportunity whose lead wasn't among them showed no lead).
async function getLinkedLeads(user: TenantUser, leadIds: string[]) {
  if (!leadIds.length || !canUseModule(user as any, "leads", "read")) return [];
  const where = buildLeadWhere(user, null);
  const values = where.values.concat([leadIds]);
  const rows = await query<any>(`select id, name, email, phone, "phoneReviewReason", company, status, "ownerId" from "Lead" ${where.sql} and id = any($${values.length}::text[])`, values);
  // The linked lead's fields follow the Leads field permissions (a hidden phone or email stays
  // hidden on the opportunity too; found 16 Dec 2026 while adding hidden-number calling).
  return (rows ?? []).map((lead: any) => maskFieldsForUser(user, "leads", lead));
}

type OpportunityContact = { leadName: string | null; leadNameHidden?: boolean; phone: string | null; phoneReviewReason: string | null; email: string | null; phoneHidden?: boolean; emailHidden?: boolean };
const NO_CONTACT: OpportunityContact = { leadName: null, phone: null, phoneReviewReason: null, email: null };

/**
 * An opportunity's own phone and email (owner decision, 27 Dec 2026): the student's, read from the lead as they
 * are now. Whoever can open the opportunity sees and uses them, also without access to that lead. The permission
 * template's setting for a lead's phone and email hides them here too.
 */
export async function getContacts(user: TenantUser, leadIds: string[]) {
  if (!leadIds.length || !user.tenantId) return new Map<string, OpportunityContact>();
  const rows = await query<{ id: string; name: string | null; phone: string | null; phoneReviewReason: string | null; email: string | null }>(`select id, name, phone, "phoneReviewReason", email from "Lead" where "tenantId" = $1 and id = any($2::text[]) and "deletedAt" is null`, [user.tenantId, leadIds]);
  return new Map((rows ?? []).map(({ id, ...contact }): [string, OpportunityContact] => {
    const { name, nameHidden, ...rest } = maskFieldsForUser(user, "leads", contact as typeof contact & { nameHidden?: boolean });
    return [id, { leadName: name ?? null, ...(nameHidden ? { leadNameHidden: true } : {}), ...rest }];
  }));
}

// Of this workspace only: an owner id that isn't this workspace's never brings a name with it (audit Jan 2027, AUTHZ-04).
export async function getOwnerNames(tenantId: string | null | undefined, ownerIds: string[]) {
  if (!ownerIds.length) return new Map<string, string>();
  const rows = await query<{ id: string; name: string | null; email: string }>('select id, name, email from "User" where id = any($1::text[]) and "tenantId" is not distinct from $2', [ownerIds, tenantId ?? null]);
  return new Map((rows ?? []).map((row) => [row.id, personName(row, "")]));
}

// Masks fields the user may not see, custom fields included (per opportunity type).
export function maskOpportunity<T extends Record<string, any>>(user: TenantUser, opportunity: T): T {
  return maskCustomFieldsForUser(user, "opportunities", maskFieldsForUser(user, "opportunities", opportunity, opportunity.opportunityTypeId), opportunity.opportunityTypeId);
}

// Custom field values given with an opportunity, less any the user's permission template makes
// hidden or read-only for that opportunity type.
function opportunityCustomFieldInput(user: TenantUser, payload: Record<string, unknown>, typeId: string | null) {
  const input = customFieldInputOf(payload);
  return input ? sanitizeWritePayload(user, "opportunities", input, typeId).sanitized : null;
}

async function withOpportunityCustomFields<T extends { id: string }>(tenantId: string | null | undefined, opportunity: T, client?: Queryable) {
  const values = (await customFieldsByRecord(tenantId, "OPPORTUNITY", [opportunity.id], client)).get(opportunity.id);
  return { ...opportunity, customFields: values?.customFields ?? {}, customFieldLabels: values?.customFieldLabels ?? {} };
}

/** Since when each is in its stage, and whether a follow-up is planned (for people whose role has Tasks). */
async function getTimings(user: TenantUser, ids: string[]) {
  if (!ids.length || !user.tenantId) return new Map<string, { since: string; task: string | null }>();
  const rows = await query<{ id: string; since: string; task: string | null }>(`select id, ${STAGE_SINCE_SQL} as since, ${canUseModule(user as any, "tasks", "read") ? NEXT_TASK_STATE_SQL : "null"} as task from "Opportunity" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, ids]);
  return new Map((rows ?? []).map((row) => [row.id, row]));
}

async function decorateOpportunities(user: TenantUser, opportunities: any[]) {
  const leadIds = [...new Set(opportunities.map((opportunity) => opportunity.leadId).filter(Boolean))] as string[];
  const ownerIds = [...new Set(opportunities.map((opportunity) => opportunity.ownerId).filter(Boolean))] as string[];
  const [types, leads, contacts, scoreMap, nbaCountMap, owners, customFields, timings] = await Promise.all([
    listOpportunityTypesForTenant(user),
    getLinkedLeads(user, leadIds),
    getContacts(user, leadIds),
    getPredictiveScoreMap(user.tenantId, opportunities.map((opportunity) => opportunity.id)),
    getPendingNbaCountMap(user.tenantId, opportunities.map((opportunity) => opportunity.id)),
    getOwnerNames(user.tenantId, ownerIds),
    customFieldsByRecord(user.tenantId, "OPPORTUNITY", opportunities.map((opportunity) => opportunity.id)),
    getTimings(user, opportunities.map((opportunity) => opportunity.id)),
  ]);
  const stageMap = new Map(types.flatMap((type: any) => [...(type.stages ?? []), ...(type.archivedStages ?? [])].map((stage: any) => [stage.id, stage])));
  const typeMap = new Map(types.map((type: any) => [type.id, type]));
  const leadMap = new Map((leads ?? []).map((lead: any) => [lead.id, lead]));
  return opportunities.map((opportunity) => ({
    ...opportunity,
    tags: opportunity.tags ?? [],
    lead: leadMap.get(opportunity.leadId) ?? null,
    ...(contacts.get(opportunity.leadId) ?? NO_CONTACT),
    ownerName: opportunity.ownerId ? owners.get(opportunity.ownerId) ?? null : null,
    opportunityType: typeMap.get(opportunity.opportunityTypeId),
    stage: stageMap.get(opportunity.stageId),
    stageSince: timings.get(opportunity.id)?.since ?? null,
    nextTaskState: timings.get(opportunity.id)?.task ?? null,
    predictiveScore: scoreMap.get(opportunity.id) ?? null,
    pendingNbaCount: nbaCountMap.get(opportunity.id) ?? 0,
    customFields: customFields.get(opportunity.id)?.customFields ?? {},
    customFieldLabels: customFields.get(opportunity.id)?.customFieldLabels ?? {},
  }));
}

// "Select all N matching" (UI/UX plan B8): the ids of every record the list would show for these
// filters, under the same record access, so a bulk action changes exactly what the count said.
// At most `cap` ids; `truncated` says more match, and callers refuse rather than act on part.
export async function listOpportunityIdsForTenant(user: TenantUser, filters: FilterInput[] | FilterInput | null, opportunityTypeId: string | null, cap = 5000, search?: string | null) {
  const where = applyOpportunitySearch(await opportunityListWhere(user, filters, opportunityTypeId), search, user);
  const rows = await query<{ id: string }>(
    `select id from "Opportunity" ${where.sql} order by "createdAt" desc, id desc limit $${where.values.length + 1}`,
    where.values.concat([cap + 1]),
  );
  return { ids: rows.slice(0, cap).map((row) => row.id), truncated: rows.length > cap, cap };
}

// strictFilters: refuse a filter without a value too, instead of leaving it out (Smart Views).
export type OpportunityListOptions = { search?: string | null; sort?: { id: string; desc: boolean } | null; strictFilters?: boolean; extraWhere?: { sql: string; values: unknown[] } | null };

// Title or the lead's name, email, phone digits or company.
export function applyOpportunitySearch(where: { sql: string; values: unknown[] }, search: string | null | undefined, user: TenantUser) {
  const term = typeof search === "string" ? search.trim() : "";
  if (!term) return where;
  const values = [...where.values, `%${escapeLike(term)}%`];
  const n = values.length;
  // The company only of a lead this person can open, so a search can't confirm one. The name, phone and email
  // are the opportunity's own.
  const openLead: string[] = [];
  addOpenLeadClause(openLead, values, user, "l");
  // Fields hidden from this person aren't searched, so a search can't confirm one.
  const byField = (field: "name" | "company") => !isFieldHidden(user, "leads", field) && `${searchableName(user, `l.${field}`)} ilike $${n}`;
  const onLead = searchClause([
    `(${[searchClause([byField("company")]), ...openLead].join(" and ")})`,
    byField("name"),
    !isFieldHidden(user, "leads", "email") && `l.email ilike $${n}`,
    term.replace(/\D/g, "").length >= 4 && !isFieldHidden(user, "leads", "phone") && `regexp_replace(coalesce(l.phone, ''), '\\D', '', 'g') like '%' || regexp_replace($${n}, '\\D', '', 'g') || '%'`,
  ]);
  const clause = searchClause([
    `$${n}::text is null`, // never true: keeps the term's type known when every searched field is hidden
    !isFieldHidden(user, "opportunities", "title") && `${searchableName(user, "title")} ilike $${n}`,
    `exists (select 1 from "Lead" l where l.id = "Opportunity"."leadId" and l."deletedAt" is null and ${onLead})`,
  ]);
  return { sql: where.sql ? `${where.sql} and ${clause}` : `where ${clause}`, values };
}

const OPPORTUNITY_SORTS: Record<string, string> = {
  title: "lower(title)",
  amount: "amount",
  stage: '(select s."order" from "StageDefinition" s where s.id = "Opportunity"."stageId")',
  priority: "case upper(priority) when 'HIGH' then 3 when 'MEDIUM' then 2 when 'LOW' then 1 else 0 end",
  expectedCloseDate: '"expectedCloseDate"',
  owner: '(select lower(coalesce(u.name, u.email)) from "User" u where u.id = "Opportunity"."ownerId")',
  createdAt: '"createdAt"',
  updatedAt: '"updatedAt"',
};
/** What the list is sorted by; null for the usual order, also where that field is hidden from this person. */
export function opportunitySort(user: TenantUser, sort?: OpportunityListOptions["sort"]): { id: string; expression: string; desc: boolean } | null {
  const field = sort?.id === "owner" ? "ownerId" : sort?.id === "stage" ? "stageId" : sort?.id;
  const expression = sort?.id && field && !isFieldHidden(user, "opportunities", field) ? (sort.id === "title" ? `lower(${searchableName(user, "title")})` : OPPORTUNITY_SORTS[sort.id]) : undefined;
  return expression ? { id: sort!.id, expression, desc: sort!.desc } : null;
}
function opportunityOrderBy(user: TenantUser, sort?: OpportunityListOptions["sort"]) {
  const by = opportunitySort(user, sort);
  // The id last: records with the same value and time keep one order, so no page repeats or skips one.
  if (!by) return '"createdAt" desc, id desc';
  return `${by.expression} ${by.desc ? "desc" : "asc"} nulls last, "createdAt" desc, id desc`;
}

/** The opportunities this person's list shows for these filters and this search: for the list, its counts and the board. */
export async function opportunityRecordsWhere(user: TenantUser, filters: FilterInput[] | null, opportunityTypeId: string | null, options: OpportunityListOptions = {}) {
  return appendWhere(applyOpportunitySearch(await opportunityListWhere(user, filters, opportunityTypeId ?? null, options.strictFilters), options.search, user), options.extraWhere);
}

/**
 * The numbers on the Opportunities page's tabs (FE-09): for All, Open, Won and Lost the total the list gives with the same
 * type, filters and search, in one question to the database; and the open ones of each type.
 */
export async function countOpportunitiesForTenant(user: TenantUser, opportunityTypeId: string | null, filters: FilterInput[] | null = null, options: OpportunityListOptions = {}) {
  const where = await opportunityRecordsWhere(user, filters, opportunityTypeId, options);
  // Counted by stage first, so that open, won or lost is looked up once per stage and not for every opportunity.
  const rows = await query<{ typeId: string; outcome: "OPEN" | "WON" | "LOST"; count: number }>(
    `select "opportunityTypeId" as "typeId", ${STAGE_CATEGORY_SQL} as outcome, sum(number)::int as count
     from (select "opportunityTypeId", "stageId", count(*) as number from "Opportunity" ${where.sql} group by 1, 2) "Opportunity"
     group by 1, 2`,
    where.values,
  );
  const counts = { all: 0, OPEN: 0, WON: 0, LOST: 0, openByType: {} as Record<string, number> };
  for (const row of rows) {
    counts.all += row.count;
    counts[row.outcome] += row.count;
    if (row.outcome === "OPEN") counts.openByType[row.typeId] = row.count;
  }
  return counts;
}

export async function listOpportunitiesForTenantByType(
  user: TenantUser,
  limit: number,
  opportunityTypeId: string | null,
  filters: FilterInput[] | null = null,
  page = 1,
  options: OpportunityListOptions = {},
) {
  // WP09 (F11): raised from 500 to 1000 -- inbuilt-reports.ts calls listOpportunitiesForTenant
  // with limit=1000 in several reports, expecting up to that many rows for in-memory aggregation;
  // the old 500 cap silently truncated those reports to half of what they asked for. 1000 is not
  // a durable fix at real scale either (see 25_AUDIT_REMEDIATION_PLAN.md WP09 for why this is
  // documented as a follow-up, not closed), but it does fix the specific request/response
  // mismatch this cap previously created.
  const currentLimit = Math.min(1000, Math.max(1, Number.isFinite(limit) ? limit : 100));
  const currentPage = Math.max(1, Number.isFinite(page) ? page : 1);
  const offset = (currentPage - 1) * currentLimit;

  // "Current user/team tokens" -- see the matching comment in leads-postgres.ts's own
  // listLeadsForTenant for why this resolves "@myteam" here rather than making buildWhere async.
  const where = await opportunityRecordsWhere(user, filters, opportunityTypeId, options);
  const [countRow, opportunities] = await Promise.all([
    queryOne<{ count: number }>(`select count(*)::int as count from "Opportunity" ${where.sql}`, where.values),
    query<any>(
      `select ${OPPORTUNITY_COLUMNS} from "Opportunity" ${where.sql} order by ${opportunityOrderBy(user, options.sort)} limit $${where.values.length + 1} offset $${where.values.length + 2}`,
      where.values.concat([currentLimit, offset]),
    ),
  ]);
  const total = countRow?.count ?? 0;
  // F03 fix (WP04): mask fields this user's role/permission-template marks "hidden" for the
  // opportunity's own type -- see the equivalent Lead fix in leads-postgres.ts for the full
  // rationale (same field-permissions.ts shared module).
  const decorated = await decorateOpportunities(user, opportunities);
  return {
    data: decorated.map((opportunity) => maskOpportunity(user, opportunity)),
    meta: {
      total,
      page: currentPage,
      last_page: Math.max(1, Math.ceil(total / currentLimit)),
      limit: currentLimit,
      // WP09 (F11): see the identical field on listLeadsForTenant's meta in leads-postgres.ts.
      isComplete: currentPage === 1 && total <= currentLimit,
    },
  };
}

export async function listOpportunitiesForTenant(user: TenantUser, limit: number) {
  return listOpportunitiesForTenantByType(user, limit, null);
}

// Gap checklist Module 17, item 25 (embedded analytics surfaces: "view-level count chips"),
// mirroring `getLeadStatusCountsForTenant` in leads-postgres.ts. Deliberately NOT
// `getOpportunityStatsForTenant` (which pulls up to 500 full Opportunity rows just to count
// them) -- a cheap `group by "stageId"` count query plus a small, separate stage-name lookup,
// same tenant/ownership scoping (`buildWhere`) every other Opportunity read path uses.
// Bug fix: this (and marketing-cost.ts/marketing-journeys.ts's identical joins) previously
// queried a table named "OpportunityStage", which has never existed in this schema (confirmed
// via `\d` against real Postgres) -- the real table is "StageDefinition". Every one of these
// three call sites would 500 in production the moment it actually ran; masked in tests only
// because the DB layer is fully mocked there. Found incidentally while working on a nearby
// aggregation fix (F11), fixed here since it's a trivial, safe rename with matching columns.
export async function getOpportunityStageCountsForTenant(user: TenantUser) {
  const where = buildWhere(user, null, null);
  const counts = await query<{ stageId: string | null; count: number }>(
    `select "stageId", count(*)::int as count from "Opportunity" ${where.sql} group by "stageId"`,
    where.values,
  );
  const stageIds = counts.map((row) => row.stageId).filter((id): id is string => !!id);
  const stages = stageIds.length
    ? await query<{ id: string; name: string; order: number }>(`select id, name, "order" from "StageDefinition" where id = any($1::text[])`, [
        stageIds,
      ])
    : [];
  const stageById = new Map(stages.map((stage) => [stage.id, stage]));

  return counts
    .map((row) => {
      const stage = row.stageId ? stageById.get(row.stageId) : undefined;
      return {
        stageId: row.stageId,
        stageName: stage?.name ?? (row.stageId ? "Unknown" : "Unassigned"),
        order: stage?.order ?? Number.MAX_SAFE_INTEGER,
        count: row.count,
      };
    })
    .sort((a, b) => a.order - b.order)
    .map(({ order, ...rest }) => rest);
}

// WP09 (F11): real SQL aggregation for `getFunnelByStageReportForTenant` in inbuilt-reports.ts.
// The report previously fetched up to 1000 opportunities tenant-wide (most-recent-first) and
// grouped/summed them in JS -- silently wrong for any tenant with more than 1000 matching
// opportunities (the funnel's per-stage counts/values would only reflect the newest 1000, not the
// true full pipeline). This aggregates in Postgres with a genuine `group by "stageId"` over the
// FULL matching set (same `buildWhere` tenant/scope/soft-merge filtering every other Opportunity
// read path uses), so there is no row cap on the underlying counts/sums at all. The CTE selects
// only the columns needed (id/amount/stageId) before joining "StageDefinition" for stage
// metadata -- joining the raw, still-`buildWhere`-filtered "Opportunity" rows to "StageDefinition"
// directly would make every unqualified column both tables share (tenantId, id, createdAt, ...)
// ambiguous, since `buildWhere`'s own SQL text references those columns unqualified.
// `extraWhere`: the report filter bar's conditions (report-scope.ts), placeholders from $1.
export async function getFunnelByStageAggregateForTenant(user: TenantUser, extraWhere: { sql: string; values: unknown[] } | null = null) {
  const where = appendWhere(buildWhere(user, null, null), extraWhere);
  return query<{ stageId: string | null; stage: string; count: number; value: number; isWon: boolean; isClosed: boolean; order: number }>(
    `with scoped_opportunities as (
       select id, amount, "stageId" from "Opportunity" ${where.sql}
     )
     select o."stageId" as "stageId",
            coalesce(sd.name, 'Unassigned') as stage,
            count(*)::int as count,
            coalesce(sum(o.amount), 0)::float8 as value,
            coalesce(sd."isWon", false) as "isWon",
            coalesce(sd."isClosed", false) as "isClosed",
            coalesce(sd."order", 2147483647) as "order"
     from scoped_opportunities o
     left join "StageDefinition" sd on sd.id = o."stageId"
     group by o."stageId", sd.name, sd."isWon", sd."isClosed", sd."order"`,
    where.values,
  );
}

// Raw (unmasked) single-row fetch, shared by getOpportunityForTenant (masks before returning to
// the caller) and updateOpportunityForTenant (needs the TRUE current values as its merge/diff
// baseline -- see leads-postgres.ts's fetchRawLead for why using an already-masked read there
// would silently overwrite a hidden field's real value with null on every unrelated update).
async function fetchRawOpportunity(user: TenantUser, id: string, client?: Queryable) {
  const where = buildWhere(user, null);
  const values = where.values.concat([id]);
  const opportunity = await queryOne<any>(`select ${OPPORTUNITY_COLUMNS} from "Opportunity" ${where.sql} and id = $${values.length} limit 1`, values, client);
  return opportunity ? withOpportunityCustomFields(user.tenantId, opportunity, client) : null;
}

/** The opportunity as this caller may see it, inside a transaction that may have just changed it (lib/server/capture). */
export async function getOpportunityForCapture(user: TenantUser, id: string, client: Queryable) {
  const opportunity = await fetchRawOpportunity(user, id, client);
  return opportunity ? maskOpportunity(user, opportunity) : null;
}

export async function getOpportunityForTenant(user: TenantUser, id: string) {
  const opportunity = await fetchRawOpportunity(user, id);
  if (!opportunity) return null;
  const decorated = (await decorateOpportunities(user, [opportunity]))[0] ?? null;
  if (!decorated) return null;
  const closed = decorated.lead ? null : await closedLeadOf(user, opportunity.leadId);
  return { ...maskOpportunity(user, decorated), ...(closed ? { closedLead: { canBeCalled: !!closed.number } } : {}) };
}

// The lead of an opportunity, for someone who can open the opportunity but not the lead. They learn only that
// there is one, and whether it has a number the server can dial.
async function closedLeadOf(user: TenantUser, leadId: string | null): Promise<{ id: string; number: string | null } | null> {
  if (!leadId || !user.tenantId) return null;
  return queryOne<{ id: string; number: string | null }>(
    `select id, case when "phoneReviewReason" is null then nullif(btrim(phone), '') end as number from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`,
    [user.tenantId, leadId],
  );
}

/**
 * The lead that click-to-call dials from an opportunity whose lead this person can't open (a role without Leads,
 * or a colleague's lead). Asks first whether they can open the opportunity.
 */
export async function getOpportunityDialLeadForTenant(user: TenantUser, opportunityId: string): Promise<{ id: string; number: string | null } | null> {
  if (!(await canOpenLinked(user, "OPPORTUNITY", opportunityId))) return null;
  const opportunity = await fetchRawOpportunity(user, opportunityId);
  return opportunity ? closedLeadOf(user, opportunity.leadId) : null;
}

async function createAuditLog(user: TenantUser, action: string, entityId: string, before: unknown, after: unknown, diff: unknown, tx?: TransactionClient) {
  await writeAuditRow(user, { action, entityType: "OPPORTUNITY", entityId, before, after, diff }, tx);
}

function fieldDiff(before: Record<string, any>, after: Record<string, any>) {
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  for (const key of ["stageId", "title", "amount", "expectedCloseDate", "priority", "opportunityTypeId"]) {
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) {
      diff[key] = { before: before[key] ?? null, after: after[key] ?? null };
    }
  }
  // Custom fields appear in the history by their key.
  const customKeys = new Set([...Object.keys(before.customFields ?? {}), ...Object.keys(after.customFields ?? {})]);
  for (const key of customKeys) {
    const was = before.customFields?.[key] ?? null;
    const now = after.customFields?.[key] ?? null;
    if (JSON.stringify(was) !== JSON.stringify(now)) diff[`customFields.${key}`] = { before: was, after: now };
  }
  return diff;
}

// `options.creatorOwns` (owner decision, 16 Dec 2026): created by a signed-in user in the CRM, so that
// user owns it and assignment rules don't run. Without it (API keys) the rules assign as before.
// `options.ownerId`: the owner the caller decided on, as for a lead (LeadWriteOptions).
// `options.childAlone`: a dependent dropdown without the one it depends on is saved (forms and portals).
export async function createOpportunityForTenant(user: TenantUser, payload: Record<string, unknown>, unit?: CreateUnitOfWork, options: { creatorOwns?: boolean; ownerId?: string | null; childAlone?: boolean } = {}) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin }, ...(unit ? [unit.tx] as const : []));
  const givenOwner = options.creatorOwns ? user.id : options.ownerId ?? null;
  const objectId = await getObjectId(user, unit?.tx);
  const types = await listOpportunityTypesForTenant(user, unit?.tx);
  const selectedType = types.find((type) => type.id === payload.opportunityTypeId);
  const stageId = (payload.stageId as string | undefined) ?? selectedType?.stages?.[0]?.id;
  if (!selectedType || selectedType.isActive === false || !stageId || !selectedType.stages?.some((stage: {id:string}) => stage.id === stageId)) throw new Error("INVALID_OPPORTUNITY_REFERENCE");
  const id = randomUUID();
  const now = new Date().toISOString();
  // A close date typed as the CRM shows it (05/01/2027) is read by the reader of typed dates; the database read it as 1 May.
  const { expectedCloseDate } = await withWorkspaceTimes(user.tenantId, { expectedCloseDate: payload.expectedCloseDate || null }, ["expectedCloseDate"]);
  let created: any = null;

  const write = async (tx: TransactionClient) => {
    const leadWhere = buildLeadWhere(user, null);
    const lead = await tx.query(`select id from "Lead" ${leadWhere.sql} and id=$${leadWhere.values.length+1}`, [...leadWhere.values,payload.leadId]);
    if (!lead.rows.length) throw new Error("INVALID_OPPORTUNITY_REFERENCE");
    const result = await tx.query(
      `insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "expectedCloseDate", priority, tags, "ownerId", "createdBy", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $14, $12, $13, $13)
       returning ${OPPORTUNITY_COLUMNS}`,
      [
        id,
        user.tenantId,
        objectId,
        payload.leadId,
        payload.opportunityTypeId,
        stageId,
        payload.title,
        payload.amount ?? null,
        expectedCloseDate,
        payload.priority || "MEDIUM",
        [],
        user.id,
        now,
        givenOwner,
      ],
    );
    created = result.rows[0];
    if (user.tenantId) {
      await saveCustomFieldValues(user.tenantId, "OPPORTUNITY", id, String(payload.opportunityTypeId), opportunityCustomFieldInput(user, payload, String(payload.opportunityTypeId)), tx, { rules: { ...fieldRuleModeFor(user, "opportunities", String(payload.opportunityTypeId)), ...(options.childAlone ? { parentsFromWriteOnly: true } : {}) } });
      created = await withOpportunityCustomFields(user.tenantId, created, tx);
    }
    await tx.query(
      'insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById", notes) values ($1, $2, $3, null, $4, $5, null)',
      [randomUUID(), user.tenantId, created.id, created.stageId, user.id],
    );
    await createAuditLog(user, "CREATE", created.id, null, created, null, tx);
    await enqueueWebhookEvent(user.tenantId, "OPPORTUNITY_CREATED", created, tx);
  };
  if (unit) await write(unit.tx); else await withTransaction(transactionContext(user), write);

  const complete = async () => {
  const distribution = givenOwner ? null : await distributeRecord(user, "OPPORTUNITY", created.id, created).catch(() => null);
  const createdWithOwner = distribution?.assignedUserId ? { ...created, ownerId: distribution.assignedUserId } : created;
  await runAutomationsForEvent(user, "OPPORTUNITY_CREATED", "OPPORTUNITY", createdWithOwner.id, createdWithOwner).catch(() => undefined);
  const { startFirstCall, startOf } = await import("@/lib/server/first-call/start");
  await startFirstCall(user.tenantId, { start: startOf(user), leadId: createdWithOwner.leadId, opportunityId: createdWithOwner.id });
  await enqueueAppEvent(user.tenantId, "OPPORTUNITY_CREATED", createdWithOwner).catch(() => undefined);
  await refreshNextBestActionsForRecord(user, "OPPORTUNITY", createdWithOwner.id);
  // Credited against the LEAD, not the Opportunity itself, so it joins the lead's earlier
  // form/website attribution touches under the same (recordType, recordId) key --
  // an Opportunity has no touches of its own to attribute against.
  if (createdWithOwner.leadId) {
    await recordAttributionTouch(user, {
      recordType: "LEAD",
      recordId: createdWithOwner.leadId,
      channel: "OTHER",
      touchType: "CONVERSION",
      metadata: { opportunityId: createdWithOwner.id },
    }).catch(() => undefined);
  }
  await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
  const decorated = (await decorateOpportunities(user, [createdWithOwner]))[0];
  return { ...maskOpportunity(user, decorated), distribution };
  };
  if (unit) { unit.afterCommit.push(complete); return maskOpportunity(user, created); }
  return complete();
}

/**
 * "Undo" after a stage change: the same person puts the opportunity back where they took it from a moment ago.
 * The rules of that stage don't ask again, and the reason it had there comes back with it. Null: not an undo.
 */
async function takesBackOwnMove(user: TenantUser, id: string, fromStageId: string, toStageId: string, client: Queryable): Promise<{ reason: string | null } | null> {
  const last = (await client.query(
    `select "fromStageId", "toStageId", "changedById", "changedAt" > now() - interval '2 minutes' as recent
       from "OpportunityStageHistory" where "tenantId" = $1 and "opportunityId" = $2 order by "changedAt" desc, id desc limit 1`, [user.tenantId, id])).rows[0];
  if (!last?.recent || last.changedById !== user.id || last.fromStageId !== toStageId || last.toStageId !== fromStageId) return null;
  const had = (await client.query(
    `select reason from "OpportunityStageHistory" where "tenantId" = $1 and "opportunityId" = $2 and "toStageId" = $3 order by "changedAt" desc, id desc limit 1`, [user.tenantId, id, toStageId])).rows[0];
  return { reason: had?.reason ?? null };
}

// What a bulk change of one field asks of an update (lib/server/bulk-field-update.ts); see LeadWriteOptions
// in leads-postgres.ts. `holdPairs`: a parent dropdown changed without its dependent dropdown is refused
// when the stored choice wouldn't belong any more (owner's answer 32). `quiet` (admins only, checked by the
// caller; owner's answer 20): no automation, webhook or connected-app event for this update, the stage-changed
// ones included; the audit line, the stage history, next-best-actions and report figures are as always.
// `stageRules`: a move to another stage has to meet the rules an admin set on it (lib/server/stage-rules.ts).
// `feeHold: false`: only putting something back where it was, so a portal fee that has to be paid before that
// stage doesn't hold it. Every other move is held (lib/server/portals/payments/stage-move.ts).
export type OpportunityWriteOptions = { holdPairs?: boolean; quiet?: boolean; stageRules?: boolean; feeHold?: boolean };

// `unit`: inside the caller's transaction, with the audit entry and the webhooks in it; the rest runs from
// `unit.afterCommit`.
export async function updateOpportunityForTenant(user: TenantUser, id: string, payload: Record<string, unknown>, options: OpportunityWriteOptions = {}, unit?: CreateUnitOfWork) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin }, ...(unit ? [unit.tx] as const : []));
  const existing = await fetchRawOpportunity(user, id, unit?.tx);
  if (!existing) return null;
  // F03 fix: drop any field this user's permission template marks "readonly"/"hidden" for this
  // opportunity's type before it can influence the update (see field-permissions.ts).
  const { sanitized } = sanitizeWritePayload(user, "opportunities", payload, (payload.opportunityTypeId as string | undefined) ?? existing.opportunityTypeId);
  // Only the fields this request sends are written; the later save wins.
  const patch: Array<[string, unknown]> = [];
  if (sanitized.stageId !== undefined) patch.push(['"stageId"', sanitized.stageId]);
  // A number in the title that this person sees as "[number hidden]" stays when they save the form.
  if (typeof sanitized.title === "string") sanitized.title = restoreContactsInText(user, existing.title, sanitized.title);
  // An undo (`feeHold: false`) puts back what was there.
  if (options.feeHold !== false) checkOpportunityValues(sanitized, existing);
  if (sanitized.title !== undefined) patch.push(["title", sanitized.title]);
  if (sanitized.amount !== undefined) patch.push(["amount", sanitized.amount]);
  if (sanitized.expectedCloseDate !== undefined) patch.push(['"expectedCloseDate"', (await withWorkspaceTimes(user.tenantId, sanitized, ["expectedCloseDate"])).expectedCloseDate]);
  if (sanitized.priority !== undefined) patch.push(["priority", sanitized.priority]);
  if (sanitized.opportunityTypeId !== undefined) patch.push(['"opportunityTypeId"', sanitized.opportunityTypeId]);
  const where = buildWhere(user, null);
  let before: any = null;
  let updated: any = null;
  const write = async (tx: TransactionClient) => {
    // The row as it is now, locked until commit: the stage history and the audit diff compare
    // against this, not against the read above.
    const lockValues = [...where.values, id];
    const lockedRow = (await tx.query(`select ${OPPORTUNITY_COLUMNS} from "Opportunity" ${where.sql} and id = $${lockValues.length} for update`, lockValues)).rows[0];
    if (!lockedRow) return;
    before = user.tenantId ? await withOpportunityCustomFields(user.tenantId, lockedRow, tx) : lockedRow;

    const values: unknown[] = [...where.values];
    const sets = patch.map(([column, value]) => {
      values.push(value);
      return `${column} = $${values.length}`;
    });
    values.push(new Date().toISOString());
    sets.push(`"updatedAt" = $${values.length}`);
    values.push(id);
    const result = await tx.query(
      `update "Opportunity" set ${sets.join(", ")} ${where.sql} and id = $${values.length} returning ${OPPORTUNITY_COLUMNS}`,
      values,
    );
    updated = result.rows[0] ?? null;
    if (updated && user.tenantId) {
      // Saved against the opportunity's type after this change (its type-specific fields).
      await saveCustomFieldValues(user.tenantId, "OPPORTUNITY", updated.id, updated.opportunityTypeId, opportunityCustomFieldInput(user, payload, updated.opportunityTypeId), tx, { rules: fieldRuleModeFor(user, "opportunities", updated.opportunityTypeId, { holdPairs: options.holdPairs }) });
      updated = await withOpportunityCustomFields(user.tenantId, updated, tx);
    }
    if (updated?.stageId && before.stageId !== updated.stageId) {
      // The reason given when moving to Won or Lost (UI/UX plan §11.4) is kept on the stage history.
      const note = typeof payload.stageChangeNote === "string" && payload.stageChangeNote.trim() ? payload.stageChangeNote.trim().slice(0, 1000) : null;
      const back = options.stageRules && user.tenantId ? await takesBackOwnMove(user, updated.id, before.stageId, updated.stageId, tx) : null;
      const stage = options.stageRules && user.tenantId && !back ? await stageWithRules(user.tenantId, updated.stageId, tx) : null;
      if (user.tenantId) {
        const { portalStageMove } = await import("@/lib/server/portals/payments/stage-move");
        const held = await portalStageMove(tx, user.tenantId, { opportunityId: updated.id }, updated.stageId, { hold: options.feeHold !== false && !back });
        if (held) throw new FieldRuleError({ stageId: held });
      }
      const reason = stage ? await checkStageMove(user, user.tenantId!, stage, updated, { reason: payload.stageChangeReason, note }, tx) : back?.reason ?? null;
      await tx.query(
        'insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById", notes, reason) values ($1, $2, $3, $4, $5, $6, $7, $8)',
        // Somebody who sent the reason as the note said it once.
        [randomUUID(), user.tenantId, updated.id, before.stageId, updated.stageId, user.id, reason && note?.toLowerCase() === reason.toLowerCase() ? null : note, reason],
      );
    }
  };
  if (unit) await write(unit.tx); else await withTransaction(transactionContext(user), write);
  if (!updated) return null;
  const diff = fieldDiff(before, updated);
  await createAuditLog(user, "UPDATE", updated.id, before, updated, Object.keys(diff).length ? diff : null, unit?.tx);
  const stageChanged = !!updated.stageId && before.stageId !== updated.stageId;
  let stageChangedPayload: Record<string, unknown> | null = null;
  const nameStages = async () => {
    if (stageChangedPayload || options.quiet || !stageChanged) return;
    const stageNames = await query<{ id: string; name: string }>(
      'select id, name from "StageDefinition" where id = any($1::text[])',
      [[before.stageId, updated.stageId]],
      unit?.tx,
    );
    const stageNameById = new Map(stageNames.map((stage) => [stage.id, stage.name]));
    stageChangedPayload = {
      ...updated,
      fromStageId: before.stageId,
      toStageId: updated.stageId,
      fromStageName: stageNameById.get(before.stageId) ?? null,
      toStageName: stageNameById.get(updated.stageId) ?? null,
    };
  };
  if (unit && !options.quiet) {
    await enqueueWebhookEvent(user.tenantId, "OPPORTUNITY_UPDATED", updated, unit.tx);
    await nameStages();
    if (stageChangedPayload) await enqueueWebhookEvent(user.tenantId, "STAGE_CHANGED", stageChangedPayload, unit.tx);
  }
  const complete = async () => {
    if (!options.quiet) {
      await runAutomationsForEvent(user, "OPPORTUNITY_UPDATED", "OPPORTUNITY", updated.id, updated).catch(() => undefined);
      if (!unit) await enqueueWebhookEvent(user.tenantId, "OPPORTUNITY_UPDATED", updated).catch(() => undefined);
      await enqueueAppEvent(user.tenantId, "OPPORTUNITY_UPDATED", updated).catch(() => undefined);
    }
    if (stageChanged) await noticeAdResult(user.tenantId, "OPPORTUNITY", updated.id);
    await nameStages();
    if (stageChangedPayload) {
      await runAutomationsForEvent(user, "STAGE_CHANGED", "OPPORTUNITY", updated.id, stageChangedPayload).catch(() => undefined);
      if (!unit) await enqueueWebhookEvent(user.tenantId, "STAGE_CHANGED", stageChangedPayload).catch(() => undefined);
      await enqueueAppEvent(user.tenantId, "STAGE_CHANGED", stageChangedPayload).catch(() => undefined);
    }
    await refreshNextBestActionsForRecord(user, "OPPORTUNITY", updated.id);
    await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
  };
  if (unit) {
    unit.afterCommit.push(complete);
    return maskOpportunity(user, updated);
  }
  await complete();
  const decoratedUpdated = (await decorateOpportunities(user, [updated]))[0] ?? updated;
  return maskOpportunity(user, decoratedUpdated);
}

// The records this person can see among `ids`, moved to the recycle bin together with a line each in
// the audit log.
async function deleteOpportunityRows(user: TenantUser, ids: string[]): Promise<string[]> {
  const where = buildWhere(user, null);
  const values = where.values.concat([ids]);
  return withTransaction(user as any, async (tx) => {
    const { rows } = await tx.query<any>(`select id, title, amount, "opportunityTypeId", "stageId", "ownerId" from "Opportunity" ${where.sql} and id = any($${values.length}::text[]) order by id for update`, values);
    await moveToRecycleBin(tx, user, "OPPORTUNITY", rows.map((row: any) => row.id));
    await writeDeleteAuditRows(user, "OPPORTUNITY", rows.map(({ id, ...before }: any) => ({ entityId: id, before })), tx);
    return rows.map((row: any) => String(row.id));
  });
}

export async function deleteOpportunityForTenant(user: TenantUser, id: string) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const deleted = (await deleteOpportunityRows(user, [id])).length;
  // Nothing deleted (gone already, or not visible to this person) used to report success, so a
  // bulk delete counted it as done.
  if (!deleted) throw new Error("OPPORTUNITY_NOT_FOUND");
  await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
}

// Journey audiences on opportunities (§8 #24): every matching opportunity id, in id order, a batch
// at a time (keyset), with the same record access and filters as the list. See
// listLeadAudiencePageForTenant.
export async function countOpportunityAudienceForTenant(user: TenantUser, filters: FilterInput[] | null, strictFilters = true) {
  const where = await opportunityListWhere(user, filters, null, strictFilters);
  const row = await queryOne<{ count: number }>(`select count(*)::int as count from "Opportunity" ${where.sql}`, where.values);
  return row?.count ?? 0;
}

export async function listOpportunityAudienceIdsForTenant(user: TenantUser, filters: FilterInput[] | null, afterId: string | null, limit: number, strictFilters = true) {
  const where = await opportunityListWhere(user, filters, null, strictFilters);
  const values = [...where.values];
  let sql = where.sql;
  if (afterId) {
    values.push(String(afterId));
    sql = `${sql ? `${sql} and` : "where"} id > $${values.length}`;
  }
  values.push(Math.min(1000, Math.max(1, Math.trunc(limit) || 200)));
  const rows = await query<{ id: string }>(`select id from "Opportunity" ${sql} order by id limit $${values.length}`, values);
  return rows.map((row) => String(row.id));
}

export const BULK_DELETE_OPPORTUNITIES_MAX = 1000;

// Deletes many opportunities in one request (Section 8 #5: the list sent one DELETE per record).
// The same record access as a single delete applies. Ids that are gone or not visible to this
// person come back as "Not found". One statement deletes the lot; if a record is still linked to
// something that blocks its delete (commission entries; its tasks and notes go with it), that statement fails as a
// whole, so each record is then tried on its own and the blocked ones are reported.
export async function deleteOpportunitiesForTenant(user: TenantUser, ids: string[]) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const unique = [...new Set(ids.filter((id) => typeof id === "string" && id))];
  if (unique.length > BULK_DELETE_OPPORTUNITIES_MAX) throw new UserError("BULK_LIMIT_EXCEEDED", `You can delete up to ${BULK_DELETE_OPPORTUNITIES_MAX.toLocaleString("en-IN")} opportunities at once. Select fewer.`);
  const deletedIds = new Set<string>();
  const failed: Array<{ id: string; reason: string }> = [];
  if (unique.length) {
    try {
      for (const id of await deleteOpportunityRows(user, unique)) deletedIds.add(id);
    } catch (error) {
      if ((error as { code?: string })?.code !== "23503") throw error;
      for (const id of unique) {
        try {
          if ((await deleteOpportunityRows(user, [id])).length) deletedIds.add(id);
        } catch (rowError) {
          if ((rowError as { code?: string })?.code !== "23503") throw rowError;
          failed.push({ id, reason: "Still linked to commission entries" });
        }
      }
    }
  }
  const blocked = new Set(failed.map((failure) => failure.id));
  for (const id of unique) if (!deletedIds.has(id) && !blocked.has(id)) failed.push({ id, reason: "Not found" });
  if (deletedIds.size) await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
  return { deleted: deletedIds.size, failed };
}

export async function getOpportunityHistoryForTenant(user: TenantUser, opportunityId: string) {
  // Only for someone who can open the opportunity: the same scoped read as its own page, so record scope,
  // the reporting line and a type with "View" off all apply (audit Jan 2027, AUTHZ-03: the history used
  // to answer for any id of the workspace). Not theirs reads as not there.
  const opportunity = canUseModule(user as any, "opportunities", "read") ? await fetchRawOpportunity(user, opportunityId) : null;
  if (!opportunity) throw new Error("OPPORTUNITY_NOT_FOUND");
  // How it moved between stages says which stage it is in: hidden together with the Stage field.
  const history = isFieldHidden(user, "opportunities", "stageId", opportunity.opportunityTypeId) ? [] : await query<any>(
    `select id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById", "changedAt", notes, reason
     from "OpportunityStageHistory"
     where "opportunityId" = $1 and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'}
     order by "changedAt" desc`,
    user.tenantId ? [opportunityId, user.tenantId] : [opportunityId],
  );
  const [types, users] = await Promise.all([
    listOpportunityTypesForTenant(user),
    query<any>(`select id, name, email from "User" where ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'}`, user.tenantId ? [user.tenantId] : []),
  ]);
  const stageMap = new Map(types.flatMap((type: any) => [...(type.stages ?? []), ...(type.archivedStages ?? [])].map((stage: any) => [stage.id, { name: stage.name, label: stage.label ?? stage.name }])));
  const userMap = new Map(users.map((record) => [record.id, record]));
  return history.map((item) => ({
    ...item,
    // Written by people: the numbers and addresses hidden from this person are taken out, as in the record's notes.
    notes: hideContactsInText(user, item.notes),
    reason: hideContactsInText(user, item.reason),
    fromStage: item.fromStageId ? stageMap.get(item.fromStageId) ?? null : null,
    toStage: stageMap.get(item.toStageId) ?? { name: "Unknown", label: "Unknown" },
    changedBy: userMap.get(item.changedById) ?? { name: "Unknown User", email: "" },
  }));
}

// Round-2 plan wave 3 (B1): counted in SQL over every opportunity the user can see (it summed
// the newest 500 before). Grouped by stage name, as before, so same-named stages of different
// opportunity types share a row, unless they end differently: the stage's own won and closed settings
// come with each row, so nothing has to guess from its name. A hidden amount field (field
// permissions) counts as 0.
// `extraWhere`: a dashboard's dates, owner and team (report-scope.ts), placeholders from $1.
export async function getOpportunityStatsForTenant(user: TenantUser, extraWhere: { sql: string; values: unknown[] } | null = null) {
  const where = appendWhere(buildWhere(user, null, null), extraWhere);
  const hiddenTypes = await amountHiddenTypeIds(user);
  const hidden = where.values.length + 1;
  const rows = await query<{ stage: string; value: number; count: number; isWon: boolean; isClosed: boolean; order: number }>(
    `with scoped_opportunities as (select amount, "stageId", "opportunityTypeId" from "Opportunity" ${where.sql})
     select coalesce(sd.name, 'Unassigned') as stage,
            coalesce(sum(case when o."opportunityTypeId" = any($${hidden}::text[]) then 0 else o.amount end), 0)::float8 as value,
            count(*)::int as count,
            coalesce(sd."isWon", false) as "isWon",
            coalesce(sd."isClosed", false) as "isClosed",
            min(coalesce(sd."order", ${Number.MAX_SAFE_INTEGER}))::float8 as "order"
     from scoped_opportunities o left join "StageDefinition" sd on sd.id = o."stageId"
     group by 1, 4, 5`,
    [...where.values, hiddenTypes],
  );
  return rows.sort((a, b) => Number(a.order) - Number(b.order)).map(({ order, ...item }) => ({ ...item, value: Number(item.value), isLost: item.isClosed && !item.isWon }));
}

// Opportunity types whose amount is hidden from this user by field permissions (the list masks it
// per record by type); aggregate queries count those amounts as 0, the same as the masked rows.
export async function amountHiddenTypeIds(user: TenantUser): Promise<string[]> {
  const types = await query<{ id: string }>(
    `select id from "OpportunityType" where ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'}`,
    user.tenantId ? [user.tenantId] : [],
  );
  return types.map((type) => type.id).filter((typeId) => fieldPermissionMap(user, "opportunities", typeId).amount === "hidden");
}
