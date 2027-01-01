import { backgroundStep } from "@/lib/server/background-step";
import { createObjectDefinition } from "@/lib/repositories/object-definitions";
import { redactForLog } from "@/lib/log-redaction";
import { phoneKey } from "@/lib/phone";
import type { CreateUnitOfWork } from "./create-unit-of-work";
import { getTenantPhoneCountry, tenantPhoneColumns } from "@/lib/server/phone";
import { normalizePhoneFilterValues } from "@/lib/phone-filters";
import { randomUUID, createHash } from "crypto";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { bestEffort } from "@/lib/db/transaction-safety";
import { runAutomationsForEvent } from "@/lib/repositories/automations-postgres";
import { distributeRecord } from "@/lib/server/distribution-engine";
import { refreshNextBestActionsForRecord } from "@/lib/server/next-best-action";
import { enqueueWebhookEvent } from "@/lib/server/webhook-outbox";
import { enqueueAppEvent } from "@/lib/server/marketplace-events";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { heldRecords, moveToRecycleBin } from "@/lib/server/recycle-bin";
import { invalidateReportRollupsForTenant } from "@/lib/server/report-rollups";
import { applyFilterCondition, assertFilterGroupsSupported, buildGroupedFilterClause, escapeLike, normalizeFilterGroups, type FilterColumnEntry, type FilterValueKind } from "@/lib/query-filters";
import { filterTimeZone, listFilterColumns, searchableName, searchClause } from "@/lib/server/list-filters";
import { hideLeadInText, isFieldHidden, restoreContactsInText } from "@/lib/server/record-privacy";
import { substituteUserTokens } from "@/lib/server/user-token-filters";
import { maskCustomFieldsForUser, maskFieldsForUser, sanitizeWritePayload } from "@/lib/server/field-permissions";
import { customFieldFilterColumns, customFieldInputOf, customFieldsByRecord, saveCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { fieldRuleModeFor } from "@/lib/server/field-rules";
import { applyRecordScopeClause, applyTaskScopeClause } from "@/lib/server/record-scope";
import { resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";
import { isModelScoringEnabled } from "@/lib/server/platform-modules";
import { loadActiveLeadScoringRules, ruleScoreForLead } from "@/lib/server/lead-rule-score";
import { isSystemSource, type ChangeSource } from "@/lib/change-source";
import { notFirstCaptureSql } from "@/lib/capture/rules";
import { noticeAdResult } from "@/lib/server/capture/results-notice";
import { writeAuditRow, writeDeleteAuditRows } from "@/lib/server/audit-write";
import { applySuppressedAddressToLead } from "@/lib/server/contact-flags";
import { applyFlagIntakeToLead, type FlagIntake } from "@/lib/server/contact-flag-intake";
import { personName } from "@/lib/person-name";
import { nextTaskStateSql } from "@/lib/next-task";
import { canUseModule } from "@/lib/module-access";
import { FieldRuleError, type NewOptions } from "@/lib/field-rules";
import { checkLeadValues } from "@/lib/record-input";

type TenantUser = {
  apiKeyId?: string;
  // Who really made a change done under this user (automation, form, import, voice bot...); see
  // change-source.ts.
  changeSource?: ChangeSource | null;
  // Only on the actor of an entrance from outside: see lib/server/new-options.ts.
  newOptions?: NewOptions;
  // Imports and demo data aren't new enquiries: no instant voice bot call (wave F).
  bulkCreate?: boolean;
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[] | null;
  teamId?: string | null;
  isImpersonating?: boolean;
  impersonatedBy?: string | null;
  // WP04 fix: see record-scope.ts's ScopedUser -- lets a marketplace-app actor's OWN/TEAM check
  // run against a designated internal user without changing what `id` itself means for audit
  // attribution.
  recordScopeActorId?: string | null;
};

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

// The do-not-contact flags (owner decision 14 Dec 2026, migration 0197) are read like any other field, so
// the field-level permissions mask them ("hidden") in every response. They change only through
// src/lib/server/contact-flags-service.ts (single and bulk, history-audited) and the CRM's own
// automatic setting (contact-flags.ts), never through the generic lead update.
export type LeadWriteOptions = {
  contactFlags?: FlagIntake;
  // Owner decision (16 Dec 2026): a lead a signed-in user creates in the CRM is owned by that user
  // and assignment rules don't change it. Leads arriving without a user (public forms, API keys,
  // website push, imports) don't set this and still go through assignment rules.
  creatorOwns?: boolean;
  // A bulk change of one field (lib/server/bulk-field-update.ts), updates only.
  // `holdPairs` (owner's answer 32): a parent dropdown changed without its dependent dropdown is
  // refused when the lead's stored choice wouldn't belong any more, as for an import or the API.
  // `quiet` (owner's answer 20, admins only, checked by the caller): the lead is changed and its
  // audit line written as always, but nothing is told about it: no webhook, no automation, no
  // event to connected apps. The rule score, next-best-actions and report figures still follow.
  holdPairs?: boolean;
  quiet?: boolean;
  // Creation only: who owns the new lead, decided by the caller (a source that gives its leads to one person or
  // team). Assignment rules don't run then.
  ownerId?: string | null;
  // Updates only: an undo puts back what was there, also a wrong email of before the check (lib/record-input.ts).
  asItWas?: boolean;
};

export const LEAD_COLUMNS = '"duplicateWarnings", "phoneReviewReason", "phoneCountryCode", "phoneNational", id, name, email, phone, company, source, status, score, tags, "createdBy", "createdAt", "updatedAt", "ownerId", "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp"';

// WP09 (F12): predictive-score fields compile as an inline `id in (select ...)` subquery against
// "RecordScore" (see the `subquery` descriptor on FilterColumnEntry in query-filters.ts) so they
// participate in the same AND/OR group-logic tree as every other field, instead of being
// resolved into a record-id list beforehand and ANDed onto the whole where clause -- the fix for
// the audit's own example of a top-level OR (source = web OR predictiveScoreBand = HOT) silently
// becoming an AND.
const RECORD_SCORE_SUBQUERY = { table: '"RecordScore"', matchColumn: '"recordId"', recordType: "LEAD", enabled: isModelScoringEnabled };

const NEXT_TASK_STATE_SQL = nextTaskStateSql('"Lead"', "leadId");
const LEAD_FILTER_COLUMNS = new Map<string, FilterColumnEntry>([
  ["id", { column: "id", kind: "text" }],
  ["name", { column: "name", kind: "text" }],
  ["email", { column: "email", kind: "text" }],
  ["phone", { column: "phone", kind: "text" }],
  ["company", { column: "company", kind: "text" }],
  ["source", { column: "source", kind: "source" }],
  // Compared as the status key, so a stored "Hot" matches the key HOT.
  ["status", { column: "status", kind: "select", expression: "crm_lead_status_key(status)" }],
  // Open / Converted / Lost, from the tenant's statuses (UI/UX plan decision 6).
  ["statusCategory", { column: "statusCategory", kind: "select", expression: 'crm_lead_status_category("tenantId", status)' }],
  ["score", { column: "score", kind: "number" }],
  ["createdBy", { column: "createdBy", kind: "user" }],
  ["ownerId", { column: "ownerId", kind: "user" }],
  ["createdAt", { column: "createdAt", kind: "date" }],
  ["updatedAt", { column: "updatedAt", kind: "date" }],
  // As the list's "Last activity" column and its sort.
  ["lastActivityAt", { column: "lastActivityAt", kind: "date", expression: `(select max(a."createdAt") from "Activity" a where a."tenantId" = "Lead"."tenantId" and a."leadId" = "Lead".id and ${notFirstCaptureSql("a.outcome")})` }],
  ["nextTaskState", { column: "nextTaskState", kind: "select", expression: NEXT_TASK_STATE_SQL }],
  ["tags", { column: "tags", kind: "tags" }],
  ["predictiveScoreBand", { column: "scoreBand", kind: "select", subquery: RECORD_SCORE_SUBQUERY }],
  ["predictiveConfidence", { column: "confidence", kind: "number", subquery: RECORD_SCORE_SUBQUERY }],
  ["predictiveConversionProbability", { column: "conversionProbability", kind: "number", subquery: RECORD_SCORE_SUBQUERY }],
  ["predictiveWinProbability", { column: "winProbability", kind: "number", subquery: RECORD_SCORE_SUBQUERY }],
  ["predictiveStallRisk", { column: "stallRisk", kind: "number", subquery: RECORD_SCORE_SUBQUERY }],
  ["predictiveExpectedResponseLikelihood", { column: "expectedResponseLikelihood", kind: "number", subquery: RECORD_SCORE_SUBQUERY }],
  ["predictiveDuplicateRisk", { column: "duplicateRisk", kind: "number", subquery: RECORD_SCORE_SUBQUERY }],
  ["predictiveStaleRisk", { column: "staleRisk", kind: "number", subquery: RECORD_SCORE_SUBQUERY }],
]);

function normalizeLeadFilters(filters: LeadFilterInput[] | LeadFilterInput | null) {
  return normalizeFilterGroups(filters) as LeadFilterInput[];
}

// Normalises the filter shape, resolves @me/@myteam tokens and converts exact-match phone values to E.164.
async function prepareLeadFilters(user: TenantUser, filters: LeadFilterInput[] | LeadFilterInput | null) {
  const resolved = await substituteUserTokens(normalizeLeadFilters(filters), user);
  // The tenant's default country is only needed when a phone condition is present.
  if (!JSON.stringify(resolved).includes("phone")) return resolved;
  return normalizePhoneFilterValues(resolved, await getTenantPhoneCountry(user.tenantId));
}

// WP09 (F11 follow-up): exported (was previously private to this file) so opportunities-postgres.ts
// can build genuine cross-table SQL aggregates (e.g. lead-source ROI, which must join Opportunity
// to Lead through the SAME tenant/scope filtering both tables' own read paths already use) without
// duplicating or approximating this logic -- see the aggregate functions below and in
// opportunities-postgres.ts for why. Still the single source of truth for Lead's own
// tenant/soft-merge/record-scope filtering; nothing about its own logic changed.
export function buildLeadWhere(user: TenantUser, filters: LeadFilterInput[] | null, customColumns?: Map<string, FilterColumnEntry>, timeZone?: string) {
  const clauses: string[] = [];
  const values: unknown[] = [];

  let tenantIdParam: number | null = null;
  if (user.tenantId) {
    values.push(user.tenantId);
    tenantIdParam = values.length;
    clauses.push(`"tenantId" = $${tenantIdParam}`);
  } else {
    clauses.push(`"tenantId" is null`);
  }

  // A merged-away Lead is a soft-merge: the row survives (see mergeLeadsForTenant /
  // dedupe-postgres.ts) rather than being deleted, so every normal read path must exclude it
  // explicitly -- otherwise it would keep showing up in lists/search right alongside its
  // survivor as if nothing happened.
  clauses.push(`"mergedIntoId" is null`);

  // F03 fix (WP04): OWN/TEAM/ALL, not a binary OWN-vs-everything-else check -- see
  // record-scope.ts. A role configured as "TEAM Records" in the Roles UI previously fell
  // through to unrestricted tenant-wide visibility, identical to "ALL", since only "OWN" was
  // ever actually checked here.
  applyRecordScopeClause(clauses, values, user, "LEAD", tenantIdParam);

  // WP09 (F12): predictive-score fields (LEAD_FILTER_COLUMNS entries with a `subquery`
  // descriptor) now compile inline as part of the SAME grouped AND/OR tree -- see
  // buildGroupedFilterClause in query-filters.ts. Previously they were resolved into a record-id
  // list by a separate query and ANDed onto the whole where clause here, which silently turned a
  // top-level OR mixing a normal field and a score field into an intersection.
  buildGroupedFilterClause(clauses, values, normalizeLeadFilters(filters), leadFilterColumns(user, customColumns), timeZone, user.tenantId);

  return { sql: clauses.length ? `where ${clauses.join(" and ")}` : "", values };
}

const leadFilterColumns = (user: TenantUser, customColumns?: Map<string, FilterColumnEntry>) => listFilterColumns(user, '"Lead"', LEAD_FILTER_COLUMNS, customColumns);

/**
 * `where …` (unqualified "Lead" columns) for the leads this person's list shows with these filters.
 * A filter that can't be applied is refused, never skipped. strictFilters: one without a value too.
 */
export async function leadListWhere(user: TenantUser, filters: LeadFilterInput[] | LeadFilterInput | null, strictFilters = false) {
  const resolvedFilters = await prepareLeadFilters(user, filters);
  const customColumns = await customFieldFilterColumns(user.tenantId, "LEAD", '"Lead"', resolvedFilters);
  const columns = leadFilterColumns(user, customColumns);
  assertFilterGroupsSupported(resolvedFilters, columns, strictFilters);
  return buildLeadWhere(user, resolvedFilters, customColumns, await filterTimeZone(user.tenantId, resolvedFilters, columns));
}

async function getPredictiveScoreMap(tenantId: string | null, recordIds: string[], client?: Queryable) {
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
     where "recordType" = 'LEAD'
       and "recordId" = any($1::text[])
       and ${tenantId ? '"tenantId" = $2' : '"tenantId" is null'}`,
    tenantId ? [recordIds, tenantId] : [recordIds],
    client,
  );
  return new Map(rows.map((score) => [score.recordId, score]));
}

export async function getPendingNbaCountMap(tenantId: string | null, recordIds: string[]) {
  if (!recordIds.length) return new Map<string, number>();
  const rows = await query<{ recordId: string; count: number }>(
    `select "recordId", count(*)::int as count
     from "NextBestActionRecommendation"
     where "recordType" = 'LEAD'
       and "recordId" = any($1::text[])
       and (status = 'PENDING' or (status = 'SNOOZED' and ("snoozedUntil" is null or "snoozedUntil" <= now())))
       and ${tenantId ? '"tenantId" = $2' : '"tenantId" is null'}
     group by "recordId"`,
    tenantId ? [recordIds, tenantId] : [recordIds],
  );
  return new Map(rows.map((row) => [row.recordId, row.count]));
}

// F03 fix (WP04): every read path funnels through here, so a field a tenant's permission
// template marks "hidden" for this user (e.g. phone/email for a role that shouldn't see them)
// is masked before the record ever leaves the repository -- previously LEAD_COLUMNS always
// included every column regardless of what the template configured.
// The phone's two parts exist for exports only; no response carries them.
export function stripPhoneParts<T>(lead: T): T {
  if (!lead || typeof lead !== "object") return lead;
  const { phoneCountryCode: _countryCode, phoneNational: _national, ...rest } = lead as Record<string, unknown>;
  return rest as T;
}

export function maskLead<T extends Record<string, any>>(user: TenantUser, lead: T): T {
  // Replayed idempotency snapshots can predate standardization. Never unmask a hidden field.
  let visible = maskCustomFieldsForUser(user, "leads", maskFieldsForUser(user, "leads", lead));
  if (visible.phone && !visible.phoneReviewReason) visible = { ...visible, phone: phoneKey(visible.phone) ?? visible.phone };
  return stripPhoneParts(visible);
}

// Custom field values given with a lead (`customFields`, or `data` from the record form), less
// any the user's permission template makes hidden or read-only.
function leadCustomFieldInput(user: TenantUser, payload: Record<string, unknown>) {
  const input = customFieldInputOf(payload);
  return input ? sanitizeWritePayload(user, "leads", input).sanitized : null;
}

async function withLeadCustomFields<T extends { id: string }>(tenantId: string | null | undefined, lead: T, client?: Queryable) {
  const values = (await customFieldsByRecord(tenantId, "LEAD", [lead.id], client)).get(lead.id);
  return { ...lead, customFields: values?.customFields ?? {}, customFieldLabels: values?.customFieldLabels ?? {} };
}

function formatLead(user: TenantUser, lead: any, predictiveScore: any = null, pendingNbaCount = 0) {
  return maskLead(user, {
    ...lead,
    assignedUserId: lead.ownerId ?? null,
    predictiveScore,
    pendingNbaCount,
  });
}

async function getObjectId(user: TenantUser, client?: Queryable) {
  const existing = await queryOne<{ id: string }>(
    `select id from "ObjectDefinition" where name = 'lead' and ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'} limit 1`,
    user.tenantId ? [user.tenantId] : [],
    client,
  );
  if (existing?.id) return existing.id;
  return createObjectDefinition(user.tenantId, "lead", "Lead", client);
}

export async function createAuditLog(
  user: TenantUser,
  action: string,
  entityType: string,
  entityId: string,
  before: unknown,
  after: unknown,
  diff: Record<string, unknown> | null,
  client?: Queryable,
) {
  // "Complete audit trail" for impersonation (gap checklist: "impersonation governance") --
  // this is the single choke point nearly every write in this app already calls to log an
  // audit entry, so tagging it here covers all of them for free rather than needing every
  // individual call site to remember to pass impersonation context through. Without this, an
  // action taken by a platform admin impersonating a user was audit-logged identically to one
  // the real user took themselves -- indistinguishable after the fact. `user` here is
  // typically the exact object requireCurrentUser/getCurrentUser returned, which already
  // carries isImpersonating/impersonatedBy when applicable.
  //
  // WP08 (F13): optional `client` -- when the caller is inside a withTransaction (e.g. the
  // atomic core of createLeadForTenant/updateLeadForTenant), pass it so this insert commits or
  // rolls back with the record change itself rather than as a separate, independently-fallible
  // write. flagAuditLogIfAnomalous's own update reads the just-inserted row by id, so it must
  // use the SAME client -- a different pooled connection wouldn't see an uncommitted insert.
  const write = () => writeAuditRow(user, { action, entityType, entityId, before, after, diff }, client);
  const id = client ? await write() : await backgroundStep("audit entry", write, { action, entityType, entityId });
  // "Anomaly flags" (gap checklist: "audit review workflows") -- real but deliberately narrow:
  // a rate-based check reusing the existing Redis-backed rate limiter (more than N of the same
  // action by one user within a window gets flagged for a reviewer), not ML/statistical
  // modeling. Runs at this one choke point so every one of the ~90 call sites gets it for free.
  // Per-user anomaly flags are about people; a campaign or provider updating thousands of rows
  // under one stand-in user is not an anomaly.
  if (isSystemSource(user.changeSource)) return;
  await flagAuditLogIfAnomalous(id, user.id, action, client);
}

const ANOMALY_ACTION_LIMIT = 20;
const ANOMALY_WINDOW_SECONDS = 10 * 60;

async function flagAuditLogIfAnomalous(auditLogId: string, userId: string, action: string, client?: Queryable) {
  let allowed = true;
  try {
    allowed = (await checkRateLimit({
      key: `audit-anomaly:${userId}:${action}`,
      limit: ANOMALY_ACTION_LIMIT,
      windowSeconds: ANOMALY_WINDOW_SECONDS,
    })).allowed;
  } catch {
    // The limiter being unavailable never blocks or flags a write.
    return;
  }
  if (allowed) return;
  // The flag is optional; under a savepoint its failure can't abort the caller's transaction.
  await bestEffort(client, "audit_anomaly_flag", (c) => execute(`update "AuditLog" set flagged = true, "flagReason" = $1 where id = $2`, [
    `More than ${ANOMALY_ACTION_LIMIT} "${action}" actions by this user within ${ANOMALY_WINDOW_SECONDS / 60} minutes`,
    auditLogId,
  ], c));
}

function fieldDiff(before: Record<string, any>, after: Record<string, any>) {
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  for (const key of ["name", "email", "phone", "company", "source", "status", "ownerId"]) {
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

// --- List search, sort and row details (UI/UX plan decision 5, Phase 2 Leads list) ---
// strictFilters: refuse a filter without a value too, instead of leaving it out (Smart Views).
// extraWhere: an extra condition (placeholders numbered from $1) ANDed onto the list's own scope --
// the report filter bar's date/owner/team (report-scope.ts).
// The number of leads matching `filters` that this user can see -- the same count listLeadsForTenant
// reports, without loading a page of rows.
export async function countLeadsMatchingForTenant(user: TenantUser, filters: LeadFilterInput[] | null = null) {
  const where = await leadListWhere(user, filters);
  const row = await queryOne<{ count: number }>(`select count(*)::int as count from "Lead" ${where.sql}`, where.values);
  return row?.count ?? 0;
}

export type LeadListOptions = { search?: string | null; sort?: { id: string; desc: boolean } | null; strictFilters?: boolean; extraWhere?: { sql: string; values: unknown[] } | null };

export function appendWhere(where: { sql: string; values: unknown[] }, extra?: { sql: string; values: unknown[] } | null) {
  if (!extra?.sql) return where;
  const offset = where.values.length;
  const clause = extra.sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + offset}`);
  return { sql: where.sql ? `${where.sql} and (${clause})` : `where ${clause}`, values: [...where.values, ...extra.values] };
}

// Name, email, company, or the phone's digits (ignoring spaces, "+" and dashes).
// Fields hidden from this person aren't searched, so a search can't confirm one.
export function applyLeadSearch(where: { sql: string; values: unknown[] }, search: string | null | undefined, user: TenantUser) {
  const term = typeof search === "string" ? search.trim() : "";
  if (!term) return where;
  const values = [...where.values, `%${escapeLike(term)}%`];
  const n = values.length;
  const clause = searchClause([
    `$${n}::text is null`, // never true: keeps the term's type known when every searched field is hidden
    ...["name", "email", "company"].filter((field) => !isFieldHidden(user, "leads", field)).map((field) => `${field === "email" ? field : searchableName(user, field)} ilike $${n}`),
    term.replace(/\D/g, "").length >= 4 && !isFieldHidden(user, "leads", "phone") && `regexp_replace(coalesce(phone, ''), '\\D', '', 'g') like '%' || regexp_replace($${n}, '\\D', '', 'g') || '%'`,
  ]);
  return { sql: where.sql ? `${where.sql} and ${clause}` : `where ${clause}`, values };
}

// Whitelisted sort columns only; anything else falls back to newest first.
const LEAD_SORTS: Record<string, string> = {
  name: "lower(name)",
  status: "crm_lead_status_key(status)",
  source: "lower(source)",
  score: "score",
  createdAt: '"createdAt"',
  updatedAt: '"updatedAt"',
  owner: '(select lower(coalesce(u.name, u.email)) from "User" u where u.id = "Lead"."ownerId")',
  lastActivityAt: `(select max(a."createdAt") from "Activity" a where a."leadId" = "Lead".id and ${notFirstCaptureSql("a.outcome")})`,
};
function leadOrderBy(user: TenantUser, sort?: LeadListOptions["sort"]) {
  const expression = sort?.id && !isFieldHidden(user, "leads", sort.id === "owner" ? "ownerId" : sort.id) ? (sort.id === "name" ? `lower(${searchableName(user, "name")})` : LEAD_SORTS[sort.id]) : undefined;
  // The id last: records with the same value and time keep one order, so no page repeats or skips one.
  if (!expression) return '"createdAt" desc, id desc';
  return `${expression} ${sort!.desc ? "desc" : "asc"} nulls last, "createdAt" desc, id desc`;
}

// Owner name, last activity and the next open task for a page of leads. The next task follows
// the tasks page's own access (own, team, people who report to them).
async function getLeadRowDetails(user: TenantUser, leads: Array<{ id: string; ownerId?: string | null }>) {
  const ids = leads.map((lead) => lead.id);
  const ownerIds = [...new Set(leads.map((lead) => lead.ownerId).filter((id): id is string => !!id))];
  if (!ids.length) return { owners: new Map<string, string>(), lastActivity: new Map<string, string>(), nextTask: new Map<string, { id: string; title: string; dueAt: string | null }>(), nextTaskState: new Map<string, string>() };
  const taskValues: unknown[] = user.tenantId ? [ids, user.tenantId] : [ids];
  const taskScope: string[] = [];
  applyTaskScopeClause(taskScope, taskValues, user, user.tenantId ? 2 : null);
  const [owners, activities, tasks, taskStates] = await Promise.all([
    // Of this workspace only: an owner id that isn't this workspace's never brings a name with it (audit Jan 2027, AUTHZ-04).
    ownerIds.length ? query<{ id: string; name: string | null; email: string }>('select id, name, email from "User" where id = any($1::text[]) and "tenantId" is not distinct from $2', [ownerIds, user.tenantId ?? null]) : Promise.resolve([]),
    query<{ leadId: string; at: string }>(
      `select "leadId", max("createdAt") as at from "Activity" where "tenantId" ${user.tenantId ? "= $2" : "is null"} and "leadId" = any($1::text[]) and ${notFirstCaptureSql("outcome")} group by "leadId"`,
      user.tenantId ? [ids, user.tenantId] : [ids],
    ),
    query<{ leadId: string; id: string; title: string; dueAt: string | null; leadName: string | null }>(
      `select distinct on ("leadId") "leadId", id, title, "dueAt", (select l.name from "Lead" l where l.id = "Task"."leadId") as "leadName" from "Task"
       where "tenantId" ${user.tenantId ? "= $2" : "is null"} and "leadId" = any($1::text[])
         and coalesce(upper(status), '') not in ('COMPLETED', 'DONE', 'CANCELLED')
         ${taskScope.map((clause) => `and ${clause}`).join(" ")}
       order by "leadId", "dueAt" asc nulls last, "createdAt" asc`,
      taskValues,
    ),
    canUseModule(user as any, "tasks", "read") && user.tenantId
      ? query<{ id: string; state: string }>(`select id, ${NEXT_TASK_STATE_SQL} as state from "Lead" where "tenantId" = $2 and id = any($1::text[])`, [ids, user.tenantId])
      : Promise.resolve([]),
  ]);
  return {
    owners: new Map((owners ?? []).map((owner) => [owner.id, personName(owner, "")])),
    lastActivity: new Map((activities ?? []).map((row) => [row.leadId, row.at])),
    nextTask: new Map((tasks ?? []).map((row) => [row.leadId, { id: row.id, title: hideLeadInText(user, row.title, row.leadName), dueAt: row.dueAt }])),
    nextTaskState: new Map((taskStates ?? []).map((row) => [row.id, row.state])),
  };
}

export async function listLeadsForTenant(
  user: TenantUser,
  page: number,
  limit: number,
  filters: LeadFilterInput[] | null = null,
  options: LeadListOptions = {},
) {
  const currentPage = Math.max(1, Number.isFinite(page) ? page : 1);
  // WP09 (F11): raised from 200 to 1000 -- inbuilt-reports.ts calls this with limit=1000 in
  // ~10 different reports, expecting up to that many rows for in-memory aggregation/analysis;
  // the old 200 cap silently truncated every one of those reports to a fifth of what they asked
  // for, with no indication anything was incomplete. 1000 is still not a durable fix at real
  // tenant scale (a tenant with >1000 matching leads still gets a silently-partial report) --
  // see 25_AUDIT_REMEDIATION_PLAN.md WP09 for why the real fix (per-report SQL aggregation) is
  // tracked as a separate, larger follow-up rather than done in this pass.
  const currentLimit = Math.min(1000, Math.max(1, Number.isFinite(limit) ? limit : 10));
  const offset = (currentPage - 1) * currentLimit;
  // "Current user/team tokens" (gap checklist's universal advanced filter drawer sub-item) --
  // "@myteam" needs a DB lookup, so it's resolved here, once, before the synchronous
  // buildLeadWhere runs, rather than making buildLeadWhere itself async (which would ripple
  // into its several other no-filter call sites below).
  const where = appendWhere(applyLeadSearch(await leadListWhere(user, filters, options.strictFilters), options.search, user), options.extraWhere);

  const [countRow, data] = await Promise.all([
    queryOne<{ count: number }>(`select count(*)::int as count from "Lead" ${where.sql}`, where.values),
    query<any>(
      `select ${LEAD_COLUMNS} from "Lead" ${where.sql} order by ${leadOrderBy(user, options.sort)} limit $${where.values.length + 1} offset $${where.values.length + 2}`,
      where.values.concat([currentLimit, offset]),
    ),
  ]);
  const [scoreMap, nbaCountMap, details, customFields] = await Promise.all([
    getPredictiveScoreMap(user.tenantId, data.map((lead) => lead.id)),
    getPendingNbaCountMap(user.tenantId, data.map((lead) => lead.id)),
    getLeadRowDetails(user, data),
    customFieldsByRecord(user.tenantId, "LEAD", data.map((lead) => lead.id)),
  ]);

  return {
    data: data.map((lead) => ({
      ...formatLead(user, { ...lead, ...(customFields.get(lead.id) ?? {}) }, scoreMap.get(lead.id) ?? null, nbaCountMap.get(lead.id) ?? 0),
      ownerName: lead.ownerId && !isFieldHidden(user, "leads", "ownerId") ? details.owners.get(lead.ownerId) ?? null : null,
      lastActivityAt: details.lastActivity.get(lead.id) ?? null,
      nextTask: details.nextTask.get(lead.id) ?? null,
      nextTaskState: details.nextTaskState.get(lead.id) ?? null,
    })),
    meta: {
      total: countRow?.count ?? 0,
      page: currentPage,
      last_page: Math.max(1, Math.ceil((countRow?.count ?? 0) / currentLimit)),
      limit: currentLimit,
      // WP09 (F11): `data` never has more rows than `currentLimit` even when more match --
      // `isComplete` says whether THIS response's `data` array genuinely IS every matching
      // record (only true on page 1 when the real total fits within one page), so a caller doing
      // in-memory aggregation over `.data` alone (as several inbuilt reports do) can tell a
      // capped/partial fetch apart from a genuinely complete one instead of silently treating
      // both the same way.
      isComplete: currentPage === 1 && (countRow?.count ?? 0) <= currentLimit,
    },
  };
}

// Gap checklist Module 17, item 25 (embedded analytics surfaces: "view-level count chips").
// A cheap, dedicated aggregate query -- reuses the exact same tenant/ownership scoping
// (`buildLeadWhere`) every other Lead read path uses, so the counts a viewer sees always match
// what they're actually allowed to see, not a raw tenant-wide count.
export async function getLeadStatusCountsForTenant(user: TenantUser) {
  const where = buildLeadWhere(user, null);
  return query<{ status: string; count: number }>(`select crm_lead_status_key(status) as status, count(*)::int as count from "Lead" ${where.sql} group by 1`, where.values);
}

// WP09 (F11): real SQL aggregation for `getPeriodComparisonReportForTenant` in inbuilt-reports.ts.
// The report previously fetched up to 1000 leads tenant-wide (most-recent-first) and filtered by
// date range in JS -- silently wrong for a tenant whose "this period"/"last period" window's real
// leads fall outside whatever happens to be in the top 1000 by createdAt (e.g. any tenant with
// >1000 total leads comparing a period other than "right now"). This runs one `count(*) filter
// (where ...)` query per range directly against the full matching set (same `buildLeadWhere`
// tenant/scope/soft-merge filtering every other Lead read path uses), so both counts are exact
// regardless of how many leads the tenant has in total.
export async function getLeadPeriodCountsForTenant(
  user: TenantUser,
  currentRange: { start: Date; end: Date },
  previousRange: { start: Date; end: Date },
) {
  const where = buildLeadWhere(user, null);
  const base = where.values.length;
  const values = where.values.concat([
    currentRange.start.toISOString(),
    currentRange.end.toISOString(),
    previousRange.start.toISOString(),
    previousRange.end.toISOString(),
  ]);
  const row = await queryOne<{ current: number; previous: number }>(
    `select
       count(*) filter (where "createdAt" >= $${base + 1}::timestamptz and "createdAt" < $${base + 2}::timestamptz)::int as current,
       count(*) filter (where "createdAt" >= $${base + 3}::timestamptz and "createdAt" < $${base + 4}::timestamptz)::int as previous
     from "Lead" ${where.sql}`,
    values,
  );
  return { current: row?.current ?? 0, previous: row?.previous ?? 0 };
}

export const LEAD_CREATE_IDEMPOTENCY_SOURCE = "LEAD_CREATE";

export function hashIdempotentRequestBody(payload: Record<string, unknown>) {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

// WP08 (F13): lead creation's atomic core + idempotency + after-commit side effects.
//
// Atomic core (one transaction): insert the lead, write its mandatory audit row, write durable
// WebhookOutbox rows for any active subscription, and (when an idempotency key was supplied)
// record the replay row -- all committed together or none at all. Previously each of these was a
// separately-fallible `await` after the lead already existed: a crash/error between them could
// leave a lead with no audit trail, or an audit trail with no webhook delivery ever enqueued
// (silently, since the old call sites swallowed the enqueue error).
//
// After commit (best-effort, never rolls back an already-committed lead): distribution
// (assignment), automations, the marketplace app event bus, NBA refresh, and report-rollup
// invalidation. These are the "expensive downstream work" the audit's fix asks to move out of
// the atomic core -- an ML/automation/marketplace outage must not turn a committed lead into an
// unexplained 500. This also settles the audit's own explicit question of which assignment
// invariant must hold: ownership is NOT required to exist the instant a lead is created --
// `distributeRecord` already runs its own separate transaction and is safe to fail/retry-later
// without the lead itself being invalid; a lead created while distribution is down simply stays
// unassigned (ownerId null) until the next successful distribution run for that record, rather
// than blocking creation on it.
// New enquiries from a voice bot's chosen lead sources get a bot call within about a minute
// (voice bot plan wave F). Never fails the lead's creation.
export async function queueEnquiryCall(tenantId: string, lead: { id: string; source?: unknown }) {
  // For a lead an AI app made, the call waits for a person before anything is queued (SVC-10).
  const { holdEnquiryCall } = await import("@/lib/server/mcp/held-contact");
  if (await holdEnquiryCall(tenantId, lead)) return;
  const { queueEnquiryVoiceBotCall } = await import("@/lib/server/voice-bot-calls");
  // After an entry without a code it counts against the day's number, and above that it waits for an admin (ATK-03).
  const { countedEnquiryCall } = await import("@/lib/server/entry-held");
  await countedEnquiryCall(tenantId, lead, () => queueEnquiryVoiceBotCall(tenantId, lead)).catch((error) => console.warn("Voice bot enquiry call not queued", redactForLog(error instanceof Error ? error.message : error)));
}

// What follows the creation of any lead, once it is committed (forms, the app, the API and
// imports used to differ here). Assignment is not part of it: the caller assigns first (or, for
// a public form, inside its own transaction) and passes the lead with its owner. Never throws.
export async function runLeadCreatedAfterCommit(user: TenantUser, lead: Record<string, any> & { id: string }, options: { enquiryCall: boolean }) {
  await runAutomationsForEvent(user, "LEAD_CREATED", "LEAD", lead.id, lead).catch(() => undefined);
  // A first call rule goes first (docs/crm/FIRST_CONTACT_PLAN.md); the student isn't called twice.
  const { startFirstCall, startOf } = await import("@/lib/server/first-call/start");
  const calledFirst = await startFirstCall(user.tenantId, { start: startOf(user), leadId: lead.id });
  if (!calledFirst && options.enquiryCall && user.tenantId) await queueEnquiryCall(user.tenantId, lead);
  await enqueueAppEvent(user.tenantId, "LEAD_CREATED", lead).catch(() => undefined);
  await refreshNextBestActionsForRecord(user, "LEAD", lead.id).catch(() => undefined);
  await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
}

// `options.contactFlags` (P3 WP-3M): do-not-contact flags that arrived with the lead (import, API, website
// push), already validated and permission-mapped by the caller; written in the same transaction, after the
// suppressed-address rule (src/lib/server/contact-flag-intake.ts). Without it the flags start false.
export async function createLeadForTenant(user: TenantUser, payload: Record<string, unknown>, idempotencyKey?: string | null, unit?: CreateUnitOfWork, options: LeadWriteOptions = {}) {
  const requestHash = idempotencyKey ? hashIdempotentRequestBody(payload) : null;

  // Checked before any other work (including getObjectId) -- a cache hit should be as cheap as
  // possible, not pay for a lookup/insert this request will just discard the result of.
  if (idempotencyKey && user.tenantId) {
    const existing = await queryOne<{ requestHash: string; responseSnapshot: any }>(
      `select "requestHash", "responseSnapshot" from "RequestIdempotencyKey" where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3`,
      [user.tenantId, LEAD_CREATE_IDEMPOTENCY_SOURCE, idempotencyKey],
    );
    if (existing) {
      if (existing.requestHash !== requestHash) throw new Error("IDEMPOTENCY_KEY_CONFLICT");
      return maskLead(user, existing.responseSnapshot);
    }
  }

  // INT-14: here, where every new lead passes. After the key above, which goes by what was sent.
  payload = checkLeadValues({ ...payload, name: payload.name ?? null });
  const objectId = await getObjectId(user, unit?.tx);
  const phone = await tenantPhoneColumns(user.tenantId, payload.phone, unit?.tx);
  const now = new Date().toISOString();
  const id = randomUUID();
  // The tenant's first Open status when none is given (was a fixed "NEW").
  const status = await resolveLeadStatusForWrite(user.tenantId, payload.status, null, unit?.tx);
  const givenOwner = options.creatorOwns ? user.id : options.ownerId ?? null;

  const insertLeadAndReplayRow = async () => {
    const write = async (client: Queryable) => {
      // The phone as it is stored (E.164), so a phone rule gives the same score here as on the next
      // save and on "Recompute all", which both read the stored value. (It scored the typed text.)
      const score = ruleScoreForLead(await loadActiveLeadScoringRules(user.tenantId, client), {
        name: payload.name, email: payload.email, phone: phone.phone, company: payload.company, source: payload.source, status,
      });
      const lead = await queryOne<any>(
        `insert into "Lead" (id, name, email, phone, "phoneCountryCode", "phoneNational", company, source, status, "tenantId", "createdBy", "objectId", score, tags, "createdAt", "updatedAt", "ownerId")
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15, $16)
         returning ${LEAD_COLUMNS}`,
        [
          id,
          payload.name,
          payload.email || null,
          phone.phone,
          phone.phoneCountryCode,
          phone.phoneNational,
          payload.company || null,
          payload.source || null,
          status,
          user.tenantId,
          user.id,
          objectId,
          score,
          [],
          now,
          givenOwner,
        ],
        client,
      );
      if (!lead) throw new Error("LEAD_INSERT_FAILED");
      // Owner decision Q3 (14 Dec 2026): a lead created or imported with a suppressed address (on the
      // suppression list, or unsubscribed through a preference link) starts with Do not Email.
      const suppressedAddressFlagged = !!(user.tenantId && lead.email && (await applySuppressedAddressToLead(client, user.tenantId, id, lead.email)));
      if (suppressedAddressFlagged) lead.doNotEmail = true;
      if (user.tenantId && options.contactFlags) {
        const intake = await applyFlagIntakeToLead(client, user.tenantId, id, options.contactFlags, { suppressedAddressFlagged });
        if (intake) Object.assign(lead, intake.flags);
      }
      if (user.tenantId) await saveCustomFieldValues(user.tenantId, "LEAD", id, null, leadCustomFieldInput(user, payload), client, { rules: fieldRuleModeFor(user, "leads") });
      const leadWithFields = await withLeadCustomFields(user.tenantId, lead, client);
      // Raw (unmasked) shape for audit/distribution/automations/webhooks/NBA -- see the comment
      // on updateLeadForTenant's equivalent rawUpdated: masking is a response-to-the-acting-user
      // policy, not a property of the record itself, so internal system consumers always get the
      // real values regardless of what this particular caller's permission template hides.
      const rawLead = { ...leadWithFields, assignedUserId: lead.ownerId ?? null, predictiveScore: null, pendingNbaCount: 0 };
      await createAuditLog(user, "CREATE", "LEAD", rawLead.id, null, rawLead, null, client);
      await enqueueWebhookEvent(user.tenantId, "LEAD_CREATED", rawLead, client);

      if (idempotencyKey && user.tenantId) {
        const masked = maskLead(user, rawLead);
        await execute(
          `insert into "RequestIdempotencyKey" (id, "tenantId", source, "idempotencyKey", "requestHash", "entityType", "entityId", "responseSnapshot", "createdAt")
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [randomUUID(), user.tenantId, LEAD_CREATE_IDEMPOTENCY_SOURCE, idempotencyKey, requestHash, "LEAD", rawLead.id, masked, now],
          client,
        );
      }
      return rawLead;
    };
    return unit ? write(unit.tx) : withTransaction(user as any, write);
  };

  let raw: any;
  try {
    raw = await insertLeadAndReplayRow();
  } catch (error) {
    // A concurrent request under the SAME idempotency key can race this one to the unique
    // index -- the loser here isn't a real failure, it means the winner already produced the
    // canonical result, so replay it instead of surfacing a spurious 500.
    const pgError = error as { code?: string };
    if (idempotencyKey && user.tenantId && (pgError.code === "23505" || (error instanceof Error && error.message.startsWith("DUPLICATE_RULE_BLOCK:")))) {
      const existing = await queryOne<{ requestHash: string; responseSnapshot: any }>(
        `select "requestHash", "responseSnapshot" from "RequestIdempotencyKey" where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3`,
        [user.tenantId, LEAD_CREATE_IDEMPOTENCY_SOURCE, idempotencyKey],
      );
      if (existing) {
        if (existing.requestHash !== requestHash) throw new Error("IDEMPOTENCY_KEY_CONFLICT");
        return maskLead(user, existing.responseSnapshot);
      }
    }
    throw error;
  }

  const complete = async () => {
    // It has its owner already (creatorOwns, ownerId): assignment rules don't run for it.
    const distribution = givenOwner ? null : await distributeRecord(user, "LEAD", raw.id, raw, undefined, { unlessTaken: true }).catch(() => null);
    const rawWithOwner = distribution?.assignedUserId ? { ...raw, ownerId: distribution.assignedUserId, assignedUserId: distribution.assignedUserId } : raw;
    await runLeadCreatedAfterCommit(user, rawWithOwner, { enquiryCall: !user.bulkCreate });
    return maskLead(user, rawWithOwner);
  };
  if (unit) { unit.afterCommit.push(complete); return maskLead(user, raw); }
  return complete();
}

// Raw (unmasked) lead fetch, shared by getLeadForTenant (which masks before returning to the
// caller) and updateLeadForTenant (which needs the TRUE current values as its merge baseline --
// using the masked version there would silently overwrite a "hidden" field's real value with
// null on every update that doesn't explicitly touch it, since a masked field always reads as
// null regardless of what's actually stored).
async function fetchRawLead(user: TenantUser, id: string, client?: Queryable) {
  const where = buildLeadWhere(user, null);
  const values = where.values.concat([id]);
  const lead = await queryOne<any>(`select ${LEAD_COLUMNS} from "Lead" ${where.sql} and id = $${values.length} limit 1`, values, client);
  if (!lead) return null;
  const scoreMap = await getPredictiveScoreMap(user.tenantId, [lead.id], client);
  const withFields = await withLeadCustomFields(user.tenantId, lead, client);
  return { ...withFields, assignedUserId: lead.ownerId ?? null, predictiveScore: scoreMap.get(lead.id) ?? null, pendingNbaCount: 0 };
}

/** The lead as this caller may see it, inside a transaction that may have just changed it (lib/server/capture). */
export async function getLeadForCapture(user: TenantUser, id: string, client: Queryable) {
  const raw = await fetchRawLead(user, id, client);
  return raw ? maskLead(user, raw) : null;
}

export async function getLeadForTenant(user: TenantUser, id: string) {
  const raw = await fetchRawLead(user, id);
  if (!raw) return null;
  // Owner name and last activity for the record header and summary (UI/UX plan §10.5).
  const details = await getLeadRowDetails(user, [raw]);
  return {
    ...maskLead(user, raw),
    ownerName: raw.ownerId && !isFieldHidden(user, "leads", "ownerId") ? details.owners.get(raw.ownerId) ?? null : null,
    lastActivityAt: details.lastActivity.get(raw.id) ?? null,
  };
}

// The number click-to-call dials when the browser sends only the record (hidden phone numbers,
// 16 Dec 2026): the stored phone of a lead this user can open (same record scope as every read),
// never returned to the browser. Null when there is none or it still needs review.
export async function getLeadDialNumberForTenant(user: TenantUser, id: string): Promise<string | null> {
  const raw = await fetchRawLead(user, id);
  if (!raw || raw.phoneReviewReason) return null;
  return raw.phone ? String(raw.phone) : null;
}

/**
 * A record's new owner has to be a person of the same workspace who is active (audit Jan 2027, AUTHZ-04: an
 * update wrote any user id it was sent, so a lead could be parked on a deactivated account or on a user of
 * another workspace). Refused with a sentence for the person, beside the Owner field (400 at the address).
 */
export async function assertOwnerOfWorkspace(tenantId: string | null | undefined, ownerId: unknown, client?: Queryable) {
  const found = typeof ownerId === "string"
    ? await queryOne(`select id from "User" where id = $1 and "tenantId" is not distinct from $2 and status = 'ACTIVE' and "deletedAt" is null`, [ownerId, tenantId ?? null], client)
    : null;
  if (!found) {
    const message = "Choose an active person of this workspace as the owner.";
    throw new FieldRuleError({ ownerId: message }, message);
  }
}

// `options.contactFlags` (P3 WP-3M): flags sent with the update; only ever turned ON here (see
// contact-flag-intake.ts). The generic payload's flag keys are still ignored.
// `unit`: inside the caller's transaction; what follows the save runs from `unit.afterCommit`.
export async function updateLeadForTenant(user: TenantUser, id: string, payload: Record<string, unknown>, options: LeadWriteOptions = {}, unit?: CreateUnitOfWork) {
  const existing = await fetchRawLead(user, id, unit?.tx);
  if (!existing) return null;

  // F03 fix: a field this user's permission template marks "readonly" or "hidden" is dropped
  // from the payload before it can influence the update -- silently, the same way a disabled
  // form field would never be submitted in the first place.
  const { sanitized } = sanitizeWritePayload(user, "leads", payload);
  // A number in the name or company that this person sees as "[number hidden]" stays when they save the form.
  for (const field of ["name", "company"] as const) {
    if (typeof sanitized[field] === "string") sanitized[field] = restoreContactsInText(user, existing[field], sanitized[field] as string);
  }
  // INT-14: what changes is checked; what the lead already holds may be sent back as it is.
  if (!options.asItWas) Object.assign(sanitized, checkLeadValues(sanitized, existing));

  // A new owner is checked before anything is written; the owner the lead already has may stay.
  if (sanitized.ownerId && sanitized.ownerId !== existing.ownerId) await assertOwnerOfWorkspace(user.tenantId, sanitized.ownerId, unit?.tx);

  // Validated before the transaction starts, so an invalid phone is refused without a lock.
  const phoneChange = sanitized.phone !== undefined ? await tenantPhoneColumns(user.tenantId, sanitized.phone, unit?.tx) : null;
  // Tenant-configurable statuses (UI/UX plan decision 6): stored as the status key; an unknown
  // status is refused (LEAD_STATUS_UNKNOWN) unless it is the lead's current one.
  const status = sanitized.status !== undefined
    ? await resolveLeadStatusForWrite(user.tenantId, sanitized.status, existing.status, unit?.tx)
    : undefined;

  // Only the fields this request sends are written, so a concurrent edit to another field is
  // never overwritten with a stale value. If two people change the same field, the later save wins.
  const patch: Array<[string, unknown]> = [];
  if (sanitized.name !== undefined) patch.push(["name", sanitized.name]);
  if (sanitized.email !== undefined) patch.push(["email", sanitized.email || null]);
  if (phoneChange) {
    patch.push(["phone", phoneChange.phone || null]);
    patch.push(['"phoneCountryCode"', phoneChange.phoneCountryCode]);
    patch.push(['"phoneNational"', phoneChange.phoneNational]);
    patch.push(['"phoneReviewReason"', null]);
  }
  if (sanitized.company !== undefined) patch.push(["company", sanitized.company || null]);
  if (sanitized.source !== undefined) patch.push(["source", sanitized.source || null]);
  if (status) patch.push(["status", status]);
  if (sanitized.ownerId !== undefined) patch.push(['"ownerId"', sanitized.ownerId || null]);

  // WP08 (F13): atomic core -- the update, its mandatory audit row, and durable WebhookOutbox
  // rows commit together or none do (same reasoning as createLeadForTenant's atomic core above).
  const write = async (client: Queryable) => {
    // The row as it is now, locked until commit: the audit diff compares against this, not
    // against the read above.
    const where = buildLeadWhere(user, null);
    const lockValues = where.values.concat([id]);
    const locked = await queryOne<any>(`select ${LEAD_COLUMNS} from "Lead" ${where.sql} and id = $${lockValues.length} for update`, lockValues, client);
    if (!locked) return null;
    // Rule score from the values the row will have after this save.
    const nextValues: Record<string, unknown> = { ...locked };
    for (const [column, value] of patch) nextValues[column.replace(/"/g, "")] = value;
    const ruleScore = ruleScoreForLead(await loadActiveLeadScoringRules(user.tenantId, client), nextValues);
    const writes = Number(locked.score) !== ruleScore ? [...patch, ["score", ruleScore] as [string, unknown]] : patch;
    const before = { ...(await withLeadCustomFields(user.tenantId, locked, client)), assignedUserId: locked.ownerId ?? null, predictiveScore: existing.predictiveScore, pendingNbaCount: existing.pendingNbaCount };

    const values: unknown[] = [];
    const sets = writes.map(([column, value]) => {
      values.push(value);
      return `${column} = $${values.length}`;
    });
    values.push(new Date().toISOString());
    sets.push(`"updatedAt" = $${values.length}`);
    values.push(id);
    const idParam = values.length;
    let tenantSql = '"tenantId" is null';
    if (user.tenantId) {
      values.push(user.tenantId);
      tenantSql = `"tenantId" = $${values.length}`;
    }
    const lead = await queryOne<any>(
      `update "Lead" set ${sets.join(", ")} where ${tenantSql} and id = $${idParam} returning ${LEAD_COLUMNS}`,
      values,
      client,
    );
    if (!lead) return null;
    // A new email that is on the suppression list gets Do not Email too (owner decision Q3).
    const suppressedAddressFlagged = !!(user.tenantId && sanitized.email !== undefined && lead.email && lead.email !== locked.email
        && (await applySuppressedAddressToLead(client, user.tenantId, id, lead.email)));
    if (suppressedAddressFlagged) lead.doNotEmail = true;
    if (user.tenantId && options.contactFlags) {
      const intake = await applyFlagIntakeToLead(client, user.tenantId, id, options.contactFlags, { suppressedAddressFlagged });
      if (intake) Object.assign(lead, intake.flags);
    }
    if (user.tenantId) await saveCustomFieldValues(user.tenantId, "LEAD", id, null, leadCustomFieldInput(user, payload), client, { rules: fieldRuleModeFor(user, "leads", null, { holdPairs: options.holdPairs }) });
    const leadWithFields = await withLeadCustomFields(user.tenantId, lead, client);
    // Raw (unmasked) shape for the audit trail and internal system consumers (automations,
    // webhooks, marketplace events, NBA refresh) -- masking is a policy for what the ACTING
    // user's own API response shows, not for what the record actually contains internally.
    const updated = { ...leadWithFields, assignedUserId: lead.ownerId ?? null, predictiveScore: existing.predictiveScore, pendingNbaCount: existing.pendingNbaCount };
    const diff = fieldDiff(before, updated);
    await createAuditLog(user, "UPDATE", "LEAD", updated.id, before, updated, Object.keys(diff).length ? diff : null, client);
    if (!options.quiet) await enqueueWebhookEvent(user.tenantId, "LEAD_UPDATED", updated, client);
    return updated;
  };
  const rawUpdated = unit ? await write(unit.tx) : await withTransaction(user as any, write);
  if (!rawUpdated) return null;
  const complete = async () => {
    if (rawUpdated.status !== existing.status) await noticeAdResult(user.tenantId, "LEAD", rawUpdated.id);
    if (!options.quiet) {
      await runAutomationsForEvent(user, "LEAD_UPDATED", "LEAD", rawUpdated.id, rawUpdated).catch(() => undefined);
      await enqueueAppEvent(user.tenantId, "LEAD_UPDATED", rawUpdated).catch(() => undefined);
    }
    await refreshNextBestActionsForRecord(user, "LEAD", rawUpdated.id);
    await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
  };
  if (unit) unit.afterCommit.push(complete); else await complete();
  return maskLead(user, rawUpdated);
}

// "Select all N matching" (UI/UX plan B8): the ids of every record the list would show for these
// filters, under the same record access, so a bulk action changes exactly what the count said.
// At most `cap` ids; `truncated` says more match, and callers refuse rather than act on part.
export async function listLeadIdsForTenant(user: TenantUser, filters: LeadFilterInput[] | LeadFilterInput | null, cap = 5000, search?: string | null) {
  const where = applyLeadSearch(await leadListWhere(user, filters), search, user);
  const rows = await query<{ id: string }>(
    `select id from "Lead" ${where.sql} order by "createdAt" desc, id desc limit $${where.values.length + 1}`,
    where.values.concat([cap + 1]),
  );
  return { ids: rows.slice(0, cap).map((row) => row.id), truncated: rows.length > cap, cap };
}

// To the recycle bin, with its tasks and notes (admins can restore for 30 days). A lead that opportunities
// still hang on stays, and so does one this person can't see; the rest are deleted.
export async function deleteLeadsForTenant(user: TenantUser, ids: string[]): Promise<{ deleted: number; failed: Array<{ id: string; reason: string }> }> {
  ids = [...new Set(ids)];
  if (!ids.length) return { deleted: 0, failed: [] };
  const where = buildLeadWhere(user, null);
  const values = where.values.concat([ids]);
  const result = await withTransaction(user as any, async (tx) => {
    const { rows } = await tx.query<any>(`select id, name, company, status, "ownerId" from "Lead" ${where.sql} and id = any($${values.length}::text[]) order by id for update`, values);
    const held = await heldRecords(tx, "LEAD", rows.map((row: any) => row.id));
    const free = rows.filter((row: any) => !held.has(row.id));
    await moveToRecycleBin(tx, user, "LEAD", free.map((row: any) => row.id));
    await writeDeleteAuditRows(user, "LEAD", free.map(({ id, ...before }: any) => ({ entityId: id, before })), tx);
    const seen = new Set(rows.map((row: any) => row.id));
    return { deleted: free.length, failed: [...[...held].map(([id, reason]) => ({ id, reason })), ...ids.filter((id) => !seen.has(id)).map((id) => ({ id, reason: "Not found" }))] };
  });
  if (result.deleted) await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
  return result;
}

// Which of these lead ids this user may see: the same conditions as the leads list (workspace,
// not merged away, record scope). Used where ids arrive from elsewhere, e.g. list membership.
// Campaign and journey audiences (§8 #24: they were cut off at 500, 1,000 or 5,000 leads without
// saying so). Every matching lead, in id order, a batch at a time: keyset paging, so a long send
// neither skips nor repeats leads. Same record access and filters as the leads list;
// `staticListId` limits it to that list's members.
export type LeadAudienceQuery = { filters?: LeadFilterInput[] | null; strictFilters?: boolean; staticListId?: string | null };

export async function leadAudienceWhere(user: TenantUser, input: LeadAudienceQuery) {
  const where = await leadListWhere(user, input.filters ?? null, input.strictFilters);
  if (!input.staticListId) return where;
  const values = [...where.values, String(input.staticListId)];
  const listParam = values.length;
  const tenantSql = user.tenantId ? `m."tenantId" = "Lead"."tenantId"` : `m."tenantId" is null`;
  const member = `exists (select 1 from "LeadListMember" m where m."listId"::text = $${listParam} and ${tenantSql} and m."leadId" = "Lead".id)`;
  return { sql: where.sql ? `${where.sql} and ${member}` : `where ${member}`, values };
}

export async function countLeadAudienceForTenant(user: TenantUser, input: LeadAudienceQuery) {
  const where = await leadAudienceWhere(user, input);
  const row = await queryOne<{ count: number }>(`select count(*)::int as count from "Lead" ${where.sql}`, where.values);
  return row?.count ?? 0;
}

export async function listLeadAudiencePageForTenant(user: TenantUser, input: LeadAudienceQuery, afterId: string | null, limit: number) {
  const where = await leadAudienceWhere(user, input);
  const values = [...where.values];
  let sql = where.sql;
  if (afterId) {
    values.push(String(afterId));
    sql = `${sql ? `${sql} and` : "where"} id > $${values.length}`;
  }
  values.push(Math.min(1000, Math.max(1, Math.trunc(limit) || 200)));
  return query<any>(`select ${LEAD_COLUMNS} from "Lead" ${sql} order by id limit $${values.length}`, values);
}

export async function filterVisibleLeadIds(user: TenantUser, leadIds: string[], client?: Parameters<typeof query>[2]): Promise<Set<string>> {
  const unique = [...new Set(leadIds.map(String))];
  if (!unique.length || !user.tenantId) return new Set();
  const clauses = ['"tenantId" = $1', '"mergedIntoId" is null', 'id::text = any($2::text[])'];
  const values: unknown[] = [user.tenantId, unique];
  applyRecordScopeClause(clauses, values, user, "LEAD", 1);
  const rows = await query<{ id: string }>(`select id from "Lead" where ${clauses.join(" and ")}`, values, client);
  return new Set(rows.map((row) => String(row.id)));
}
