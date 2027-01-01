import { createObjectDefinition } from "@/lib/repositories/object-definitions";
import { redactForLog } from "@/lib/log-redaction";
import { campaignTags, campaignWords, cleanUtmParams } from "@/lib/form-utm";
import { loadActiveLeadScoringRules, refreshLeadRuleScore, ruleScoreForLead } from "@/lib/server/lead-rule-score";
import { startFirstCall, startOf } from "@/lib/server/first-call/start";
import { normalizeFormRedirectUrl, safeFormRedirectUrl } from "@/lib/forms/redirect-url";
import { csvQuotedCell } from "@/lib/csv-safe";
import { visitDevice, visitedFrom, type VisitDevice } from "@/lib/forms/submission-visit";
import { canManageForms } from "@/lib/forms/form-permissions";
import { FORM_HONEYPOT_FIELD, formAnswersOnly, splitFormPayloadByModule } from "@/lib/forms/form-answers";
import { formAnswersNotAbout, type FormAnswersOnRecord } from "@/lib/forms/record-questions";
import { loadCustomFieldValues, saveCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { formAnswerRuleErrors, publicFormDependentChoices } from "@/lib/server/field-rules";
import { formQuestionsNotNeeded, type FormDependentChoices } from "@/lib/forms/dependent-choices";
import { randomBytes, randomUUID } from "crypto";
import { getTenantPhoneCountry, strictPhoneCheck, tenantPhoneColumns } from "@/lib/server/phone";
import { checkFormValues, formAnswersByFieldId, formFieldOptions, formFieldsPatternProblem, formVisibility, FormValidationError, type FormLayout } from "@/lib/forms/form-schema";
import { execute, jsonbParam, query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { runLeadCreatedAfterCommit } from "@/lib/repositories/leads-postgres";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { enqueueWebhookEvent } from "@/lib/server/webhook-outbox";
import { enqueueAppEvent } from "@/lib/server/marketplace-events";
import { withTransaction } from "@/lib/db/transaction";
import { teamIdsOfUser } from "@/lib/server/team-lists";
import { bestEffort } from "@/lib/db/transaction-safety";
import { formatExportDateValue, getTenantTimeZone, momentOfAnswer } from "@/lib/server/date-format";
import { connectionOf } from "@/lib/server/client-ip";
import { checkRateLimit, peekRateLimit, type RateLimitOptions } from "@/lib/server/rate-limit";
import { countEntry, isFlooded, type EntryPlace } from "@/lib/server/entry-flood";
import { codeCheckProblem, hourlyLimitProblem, readCodeCheck, readHourlyLimit } from "@/lib/forms/code-check";
import { codesOfForm, provenAnswers, sendFormCode, waysForForm } from "@/lib/server/form-codes";
import { earlierEntry, formPress, keepEntryAnswer, oneEntryAtATime, type FormPress } from "@/lib/server/form-repeat";
import { codeNeeded, codeNotNeeded, givenCode } from "@/lib/server/visitor-codes/entry";
import { spendVisitorProof, type Proof } from "@/lib/server/visitor-codes/engine";
import { readyWays } from "@/lib/server/visitor-codes/ready";
import type { PublicEntry } from "@/lib/public-entry";
import { UserError } from "@/lib/user-error";
import { runAutomationsForEvent } from "@/lib/repositories/automations-postgres";
import { distributeRecord } from "@/lib/server/distribution-engine";
import { assertFeatureEnabled, isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { recordAttributionTouch } from "@/lib/server/marketing-journeys";
import { leadStatusKey, resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";
import { duplicateFieldSql, duplicateRuleKey, formLeadIdentity } from "@/lib/lead-identity";
import { newFields } from "@/lib/capture/rules";
import type { CaptureSettings } from "@/lib/capture/settings";
import { captureOpportunity, findLead, followUpRepeat, lockPerson, recordCapture, updateKnownLead, type CaptureActor, type CaptureOrigin, type LeadCapture, type OpportunityCapture } from "@/lib/server/capture/capture";
import { cleanLead } from "@/lib/server/capture/incoming";
import { loadCaptureSettings } from "@/lib/server/capture/settings";
import { tidySentLead } from "@/lib/record-input";
import { writeAuditRow } from "@/lib/server/audit-write";
import { entryMark, entryOriginOf, withEntryOrigin } from "@/lib/server/entry-origin";
import type { ChangeSource } from "@/lib/change-source";
import { isFieldHidden, maskFormAnswers, maskLinkedLead } from "@/lib/server/record-privacy";
import { linkedRecordScope, seesOnlySomeRecords } from "@/lib/server/linked-record-scope";
import { andWhere } from "@/lib/server/report-scope";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isPlatformAdmin?: boolean;
  isTenantAdmin?: boolean;
  isPartner?: boolean;
};

const FORM_COLUMNS = 'id, name, description, fields, config, "isActive", "submitButtonText", "successMessage", "redirectUrl", "spamProtection", "rateLimit", "duplicateAction", "defaultOwnerId", theme, "createdAt", "updatedAt", "deletedAt", draft, "draftUpdatedAt", "publishedVersion", "publishedAt", "createdBy"';

// Every form write is admin-only. Runs before the form is read, so a non-admin learns nothing
// about it. Reads are not gated here.
function assertFormAdmin(user: TenantUser) {
  if (!canManageForms(user)) throw new Error("FORM_ADMIN_ONLY");
}

// Archive model (decision 31): deleting a form archives it (deletedAt). Its public link stops
// working at once; it can be restored, with its submissions, for ARCHIVE_RETENTION_DAYS, and is
// then purged by the worker (purgeArchivedForms) together with its submissions.
export const FORM_ARCHIVE_RETENTION_DAYS = 30;

function tenantWhere(user: TenantUser, startIndex = 1) {
  return user.tenantId ? { sql: `"tenantId" = $${startIndex}`, values: [user.tenantId] } : { sql: '"tenantId" is null', values: [] };
}

function formatFormRecord(record: any, submissionCount = 0) {
  const persistedConfig = record.config && typeof record.config === "object" ? record.config : {};
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    slug: record.id,
    isActive: record.isActive,
    deletedAt: record.deletedAt ?? null,
    createdBy: record.createdBy ?? null,
    draft: record.draft ?? null,
    draftUpdatedAt: record.draftUpdatedAt ?? null,
    publishedVersion: Number(record.publishedVersion ?? 0),
    publishedAt: record.publishedAt ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    fields: Array.isArray(record.fields) ? record.fields : [],
    config: {
      fields: Array.isArray(record.fields) ? record.fields : [],
      successMessage: record.successMessage,
      redirectUrl: record.redirectUrl,
      submitButtonText: record.submitButtonText,
      spamProtection: record.spamProtection,
      rateLimit: record.rateLimit,
      duplicateAction: record.duplicateAction,
      theme: record.theme,
      customCss: "",
      ...persistedConfig,
      sourceModules: Array.isArray(persistedConfig.sourceModules) ? persistedConfig.sourceModules : ["lead"],
      layoutColumns: persistedConfig.layoutColumns ?? 2,
      placements: Array.isArray(persistedConfig.placements) ? persistedConfig.placements : [],
      visibilityMode: persistedConfig.visibilityMode ?? "ALL",
      visibleUserIds: Array.isArray(persistedConfig.visibleUserIds) ? persistedConfig.visibleUserIds : [],
      visibleTeamIds: Array.isArray(persistedConfig.visibleTeamIds) ? persistedConfig.visibleTeamIds : [],
      visibleSalesGroupIds: Array.isArray(persistedConfig.visibleSalesGroupIds) ? persistedConfig.visibleSalesGroupIds : [],
    },
    submitButtonText: record.submitButtonText,
    successMessage: record.successMessage,
    redirectUrl: record.redirectUrl,
    theme: record.theme,
    _count: { submissions: submissionCount },
  };
}

export async function getObjectId(user: TenantUser, objectName: string, client?: Queryable) {
  const tenant = tenantWhere(user, 2);
  const existing = await queryOne<{ id: string }>(
    `select id from "ObjectDefinition" where name = $1 and ${tenant.sql} limit 1`,
    [objectName, ...tenant.values],
    client,
  );
  if (existing?.id) return existing.id;

  const supportedObjects = new Map([
    ["lead", "Lead"],
    ["opportunity", "Opportunity"],
    ["activity", "Activity"],
    ["task", "Task"],
  ]);
  const label = supportedObjects.get(objectName);
  if (!label) throw new Error(`Missing object definition for ${objectName}`);

  return createObjectDefinition(user.tenantId, objectName, label, client);
}

// A public form submission has no real logged-in user, but `AuditLog.userId` (and
// `Activity.createdBy`) are NOT NULL columns with a foreign key to a real "User" row --
// there is no "public-form" user to attribute these writes to. Resolve the form's own
// (currently unused) `defaultOwnerId` column first, since it's the tenant admin's explicit
// choice of who should own form-originated activity; fall back to the tenant's oldest
// active user (same fallback query automations-postgres.ts already uses for its own
// synthetic-user case) so this only comes back null for a tenant with zero active users.
async function resolveFormActorId(tenantId: string, formRow: any, client?: Queryable): Promise<string | null> {
  if (typeof formRow?.defaultOwnerId === "string" && formRow.defaultOwnerId) return formRow.defaultOwnerId;
  const fallback = await queryOne<{ id: string }>(
    `select id from "User" where "tenantId" = $1 and status = 'ACTIVE' limit 1`,
    [tenantId],
    client,
  );
  return fallback?.id ?? null;
}

// Audit rows of a form submission: "userId" is the form's default owner / an active user
// (resolveFormActorId); metadata.source names the form.
async function createFormAuditLog(
  client: Queryable | undefined,
  row: { tenantId: string; actorId: string | null; action: string; entityType: string; entityId: string; before?: unknown; after: unknown; diff?: unknown; source: ChangeSource },
) {
  if (!row.actorId) return;
  // A public submission is never lost because its audit row failed; the savepoint keeps the
  // submission's transaction alive if it does.
  await bestEffort(client, "form_audit_log", (c) =>
    writeAuditRow({ id: row.actorId!, tenantId: row.tenantId, changeSource: row.source }, row, c),
  );
}

export async function insertReturning<T>(table: string, row: Record<string, unknown>, returning: string, client?: Queryable) {
  const columns = Object.keys(row);
  const values = columns.map((column) => row[column]);
  const inserted = await queryOne<T & Record<string, unknown>>(
    `insert into "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")}) returning ${returning}`,
    values,
    client,
  );
  if (!inserted) throw new Error(`${table.toUpperCase()}_INSERT_FAILED`);
  return inserted as T;
}

export async function updateReturning<T>(
  table: string,
  patch: Record<string, unknown>,
  whereSql: string,
  whereValues: unknown[],
  returning: string,
  client?: Queryable,
) {
  const columns = Object.keys(patch).filter((key) => patch[key] !== undefined);
  if (!columns.length) throw new Error(`${table.toUpperCase()}_EMPTY_UPDATE`);
  const values = columns.map((column) => patch[column]);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  const shiftedWhere = whereSql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + values.length}`);
  const updated = await queryOne<T & Record<string, unknown>>(
    `update "${table}" set ${assignments} ${shiftedWhere} returning ${returning}`,
    values.concat(whereValues),
    client,
  );
  if (!updated) throw new Error(`${table.toUpperCase()}_NOT_FOUND`);
  return updated as T;
}

export async function listFormsForTenant(user: TenantUser, options: { archived?: boolean } = {}) {
  const tenant = tenantWhere(user);
  const forms = await query<any>(
    `select ${FORM_COLUMNS} from "Form" where ${tenant.sql} and ${options.archived ? `"deletedAt" is not null` : `"deletedAt" is null`}
     order by ${options.archived ? `"deletedAt" desc` : `"createdAt" desc`}`,
    tenant.values,
  );
  const formIds = forms.map((form) => form.id);
  const counts = new Map<string, number>();
  if (formIds.length > 0) {
    const values: unknown[] = [...tenant.values, formIds];
    const scope = andWhere(values, linkedRecordScope(user as any, "item"));
    const submissions = await query<any>(
      `select item."formId", count(*)::int as count from "FormSubmission" item where item.${tenant.sql} and item."formId" = any($${tenant.values.length + 1}::text[])${scope} group by item."formId"`,
      values,
    );
    for (const item of submissions) counts.set(item.formId, Number(item.count ?? 0));
  }
  return forms.map((form) => formatFormRecord(form, counts.get(form.id) ?? 0));
}

export async function listAvailableFormsForPlacement(user: TenantUser, placement: string) {
  if (!user.tenantId) return [];
  if ((placement === "OPPORTUNITY_DETAIL" || placement === "OPPORTUNITY_CREATE") && !(await isFeatureEnabledForTenant(user.tenantId, "opportunityEnabled"))) {
    return [];
  }
  const forms = await listFormsForTenant(user);
  const [salesGroupRows, teamIds, userRecord] = await Promise.all([
    query<any>('select "groupId" from "SalesGroupMember" where "tenantId" = $1 and "userId" = $2', [user.tenantId, user.id]),
    teamIdsOfUser(user.tenantId, user.id),
    queryOne<any>('select id, email, name, "roleId", "managerId", skills from "User" where "tenantId" = $1 and id = $2 limit 1', [user.tenantId, user.id]),
  ]);
  const salesGroupIds = new Set(salesGroupRows.map((item) => item.groupId));
  const currentUser = { ...(userRecord ?? {}), id: user.id, tenantId: user.tenantId };

  const visibilityAllows = (config: any, modeKey = "visibilityMode") => {
    const mode = String(config?.[modeKey] ?? "ALL");
    if (mode === "INHERIT" || mode === "ALL") return true;
    if (mode === "ROLES") return Array.isArray(config.visibleRoleIds) && config.visibleRoleIds.includes(userRecord?.roleId);
    if (mode === "USERS") return Array.isArray(config.visibleUserIds) && config.visibleUserIds.includes(user.id);
    if (mode === "SALES_GROUPS") return Array.isArray(config.visibleSalesGroupIds) && config.visibleSalesGroupIds.some((id: string) => salesGroupIds.has(id));
    if (mode === "TEAMS") return Array.isArray(config.visibleTeamIds) && config.visibleTeamIds.some((id: string) => teamIds.has(id));
    return false;
  };

  return forms.filter((form: any) => {
    const config = form.config ?? {};
    const placements = Array.isArray(config.placements) ? config.placements : [];
    const placementRules = Array.isArray(config.placementRules) ? config.placementRules : [];
    const matchingRule = placementRules.find((rule: any) => rule.placement === placement && rule.enabled !== false);
    if (!form.isActive || (!placements.includes(placement) && !matchingRule)) return false;
    if (!visibilityAllows(config)) return false;
    if (matchingRule && String(matchingRule.visibilityMode ?? "INHERIT") !== "INHERIT" && !visibilityAllows(matchingRule)) return false;
    const userConditions = Array.isArray(matchingRule?.userConditions)
      ? matchingRule.userConditions.filter((condition: any) => condition.field)
      : [];
    if (!userConditions.length) return true;
    const checks = userConditions.map((condition: any) => processConditionMatches(currentUser, condition));
    return String(matchingRule.userConditionLogic ?? "AND") === "OR" ? checks.some(Boolean) : checks.every(Boolean);
  });
}

function processConditionMatches(record: Record<string, any>, condition: Record<string, any>) {
  const value = readProcessValue(record, String(condition.field ?? ""));
  const expected = condition.value;
  switch (condition.operator) {
    case "not_equals":
      return String(value ?? "") !== String(expected ?? "");
    case "contains":
      return String(value ?? "").toLowerCase().includes(String(expected ?? "").toLowerCase());
    case "contains_data":
      return value !== undefined && value !== null && String(value).trim() !== "";
    case "not_contains_data":
      return value === undefined || value === null || String(value).trim() === "";
    case "equals":
    default:
      return String(value ?? "") === String(expected ?? "");
  }
}

function readProcessValue(record: Record<string, any>, path: string) {
  const normalizedPath = path.replace(/^(lead|opportunity|activity|user)\./, "");
  const direct = record[normalizedPath] ?? record[path];
  if (direct !== undefined) return direct;
  return normalizedPath.split(".").reduce<any>((current, key) => current?.[key], record);
}

export async function createFormForTenant(user: TenantUser, payload: Record<string, unknown>) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  assertFormAdmin(user);
  return withTransaction(user, async (client) => {
    const objectId = await getObjectId(user, "lead", client);
    const now = new Date().toISOString();
    const form = await insertReturning<any>("Form", {
      id: randomUUID(),
      tenantId: user.tenantId,
      objectId,
      name: payload.name,
      description: payload.description ?? null,
      // jsonbParam: a bare JS array is sent as a Postgres array literal, and `[]` became `{}`.
      fields: jsonbParam([]),
      // The form editor creates a draft (decision 29): off and unpublished until published.
      isActive: payload.asDraft === true ? false : payload.isActive ?? true,
      publishedVersion: payload.asDraft === true ? 0 : 1,
      publishedAt: payload.asDraft === true ? null : now,
      submitButtonText: "Submit",
      successMessage: "Thank you for your submission!",
      redirectUrl: null,
      spamProtection: true,
      rateLimit: 10,
      duplicateAction: "CREATE",
      theme: "default",
      config: {
        layoutColumns: 2,
        placements: [],
        visibilityMode: "ALL",
        visibleUserIds: [],
        visibleTeamIds: [],
        visibleSalesGroupIds: [],
      },
      createdBy: user.id === "system" ? null : user.id,
      createdAt: now,
      updatedAt: now,
    }, FORM_COLUMNS, client);
    return formatFormRecord(form, 0);
  });
}

export async function getFormForTenant(user: TenantUser, formId: string) {
  const tenant = tenantWhere(user, 2);
  const form = await queryOne<any>(
    `select ${FORM_COLUMNS} from "Form" where id = $1 and ${tenant.sql} limit 1`,
    [formId, ...tenant.values],
  );
  return form ? formatFormRecord(form, 0) : null;
}

// A pattern goes live only if it is safe to run (lib/forms/form-schema.ts). Draft autosave isn't
// checked: a draft is never public and is checked again at publish.
function assertFormPatternsSafe(fields: unknown) {
  const problem = formFieldsPatternProblem(Array.isArray(fields) ? (fields as any[]) : []);
  if (problem) throw Object.assign(new Error(`FORM_PATTERN_INVALID:${problem.label}`), { userMessage: `Pattern on "${problem.label}": ${problem.problem}` });
}

/** "Always ask for a code" only where a code can reach the visitor, and a ceiling within bounds. `ready`: looked up before the transaction, and only for a form that asks. */
function assertEntryRules(fields: unknown, config: Record<string, unknown>, ready: Awaited<ReturnType<typeof readyWays>> | null) {
  const problem = hourlyLimitProblem(config.hourlyLimit) ?? (ready && codeCheckProblem({ ...config, fields: Array.isArray(fields) ? fields : [] } as FormLayout, config, ready));
  if (problem) throw new UserError("FORM_ENTRY_RULES", problem);
}

/** The ways this workspace can send a visitor's code, for whoever sets up its forms. */
export async function formCodeWaysForTenant(user: TenantUser) {
  assertFormAdmin(user);
  if (!user.tenantId) throw new Error("FORM_NOT_FOUND");
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return readyWays(user.tenantId);
}

// UI/UX plan B5. The builder and the CRM placement tab each save their own part of the form.
// This used to replace the whole stored config on every save (with {} when no config was sent),
// so whichever editor saved last silently undid the other. Now only the config keys a request
// sends are replaced, and a request carrying `expectedUpdatedAt` is refused with
// FORM_VERSION_CONFLICT if the form changed since that version was loaded.
export async function updateFormForTenant(user: TenantUser, formId: string, payload: Record<string, unknown>) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  assertFormAdmin(user);
  const hasConfig = !!payload.config && typeof payload.config === "object";
  const config = hasConfig ? (payload.config as Record<string, unknown>) : {};
  const updatePayload: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (payload.name !== undefined) updatePayload.name = payload.name;
  if (payload.description !== undefined) updatePayload.description = payload.description;
  // jsonbParam: a bare JS array is sent as a Postgres array literal, which is not valid JSON, so
  // every builder save of a form with fields used to fail (and an empty list was stored as {}).
  if (config.fields !== undefined || payload.fields !== undefined) updatePayload.fields = jsonbParam(config.fields ?? payload.fields);
  if (payload.isActive !== undefined) updatePayload.isActive = payload.isActive;
  if (config.submitButtonText !== undefined) updatePayload.submitButtonText = config.submitButtonText;
  if (config.successMessage !== undefined) updatePayload.successMessage = config.successMessage;
  if (config.redirectUrl !== undefined) updatePayload.redirectUrl = normalizeFormRedirectUrl(config.redirectUrl);
  if (config.spamProtection !== undefined) updatePayload.spamProtection = config.spamProtection;
  if (config.rateLimit !== undefined) updatePayload.rateLimit = config.rateLimit;
  if (config.duplicateAction !== undefined) updatePayload.duplicateAction = config.duplicateAction;
  if (config.theme !== undefined) updatePayload.theme = config.theme;

  if (config.fields !== undefined || payload.fields !== undefined) assertFormPatternsSafe(config.fields ?? payload.fields);
  const tenant = tenantWhere(user, 2);
  const ready = user.tenantId && (hasConfig || payload.fields !== undefined) ? await readyWays(user.tenantId) : null;
  return withTransaction(user, async (client) => {
    const current = await queryOne<{ config: unknown; fields: unknown; updatedAt: string }>(
      `select config, fields, "updatedAt", "deletedAt", "publishedVersion" from "Form" where id = $1 and ${tenant.sql} for update`,
      [formId, ...tenant.values],
      client,
    );
    if (!current) throw new Error("FORM_NOT_FOUND");
    if ((current as any).deletedAt) throw new Error("FORM_ARCHIVED");
    if (payload.isActive === true && Number((current as any).publishedVersion ?? 0) === 0) throw new Error("FORM_NOT_PUBLISHED");
    if (payload.expectedUpdatedAt !== undefined && payload.expectedUpdatedAt !== null) {
      const expected = new Date(payload.expectedUpdatedAt as string | number | Date);
      if (Number.isNaN(expected.getTime()) || expected.getTime() !== new Date(current.updatedAt).getTime()) {
        throw new Error("FORM_VERSION_CONFLICT");
      }
    }
    if (hasConfig) {
      const { fields: _ignoredFields, ...formConfig } = config;
      for (const key of FORM_IGNORED_CONFIG_KEYS) delete (formConfig as Record<string, unknown>)[key];
      // The config copy is what the public form reads (formatFormRecord spreads it over the column).
      if ("redirectUrl" in formConfig) formConfig.redirectUrl = updatePayload.redirectUrl ?? null;
      const stored = current.config && typeof current.config === "object" ? (current.config as Record<string, unknown>) : {};
      updatePayload.config = jsonbParam({ ...stored, ...formConfig });
    }
    // Only when this save is about one of them: a channel that was switched off since must not hold back another change.
    if (["codeCheck", "hourlyLimit", "fields", "tabs", "sections"].some((key) => key in config) || payload.fields !== undefined) {
      const stored = current.config && typeof current.config === "object" ? (current.config as Record<string, unknown>) : {};
      assertEntryRules(config.fields ?? payload.fields ?? current.fields, { ...stored, ...config }, ready);
    }
    const form = await updateReturning<any>(
      "Form",
      updatePayload,
      `where id = $1 and ${tenant.sql}`,
      [formId, ...tenant.values],
      FORM_COLUMNS,
      client,
    );
    return formatFormRecord(form, 0);
  });
}

// --- Builder save model (decision 29) ---------------------------------------------------------
// Drafted: the fields and the form's content settings. Not drafted (they apply at once, as
// before): on/off, and where and to whom the form appears inside the CRM.
// "Notification emails" never sent anything, so it is not a setting for now. Saves and drafts
// ignore it; a value already stored is kept untouched.
const FORM_IGNORED_CONFIG_KEYS = ["notificationEmails"];
const FORM_LIVE_CONFIG_KEYS = ["placements", "placementRules", "visibilityMode", "visibleUserIds", "visibleTeamIds", "visibleSalesGroupIds", "isActive", "fields"];
const FORM_CONFIG_COLUMNS = ["submitButtonText", "successMessage", "redirectUrl", "spamProtection", "rateLimit", "duplicateAction", "theme"] as const;
type FormContent = { fields: unknown[]; config: Record<string, unknown> };

function formContentOf(input: Record<string, any>): FormContent {
  const source = input.config && typeof input.config === "object" ? input.config : {};
  const config = Object.fromEntries(Object.entries(source).filter(([key]) => !FORM_LIVE_CONFIG_KEYS.includes(key) && !FORM_IGNORED_CONFIG_KEYS.includes(key)));
  const fields = Array.isArray(input.fields) ? input.fields : Array.isArray(source.fields) ? source.fields : [];
  return { fields, config };
}

function canonicalFormJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalFormJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).filter((key) => (value as Record<string, unknown>)[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalFormJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

// The draft matches what's published when its fields and every setting it carries are equal.
function draftMatchesPublished(draft: FormContent, published: ReturnType<typeof formatFormRecord>) {
  if (canonicalFormJson(draft.fields) !== canonicalFormJson(published.fields)) return false;
  return Object.entries(draft.config).every(([key, value]) => canonicalFormJson(value) === canonicalFormJson((published.config as Record<string, unknown>)[key]));
}

async function lockFormForUser(user: TenantUser, formId: string, client: Queryable) {
  const row = await queryOne<any>(`select ${FORM_COLUMNS} from "Form" where id = $1 and "tenantId" = $2 for update`, [formId, user.tenantId], client);
  if (!row) throw new Error("FORM_NOT_FOUND");
  if (row.deletedAt) throw new Error("FORM_ARCHIVED");
  return row;
}

export async function saveFormDraftForTenant(user: TenantUser, formId: string, input: Record<string, unknown>) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  assertFormAdmin(user);
  return withTransaction(user, async (client) => {
    const current = await lockFormForUser(user, formId, client);
    const content = formContentOf(input);
    const unchanged = Number(current.publishedVersion ?? 0) > 0 && draftMatchesPublished(content, formatFormRecord(current, 0));
    const row = await queryOne<any>(
      `update "Form" set draft = $1, "draftUpdatedAt" = $2, "draftUpdatedBy" = $3 where id = $4 and "tenantId" = $5 returning ${FORM_COLUMNS}`,
      [unchanged ? null : jsonbParam(content), unchanged ? null : new Date().toISOString(), unchanged ? null : user.id, formId, user.tenantId],
      client,
    );
    return formatFormRecord(row, 0);
  });
}

export async function discardFormDraftForTenant(user: TenantUser, formId: string) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  assertFormAdmin(user);
  const row = await queryOne<any>(
    `update "Form" set draft = null, "draftUpdatedAt" = null, "draftUpdatedBy" = null
     where id = $1 and "tenantId" = $2 and "deletedAt" is null and "publishedVersion" > 0 returning ${FORM_COLUMNS}`,
    [formId, user.tenantId],
  );
  if (!row) throw new Error("FORM_NOT_FOUND");
  return formatFormRecord(row, 0);
}

// A lead-status question may offer only this workspace's statuses. Archived ones count, so a form
// published before a status was archived can still be republished (the builder marks them).
// A workspace that has no status rows yet uses the built-in ones and isn't checked.
async function assertFormStatusOptionsKnown(tenantId: string | null, fields: unknown[], client?: Queryable) {
  const statusFields = (fields as any[]).filter((field) => field?.mapping === "lead.status");
  if (!tenantId || !statusFields.length) return;
  const keys = new Set((await query<{ key: string }>(`select key from "LeadStatusDefinition" where "tenantId" = $1`, [tenantId], client)).map((row) => row.key));
  if (!keys.size) return;
  for (const field of statusFields) {
    for (const option of formFieldOptions(field)) {
      if (!keys.has(option.value) && !keys.has(leadStatusKey(option.value))) throw new Error(`FORM_STATUS_OPTION_UNKNOWN:${option.value}`);
    }
  }
}

// Publish: the draft's fields and settings become the public form, as the next version. Settings
// are merged onto the current config, so placements saved in the meantime are kept.
export async function publishFormForTenant(user: TenantUser, formId: string, notes?: string | null) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  assertFormAdmin(user);
  // Before the transaction: it takes a connection of its own.
  const ready = user.tenantId ? await readyWays(user.tenantId) : null;
  return withTransaction(user, async (client) => {
    const current = await lockFormForUser(user, formId, client);
    const version = Number(current.publishedVersion ?? 0) + 1;
    if (!current.draft && version > 1) throw new Error("FORM_NOTHING_TO_PUBLISH");
    const content = current.draft ? formContentOf(current.draft) : formContentOf(formatFormRecord(current, 0));
    if (!content.fields.length) throw new Error("FORM_HAS_NO_FIELDS");
    assertFormPatternsSafe(content.fields);
    await assertFormStatusOptionsKnown(user.tenantId, content.fields, client);
    // A draft may hold a half-typed address; what goes live must be https.
    if ("redirectUrl" in content.config) content.config = { ...content.config, redirectUrl: normalizeFormRedirectUrl(content.config.redirectUrl) };
    const stored = current.config && typeof current.config === "object" ? current.config : {};
    assertEntryRules(content.fields, { ...stored, ...content.config }, ready);
    const update: Record<string, unknown> = {
      fields: jsonbParam(content.fields),
      config: jsonbParam({ ...stored, ...content.config }),
      draft: null,
      draftUpdatedAt: null,
      draftUpdatedBy: null,
      publishedVersion: version,
      publishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    for (const key of FORM_CONFIG_COLUMNS) if (key in content.config) update[key] = content.config[key];
    const row = await updateReturning<any>("Form", update, `where id = $1 and "tenantId" = $2`, [formId, user.tenantId], FORM_COLUMNS, client);
    await execute(
      `insert into "FormVersion" (id, "tenantId", "formId", version, name, fields, config, notes, "publishedBy", "publishedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())`,
      [randomUUID(), user.tenantId, formId, version, current.name, jsonbParam(content.fields), jsonbParam(content.config), notes?.trim() || null, user.id],
      client,
    );
    return formatFormRecord(row, 0);
  });
}

export async function listFormVersionsForTenant(user: TenantUser, formId: string) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return query<any>(
    `select v.version, v.notes, v."publishedAt", u.name as "publishedByName", jsonb_array_length(v.fields) as "fieldCount"
     from "FormVersion" v left join "User" u on u.id = v."publishedBy"
     where v."tenantId" = $1 and v."formId" = $2 order by v.version desc`,
    [user.tenantId, formId],
  );
}

export async function restoreFormVersionAsDraftForTenant(user: TenantUser, formId: string, version: number) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  assertFormAdmin(user);
  const snapshot = await queryOne<any>(`select fields, config from "FormVersion" where "tenantId" = $1 and "formId" = $2 and version = $3`, [user.tenantId, formId, version]);
  if (!snapshot) throw new Error("FORM_VERSION_NOT_FOUND");
  return saveFormDraftForTenant(user, formId, { fields: snapshot.fields, config: snapshot.config });
}

export async function archiveFormForTenant(user: TenantUser, formId: string) {
  assertFormAdmin(user);
  const tenant = tenantWhere(user, 2);
  const current = await queryOne<{ createdBy: string | null }>(`select "createdBy" from "Form" where id = $1 and ${tenant.sql} and "deletedAt" is null`, [formId, ...tenant.values]);
  if (!current) throw new Error("FORM_NOT_FOUND");
  const row = await queryOne<any>(
    `update "Form" set "deletedAt" = now(), "deletedBy" = $${tenant.values.length + 2}
     where id = $1 and ${tenant.sql} and "deletedAt" is null returning id, name, "deletedAt"`,
    [formId, ...tenant.values, user.id],
  );
  if (!row) throw new Error("FORM_NOT_FOUND");
  return { ...row, purgeAfter: new Date(new Date(row.deletedAt).getTime() + FORM_ARCHIVE_RETENTION_DAYS * 86_400_000).toISOString() };
}

export async function restoreFormForTenant(user: TenantUser, formId: string) {
  assertFormAdmin(user);
  const tenant = tenantWhere(user, 2);
  const current = await queryOne<{ createdBy: string | null }>(`select "createdBy" from "Form" where id = $1 and ${tenant.sql} and "deletedAt" is not null`, [formId, ...tenant.values]);
  if (!current) throw new Error("FORM_NOT_FOUND");
  const row = await queryOne<any>(
    `update "Form" set "deletedAt" = null, "deletedBy" = null, "updatedAt" = now()
     where id = $1 and ${tenant.sql} and "deletedAt" is not null returning ${FORM_COLUMNS}`,
    [formId, ...tenant.values],
  );
  if (!row) throw new Error("FORM_NOT_FOUND");
  return formatFormRecord(row, 0);
}

// Permanent delete, only for an archived form; its submissions go with it.
export async function deleteFormForTenant(user: TenantUser, formId: string) {
  assertFormAdmin(user);
  const tenant = tenantWhere(user, 2);
  const existing = await queryOne<any>(`select id, "deletedAt", "createdBy" from "Form" where id = $1 and ${tenant.sql}`, [formId, ...tenant.values]);
  if (!existing) throw new Error("FORM_NOT_FOUND");
  if (!existing.deletedAt) throw new Error("FORM_NOT_ARCHIVED");
  await execute(`delete from "Form" where id = $1 and ${tenant.sql} and "deletedAt" is not null`, [formId, ...tenant.values]);
}

// Worker: removes forms archived more than FORM_ARCHIVE_RETENTION_DAYS ago (all workspaces).
export async function purgeArchivedForms(limit = 200) {
  const rows = await queryAsSystem<{ id: string }>(
    `delete from "Form" where id in (
       select id from "Form" where "deletedAt" < now() - make_interval(days => $1) order by "deletedAt" limit $2
     ) returning id`,
    [FORM_ARCHIVE_RETENTION_DAYS, limit],
  );
  return rows.length;
}

// Public links, public submissions and progress beacons: an archived form is unknown.
async function getPublicFormRow(identifier: string) {
  return queryOne<any>(
    `select ${FORM_COLUMNS}, "tenantId" from "Form" where id = $1 and "deletedAt" is null limit 1`,
    [identifier],
  );
}

// What a visitor's browser gets: the published fields and the settings the public renderer uses,
// never the draft, who made the form, owner/visibility ids, placements or limits.
function publicFormView(form: ReturnType<typeof formatFormRecord>, fields: unknown[], defaultPhoneCountry: string, dependentChoices: FormDependentChoices = {}) {
  const config = form.config as Record<string, any>;
  return {
    id: form.id,
    slug: form.slug,
    name: form.name,
    description: form.description,
    isActive: form.isActive,
    config: {
      fields,
      tabs: config.tabs,
      sections: config.sections,
      useMultiStep: config.useMultiStep,
      showSectionNames: config.showSectionNames,
      layoutColumns: config.layoutColumns,
      submitButtonText: config.submitButtonText ?? "Submit",
      successMessage: config.successMessage ?? null,
      redirectUrl: safeFormRedirectUrl(config.redirectUrl),
      theme: config.theme ?? "default",
      customCss: typeof config.customCss === "string" ? config.customCss : "",
      defaultPhoneCountry,
      // Said beside the button. In a flood a form can ask all the same: the answer to the entry says so.
      ...(readCodeCheck(config.codeCheck).mode === "ALWAYS" ? { asksForCode: true } : {}),
      // Which choices of a dropdown belong to which answer of another question of this form
      // (dependent dropdowns, lib/forms/dependent-choices.ts). Left out when the form has no such pair.
      ...(Object.keys(dependentChoices).length ? { dependentChoices } : {}),
    },
  };
}

export async function getPublicForm(identifier: string) {
  const form = await getPublicFormRow(identifier);
  if (!form) return null;
  // A public link for a tenant whose Forms module is off behaves like an unknown form (submission
  // is refused the same way in submitPublicForm).
  if (form.tenantId && !(await isFeatureEnabledForTenant(form.tenantId, "formBuilderEnabled"))) return null;
  const formatted = formatFormRecord(form, 0);
  let fields: unknown[] = Array.isArray(formatted.config?.fields) ? formatted.config.fields : [];
  if (form.tenantId && !(await isFeatureEnabledForTenant(form.tenantId, "opportunityEnabled"))) {
    fields = fields.filter((field: any) => field?.sourceModule !== "opportunity");
  }
  const dependentChoices = form.tenantId ? await publicFormDependentChoices(form.tenantId, fields as Array<{ id: string }>) : {};
  return publicFormView(formatted, fields, await getTenantPhoneCountry(form.tenantId), dependentChoices);
}

// Drop-off telemetry: beaconed by the public renderer on mount and on every tab/step change
// (see public-form-renderer.tsx), completely separate from FormSubmission -- this is the
// only signal anywhere of how far a real visitor got before abandoning a multi-tab form.
// Best-effort by design: a lost beacon should never surface as an error to a real visitor.
const VISIT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// For everybody together. Above it, only the report on how far visitors got misses some.
const FORM_STEPS_PER_HOUR = 5_000;
export async function recordFormProgressEvent(identifier: string, input: { sessionId: string; tabId: string }) {
  const form = await getPublicFormRow(identifier);
  if (!form || !form.tenantId) return;
  if (!(await isFeatureEnabledForTenant(form.tenantId, "formBuilderEnabled"))) return;
  // One row for a visit and a step that the form really has (ATK-05): a stranger can't fill the table or the report.
  const tabs = (form.config?.tabs as Array<{ id?: unknown }> | undefined)?.length ? (form.config.tabs as Array<{ id?: unknown }>) : [{ id: "tab_1" }];
  const tabIndex = tabs.findIndex((tab) => tab?.id === input.tabId);
  if (!VISIT_ID.test(input.sessionId) || tabIndex < 0) return;
  if (!(await checkRateLimit({ key: `form-progress:form:${form.id}`, limit: FORM_STEPS_PER_HOUR, windowSeconds: 60 * 60 })).allowed) return;
  await execute(
    `insert into "FormProgressEvent" (id, "tenantId", "formId", "sessionId", "tabId", "tabIndex", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict ("formId", "sessionId", "tabId") do nothing`,
    [randomUUID(), form.tenantId, form.id, input.sessionId.toLowerCase(), input.tabId, tabIndex, new Date().toISOString()],
  ).catch(() => undefined);
}

// Every write of a submission happens on its own transaction, assignment included (on the same
// connection, so the uncommitted lead is visible to it) and the durable webhook outbox rows.
// Whatever opens its own connection -- automations, app events, NBA refresh, report rollups,
// attribution and the voice bot enquiry call -- is collected in `afterCommit` and runs once the
// records are committed, so a rolled-back submission fires nothing.
// Records a submission is attached to. Set only by the signed-in contextual fill
// (submitContextualForm), after lib/server/form-fills.ts has checked the user can open each one.
// The public endpoint never accepts record ids.
export type FormSubmissionLink = { leadId: string | null; opportunityId: string | null; activityId: string | null };

type FormSubmissionWrite = {
  unit: CreateUnitOfWork;
  form: ReturnType<typeof formatFormRecord>;
  tenantId: string;
  payload: Record<string, unknown>;
  opportunityModuleEnabled: boolean;
  link: FormSubmissionLink;
  // Who the writes are attributed to (audit, activity, automations): the signed-in user, or for a
  // public submission the form's default owner / an active user (resolveFormActorId).
  actorId: string | null;
  // "Lead"."createdBy": the signed-in user; null for a public submission.
  leadCreatedBy: string | null;
  // Owner of a task from the form when its lead has none: the signed-in user; none for a public one.
  fallbackTaskOwnerId: string | null;
  // Signed-in fills only: whether the user may open a lead found by the answers' email. A lead they
  // can't open counts as no match. Public submissions leave it out (the form's own email match).
  canOpenLead?: (leadId: string, client: Queryable) => Promise<boolean>;
  // Public submissions only: the kind of device, the page the person came from, and the campaign tags of the link.
  visit?: { device: VisitDevice | null; from: string | null; tags: Record<string, string> };
  // Public submissions only: what the visitor proved with a code. It is used up with this submission.
  proof?: Proof | null;
};

// What reaches writeFormSubmission is the published form's answers, checked with the rules the
// browser uses (lib/forms/form-schema.ts): required answers present, types and options right,
// lengths within limits, the phone in the CRM's format. A question hidden by a condition, or by a
// module that is off (as getPublicForm hides it), is neither required nor saved. UTM tags are kept
// for attribution; every other key is dropped. Runs before the transaction (it reads the
// workspace's phone country).
async function validatedFormAnswers(
  form: ReturnType<typeof formatFormRecord>,
  payload: Record<string, unknown>,
  tenantId: string,
  opportunityModuleEnabled: boolean,
  onRecord?: FormAnswersOnRecord,
) {
  const config = (form.config ?? {}) as Record<string, any>;
  const fields = (Array.isArray(config.fields) ? config.fields : []).filter((field: any) => opportunityModuleEnabled || field?.sourceModule !== "opportunity");
  const layout: FormLayout = { fields, tabs: config.tabs, sections: config.sections };
  const checkOptions = { phoneCountry: await getTenantPhoneCountry(tenantId), phone: strictPhoneCheck };
  // On an existing record, its own values take the place of any answer sent for a question about it: they
  // decide which questions are shown, and are neither required, judged nor saved here.
  const values = onRecord ? { ...formAnswersNotAbout(onRecord, formAnswersByFieldId(layout.fields, payload ?? {})), ...onRecord.answers } : formAnswersByFieldId(layout.fields, payload ?? {});
  const check = (skipped: string[]) => {
    const result = checkFormValues(layout, values, { ...checkOptions, notNeeded: new Set([...skipped, ...(onRecord?.questions ?? []), ...(onRecord?.undecided ?? [])]) });
    if (!onRecord) return result;
    const fieldErrors = formAnswersNotAbout(onRecord, result.fieldErrors);
    const own = formAnswersNotAbout(onRecord, result.values);
    const answers = Object.fromEntries(layout.fields.filter((field) => field.id in own).map((field) => [field.mapping || field.label || field.id, own[field.id]]));
    return { ok: Object.keys(fieldErrors).length === 0, fieldErrors, values: own, answers };
  };
  let checked = check([]);
  // A compulsory dependent question that has nothing to choose for its parent's answer is not
  // asked for (owner, 26 Dec 2026): the judgement the browser makes, from the same function and
  // the same data the form was given. Read only when a compulsory answer is missing.
  if (!checked.ok && fields.some((field: any) => field?.required && checked.fieldErrors[field.id])) {
    const notNeeded = Object.keys(formQuestionsNotNeeded(layout, await publicFormDependentChoices(tenantId, fields), values));
    if (notNeeded.length) checked = check(notNeeded);
  }
  if (!checked.ok) throw new FormValidationError(checked.fieldErrors);
  // The workspace's own rules for the custom fields these answers are saved to (MH-18): refused
  // here, with the message beside the question, before anything is written. With the questions
  // shown for these answers (worked out as the check above did), a dependent choice whose
  // parent question is shown and left empty is refused too (owner, 26 Dec 2026).
  const shown = formVisibility(layout, values).fieldIds;
  const ruleErrors = await formAnswerRuleErrors(tenantId, layout.fields, checked.values, undefined, shown);
  if (Object.keys(ruleErrors).length) throw new FormValidationError(ruleErrors);
  return { ...checked.answers, ...cleanUtmParams(payload) };
}

// How a form's answers are saved to custom fields: a value of the wrong kind is left out instead
// of refusing the submission, and a dependent dropdown is judged against the parent's answer on the
// same form only (validatedFormAnswers has already refused what the form itself can show).
const FORM_FIELD_WRITE = { skipInvalid: true, rules: { parentsFromWriteOnly: true } } as const;

// What a form does when the person is already a lead.
export const FORM_DUPLICATE_ACTIONS = ["CREATE", "UPDATE", "SKIP"] as const;
export type FormDuplicateAction = (typeof FORM_DUPLICATE_ACTIONS)[number];
export function formDuplicateAction(value: unknown): FormDuplicateAction {
  return FORM_DUPLICATE_ACTIONS.find((action) => action === value) ?? "CREATE";
}

// `matchedBy` is written for people ("email", or `the duplicate rule "Same email"`). `blocking`:
// the matching rule is a BLOCK rule, so the trigger would refuse a second lead.
type FormDuplicate = { id: string; matchedBy: string; blocking: boolean };

// The lead a submission duplicates. The workspace's enabled lead rules (Settings, Duplicates)
// decide, read and matched as the lead_duplicate_rules trigger does: BLOCK rules first, then by
// id; a rule applies only if the submission has all its fields; merged and deleted leads never
// match; the oldest matching lead wins. With no enabled rule: the email, and the phone only when
// there is no email (a phone still waiting for review never matches). A lead the caller may not
// open (signed-in fills) counts as no match, so it is never updated or revealed. Every query uses
// the expression indexes of migration 0117.
export async function findFormDuplicateLead(
  tenantId: string,
  candidate: Record<string, unknown>,
  client: Queryable,
  canOpenLead?: (leadId: string, client: Queryable) => Promise<boolean>,
): Promise<FormDuplicate | null> {
  const rules = await query<{ id: string; name: string; fields: string[]; action: string }>(
    `select id, name, fields, action from "DuplicateRule"
      where "tenantId" = $1 and entity = 'Lead' and enabled
      order by (action = 'BLOCK') desc, id`,
    [tenantId],
    client,
  );
  const visible = async (id: string | undefined) => !!id && (!canOpenLead || (await canOpenLead(id, client)));
  const oldestMatch = async (conditions: string[], values: unknown[], extra = "") =>
    queryOne<{ id: string }>(
      `select t.id from "Lead" t /* form-duplicate-match */
        where t."tenantId" = $1 and t."mergedIntoId" is null and t."deletedAt" is null and ${conditions.join(" and ")}${extra}
        order by t."createdAt" asc limit 1`,
      [tenantId, ...values],
      client,
    );
  if (rules.length) {
    for (const rule of rules) {
      const key = duplicateRuleKey(candidate, rule.fields);
      if (!key) continue;
      const row = await oldestMatch(rule.fields.map((field, index) => `${duplicateFieldSql(field)} = $${index + 2}`), key);
      if (row?.id && (await visible(row.id))) return { id: row.id, matchedBy: `the duplicate rule "${rule.name}"`, blocking: rule.action === "BLOCK" };
    }
    return null;
  }
  const identity = formLeadIdentity({ email: candidate.email as string | null, phone: candidate.phone as string | null });
  if (identity.emailKey) {
    const row = await oldestMatch([`${duplicateFieldSql("email")} = $2`], [identity.emailKey]);
    return row?.id && (await visible(row.id)) ? { id: row.id, matchedBy: "email", blocking: false } : null;
  }
  if (identity.phoneDigits) {
    const row = await oldestMatch([`${duplicateFieldSql("phone")} = $2`], [identity.phoneDigits], ` and t."phoneReviewReason" is null`);
    return row?.id && (await visible(row.id)) ? { id: row.id, matchedBy: "phone", blocking: false } : null;
  }
  return null;
}

// Everything one submission writes, on the caller's transaction; follow-up work goes to
// unit.afterCommit.
async function writeFormSubmission(input: FormSubmissionWrite) {
  const { unit, form, tenantId, payload, link } = input;
  const client = unit.tx;
  const afterCommit = unit.afterCommit;
  const user = { id: "public-form", tenantId };
  const source: ChangeSource = { kind: "WEB_FORM", id: form.id, label: form.name };
  // Automations started by the submission name themselves; assignment names its rule.
  // `publicEntry`: a visitor caused this, and how they proved their address. Goes along into assignment, automations and
  // the first call (lib/public-entry.ts). Absent when somebody signed in filled the form in.
  const publicEntry: PublicEntry | undefined = input.leadCreatedBy === null ? { source: "FORM", sourceId: form.id, provenBy: input.proof?.channel ?? null } : undefined;
  const actor = { id: input.actorId ?? "public-form", tenantId, changeSource: source, ...(publicEntry ? { publicEntry } : {}) };
  if (input.proof) await spendVisitorProof(client, { kind: "FORM", tenantId }, input.proof);
  const moduleData = splitFormPayloadByModule(form, payload);
  // Answers to this form's fields only; never raw payload keys.
  const leadData = moduleData.lead;
  const warnings: string[] = [];
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

  const rawPhone = leadData.phone ?? leadData.Phone;
  let phoneParts: { phone: string | null; phoneCountryCode: string | null; phoneNational: string | null } = { phone: null, phoneCountryCode: null, phoneNational: null };
  if (rawPhone !== undefined) phoneParts = await tenantPhoneColumns(tenantId, rawPhone, client);

  const sentName = text(leadData.name) ?? text(leadData.Name), sentEmail = text(leadData.email) ?? text(leadData.Email), sentCompany = text(leadData.company);
  // What every new lead goes by (lib/record-input.ts): this one is written here and not by createLeadForTenant.
  const { values } = tidySentLead({ name: sentName, email: sentEmail, company: sentCompany });
  const email = values.email ?? null, company = values.company ?? null;
  let leadId: string | null = link.leadId;
  // A fill on an existing lead, opportunity or activity never makes a new lead.
  const mayCreateLead = !link.leadId && !link.opportunityId && !link.activityId;
  // When the answers match an existing lead:
  //   CREATE -- a new lead anyway; the submission is marked as a duplicate of the existing one.
  //   UPDATE -- the existing lead gets this form's answers, by the workspace's capture rules.
  //   SKIP   -- the existing lead is left exactly as it is; the submission and anything else the
  //             form creates (opportunity, activity, task) are attached to it.
  // Every submission is on the lead's timeline as a "Lead capture".
  // The workspace's duplicate rules decide what "already a lead" means. They see the lead this
  // submission would create: the same values the lead_duplicate_rules trigger checks on insert
  // (source FORM, the first open status).
  const duplicateAction = formDuplicateAction(form.config?.duplicateAction ?? (form as Record<string, unknown>).duplicateAction);
  const newLeadName = values.name ?? "Website Lead";
  const newLeadStatus = mayCreateLead ? await resolveLeadStatusForWrite(tenantId, null, null, client) : null;
  // The answers as they would be stored, and one submission per person at a time.
  const cleaned = mayCreateLead ? await cleanLead(tenantId, { name: sentName, email: sentEmail, phone: rawPhone, company: sentCompany, customFields: leadData }, { lenient: true }, client) : null;
  if (cleaned) await lockPerson(client, tenantId, { email, phone: phoneParts.phone });
  const duplicate = mayCreateLead
    ? await findLead(tenantId, { name: newLeadName, email, phone: phoneParts.phone, company, source: "FORM", status: newLeadStatus }, client, input.canOpenLead)
    : null;
  // "Create a new lead" can't create one that a BLOCK rule forbids (the trigger would refuse the
  // insert and lose the enquiry): the existing lead is kept instead, as with Skip.
  const createBlocked = duplicateAction === "CREATE" && duplicate?.blocking === true;
  const known = duplicate && (duplicateAction !== "CREATE" || createBlocked) ? duplicate : null;
  if (known) leadId = known.id;
  // The CRM's records name somebody real (a public form's owner, or any active user).
  const captureActor = input.actorId ? { ...actor, id: input.actorId } : null;
  // A visitor hasn't proven who they are: whatever the rules say, their phone or email is never put on a lead that is
  // there. It is on the timeline, for staff to save.
  const origin: CaptureOrigin = { way: "FORM", ...(input.leadCreatedBy === null ? { unproven: ["phone", "email"] as const } : {}), lenient: true, childAlone: true };
  const captureRules = cleaned ? await loadCaptureSettings(tenantId, client) : null;

  const now = new Date().toISOString();
  if (!leadId && mayCreateLead) {
    const objectId = await getObjectId(user, "lead", client);
    const newLeadScore = ruleScoreForLead(await loadActiveLeadScoringRules(tenantId, client), {
      name: newLeadName, email, phone: phoneParts.phone, company, source: "FORM", status: newLeadStatus,
    });
    const createdLead = await insertReturning<any>("Lead", {
      id: randomUUID(),
      tenantId,
      objectId,
      name: newLeadName,
      email,
      phone: phoneParts.phone,
      phoneCountryCode: phoneParts.phoneCountryCode,
      phoneNational: phoneParts.phoneNational,
      company,
      source: "FORM",
      // The tenant's first Open status (tenant-configurable).
      status: newLeadStatus,
      score: newLeadScore,
      tags: [],
      createdBy: input.leadCreatedBy,
      createdAt: now,
      updatedAt: now,
    }, 'id, name, email, phone, company, source, status, score, tags, "createdBy", "createdAt", "updatedAt", "ownerId"', client);
    leadId = createdLead.id;
    // Answers mapped to the lead's custom fields ("lead.<key>").
    await saveCustomFieldValues(tenantId, "LEAD", createdLead.id, null, moduleData.lead, client, FORM_FIELD_WRITE);

    await createFormAuditLog(client, { tenantId, actorId: input.actorId, action: "CREATE", entityType: "LEAD", entityId: createdLead.id, after: createdLead, source });
    // A failing assignment or outbox write undoes only itself (savepoint); the enquiry is kept.
    const distribution = await bestEffort(client, "form_lead_distribution", () => distributeRecord(actor, "LEAD", createdLead.id, createdLead, unit));
    const ownerId = distribution?.assignedUserId ?? createdLead.ownerId ?? null;
    const leadWithOwner = { ...createdLead, ownerId };
    await bestEffort(client, "form_lead_webhook", (c) => enqueueWebhookEvent(tenantId, "LEAD_CREATED", leadWithOwner, c));
    afterCommit.push(() => runLeadCreatedAfterCommit(actor, leadWithOwner, { enquiryCall: true }));
  }
  // A lead this form made or found: one capture, with the answers and what became of each (lib/server/capture). One it
  // found is told to its owner and, unless the form keeps leads as they are, updated by the workspace's capture rules.
  let captured: LeadCapture | null = null;
  if (cleaned && leadId) {
    if (!known) captured = { result: "CREATED", leadId, fields: newFields(cleaned.incoming), matchedBy: null, ownerId: null, lead: null, left: cleaned.left };
    else {
      const updated = duplicateAction === "UPDATE" && captureActor
        ? await bestEffort(client, "form_duplicate_update", () => updateKnownLead({ actor: captureActor, origin, settings: captureRules!, unit, lead: {}, leadId: known.id, matchedBy: known.matchedBy, cleaned }))
        : null;
      captured = updated ?? { result: "UNCHANGED", leadId: known.id, fields: cleaned.incoming.map(({ key, label, value, invalid }) => ({ key, label, value, outcome: invalid ? "INVALID" : "KEPT" })), matchedBy: known.matchedBy, ownerId: null, lead: null, left: cleaned.left };
    }
  }

  // Only a form that updates leads looks for an opportunity the lead has already: one that keeps leads as they are
  // leaves those alone too, and adds what was asked for.
  let opportunityId: string | null = link.opportunityId;
  let formOpportunity: OpportunityCapture | null = null;
  if (!opportunityId) {
    const opportunityResult = input.opportunityModuleEnabled
      ? await createOpportunityFromFormModule({ tenantId, leadId, actorId: input.actorId, createdBy: input.leadCreatedBy, data: moduleData.opportunity, unit, source, publicEntry,
          ...(captureActor && captureRules ? { capture: { actor: captureActor, origin, settings: captureRules, alwaysNew: !known || duplicateAction !== "UPDATE" } } : {}) })
      : {
          id: null as string | null, captured: null as OpportunityCapture | null,
          warning: Object.keys(moduleData.opportunity).length
            ? "Opportunities is not enabled for this workspace, so the opportunity details on this form were not saved."
            : undefined,
        };
    opportunityId = opportunityResult.id;
    formOpportunity = opportunityResult.captured ?? null;
    if (opportunityResult.warning) warnings.push(opportunityResult.warning);
  }

  if (captured) {
    const kept = createBlocked ? "No second lead was created, because that duplicate rule blocks duplicates."
      : known && duplicateAction === "SKIP" ? "This form keeps existing leads as they are."
        : duplicate && !known ? `Somebody recognised by ${duplicate.matchedBy} is a lead already. This form makes a new one all the same.` : null;
    const made = captured;
    await bestEffort(client, "form_capture", () => recordCapture(client, { actor: captureActor, tenantId, origin, source, lead: made, opportunity: formOpportunity, note: kept }));
    if (known && captureActor) followUpRepeat(unit, { actor: captureActor, origin, settings: captureRules!, leadId: known.id });
  }

  if (!link.activityId) {
    const activityResult = await createActivityFromFormModule({ tenantId, leadId, opportunityId, actorId: input.actorId, data: moduleData.activity, unit, source, publicEntry });
    if (activityResult.warning) warnings.push(activityResult.warning);
  }

  await upsertTaskFromFormModule({
    tenantId,
    leadId,
    opportunityId,
    activityId: link.activityId,
    // Read on this transaction, so it sees the owner just assigned above.
    ownerId: (await resolveLeadOwnerId(tenantId, leadId, client)) ?? input.fallbackTaskOwnerId,
    actorId: input.actorId,
    source,
    publicEntry,
    data: moduleData.task,
    unit,
  });

  const utmParams = input.visit?.tags ?? cleanUtmParams(payload);
  await insertReturning("FormSubmission", {
    id: randomUUID(),
    tenantId,
    formId: form.id,
    leadId,
    opportunityId,
    data: { ...formAnswersOnly(form, payload), _modules: moduleData, leadId, opportunityId },
    utmParams: Object.keys(utmParams).length ? utmParams : null,
    // Kept short on purpose (lib/forms/submission-visit.ts); empty for a form filled in by staff.
    ipAddress: null,
    userAgent: input.visit?.device ?? null,
    referrer: input.visit?.from ?? null,
    status: "PROCESSED",
    spamScore: 0,
    // True whenever the person was already a lead, whatever the form then did.
    isDuplicate: duplicate !== null,
    duplicateLeadId: duplicate?.id ?? null,
    errorMessage: null,
    provenBy: input.proof?.channel ?? null,
  }, "id", client);

  if (Object.keys(utmParams).length && leadId) {
    const touchLeadId = leadId;
    afterCommit.push(() => recordAttributionTouch(user, {
      recordType: "LEAD",
      recordId: touchLeadId,
      source: utmParams.utm_source ?? null,
      medium: utmParams.utm_medium ?? null,
      campaign: utmParams.utm_campaign ?? null,
      channel: "FORM_SUBMISSION",
      metadata: { formId: form.id },
    }));
  }

  return { success: true, leadId, opportunityId, warnings };
}

// Committed: the follow-up work, in the order it was collected. One failing never stops the rest.
async function runAfterCommit(afterCommit: CreateUnitOfWork["afterCommit"]) {
  for (const hook of afterCommit) await hook().catch((error) => console.error("Form submission follow-up failed", redactForLog(error)));
}

// Public submit (/f/{id}): unauthenticated. `_context` and every key that isn't a field on the
// form are ignored.
// The form's "Rate limit" is per visitor (IP) per hour, so one person can't use the form up for
// everyone; the ceiling per form (config.hourlyLimit, 2,000 unless changed) still caps a flood from many addresses.
const HOUR = 60 * 60;
type VisitMeta = { ip?: string | null; userAgent?: string | null };
const isKnown = (ip: unknown): ip is string => typeof ip === "string" && !!ip && ip !== "unknown";
const perVisitor = (config: Record<string, any> | undefined) => Math.min(Math.max(Math.trunc(Number(config?.rateLimit)) || 10, 1), 1000);

async function openPublicForm(identifier: string) {
  const formRow = await getPublicFormRow(identifier);
  if (!formRow) throw new Error("FORM_NOT_FOUND");
  const form = formatFormRecord(formRow, 0);
  if (!form.isActive) throw new Error("FORM_INACTIVE");
  if (!formRow.tenantId) throw new Error("FORM_NOT_FOUND");
  return { formRow, form, tenantId: formRow.tenantId as string };
}

/** What one entry counts for: its visitor's limit, then the form's. */
function entryLimits(form: ReturnType<typeof formatFormRecord>, connection: string | null): RateLimitOptions[] {
  return [
    ...(connection ? [{ key: `form-submit:${form.id}:ip:${connection}`, limit: perVisitor(form.config), windowSeconds: HOUR }] : []),
    { key: `form-submit:${form.id}`, limit: readHourlyLimit((form.config as Record<string, unknown>)?.hourlyLimit), windowSeconds: HOUR },
  ];
}
async function within(limits: RateLimitOptions[], look: typeof checkRateLimit) {
  for (const limit of limits) if (!(await look(limit)).allowed) throw new Error("RATE_LIMITED");
}

/**
 * Whether this form asks for a code now: always, or because of a flood. A form that can't ask (no such question, or no
 * channel for its phone question any more) takes entries without one, as unproven ones.
 */
async function codesNow(place: EntryPlace, form: ReturnType<typeof formatFormRecord>) {
  const always = readCodeCheck((form.config as Record<string, unknown>)?.codeCheck).mode === "ALWAYS", flooded = !always && (await isFlooded(place));
  const codes = always || flooded ? await codesOfForm(place.tenantId, form) : null;
  return { flooded, codes, asks: !!codes?.ways.length, cannotAsk: async () => (codes ?? (await codesOfForm(place.tenantId, form))).cannot };
}
/** Tries with a form that asks for codes don't use up its limits, so they have one of their own. */
async function countTry(form: ReturnType<typeof formatFormRecord>, connection: string | null) {
  if (connection) await within([{ key: `form-code-try:${form.id}:${connection}`, limit: perVisitor(form.config) * 8, windowSeconds: HOUR }], checkRateLimit);
}

function honeypotFilled(value: unknown) {
  return typeof value === "string" ? value.trim() !== "" : value !== undefined && value !== null && value !== false;
}

export async function submitPublicForm(identifier: string, payload: Record<string, unknown>, meta: VisitMeta = {}) {
  const opened = await openPublicForm(identifier), connection = isKnown(meta.ip) ? connectionOf(meta.ip.slice(0, 64)) : null;
  // Sent twice: the answer of the first, before anything is counted or asked (form-repeat.ts).
  const press = formPress(opened.tenantId, opened.form, payload, connection), earlier = await earlierEntry(press);
  if (earlier) return earlier;
  try {
    return await takePublicEntry(opened, payload, meta, connection, press);
  } catch (error) {
    // The first press may have come in meanwhile, and have used up the code.
    const first = await earlierEntry(press).catch(() => null);
    if (first) return first;
    throw error;
  }
}

async function takePublicEntry({ formRow, form, tenantId }: Awaited<ReturnType<typeof openPublicForm>>, payload: Record<string, unknown>, meta: VisitMeta, connection: string | null, press: FormPress | null) {
  const limits = entryLimits(form, connection);
  const place: EntryPlace = { kind: "FORM", tenantId, id: form.id, name: form.name };
  const { flooded, asks, codes, cannotAsk } = await codesNow(place, form);
  if (asks) {
    // Counted once the code was right: somebody who still has to type it uses up nothing.
    await countTry(form, connection);
    await within(limits, peekRateLimit);
  } else await within(limits, checkRateLimit);
  await assertFeatureEnabled(tenantId, "formBuilderEnabled");

  // With Spam Protection on (the default), a filled-in honeypot field means a form-filling bot.
  // Nothing is created; the post is kept as a SPAM submission for the form's stats, and the bot
  // gets the same answer a person would.
  if (form.config?.spamProtection !== false && honeypotFilled(payload[FORM_HONEYPOT_FIELD])) {
    if (asks) await within(limits, checkRateLimit);
    await execute(
      `insert into "FormSubmission" (id, "tenantId", "formId", "leadId", "opportunityId", data, "utmParams", "ipAddress", "userAgent", referrer, status, "spamScore", "isDuplicate", "duplicateLeadId", "errorMessage")
       values ($1, $2, $3, null, null, $4, null, null, null, null, 'SPAM', 100, false, null, 'Honeypot field filled in')`,
      [randomUUID(), tenantId, form.id, jsonbParam({ reason: "HONEYPOT" })],
    );
    return { success: true, leadId: null as string | null, opportunityId: null as string | null, warnings: [] as string[] };
  }
  // Read before the transaction starts: nothing may take a second pooled connection while the
  // transaction holds one. Unauthenticated public submit -- the only real enforcement boundary for
  // a tenant-disabled Opportunities module here, since the builder/placement UI only hides this
  // cosmetically for authenticated authors.
  const opportunityModuleEnabled = await isFeatureEnabledForTenant(tenantId, "opportunityEnabled");
  // Checked against the published form before anything is written.
  let answers = await validatedFormAnswers(form, payload, tenantId, opportunityModuleEnabled);
  let proof: Proof | null = null;
  const given = givenCode(payload);
  if (asks && !given) {
    if (flooded) await countEntry(place, cannotAsk);
    throw codeNeeded(await waysForForm(tenantId, form, codes!, answers));
  }
  if (given) {
    // The flood may be over by now: then a code that is no good doesn't hold the entry back.
    const proven = await provenAnswers(tenantId, form, answers, given).catch((error) => { if (asks) throw error; return null; });
    if (proven) ({ proof, answers } = proven);
  }
  if (asks) await within(limits, checkRateLimit);
  // This one still goes through; if it is the one that makes it a flood, the next is asked.
  else await countEntry(place, cannotAsk);

  const page = payload._metadata && typeof payload._metadata === "object" ? (payload._metadata as Record<string, unknown>) : {};
  const visit = { device: visitDevice(meta.userAgent, page.touch === true), from: visitedFrom(page.referrer, page.url), tags: campaignTags([page.url, page.referrer], payload) };

  const afterCommit: CreateUnitOfWork["afterCommit"] = [];
  // Without a code, whatever the entry sets off counts against the day's number, now and later (entry-hold.ts).
  return withEntryOrigin(entryOriginOf({ source: "FORM", sourceId: form.id, provenBy: proof?.channel ?? null }), async () => {
  const submitted = await withTransaction({ id: "public-form", tenantId }, async (client) => {
    const first = await oneEntryAtATime(press, client);
    if (first) return first;
    // No real logged-in user submits a public form; resolve a real actor once so the
    // AuditLog/Activity writes (which require a real "User" row, see resolveFormActorId's
    // comment) have someone real to attribute to.
    const actorId = await resolveFormActorId(tenantId, formRow, client);
    const written = await writeFormSubmission({
      unit: { tx: client, afterCommit },
      form,
      tenantId,
      payload: answers,
      opportunityModuleEnabled,
      link: { leadId: null, opportunityId: null, activityId: null },
      actorId,
      leadCreatedBy: null,
      fallbackTaskOwnerId: null,
      visit,
      proof,
    });
    await keepEntryAnswer(press, written, client);
    return written;
  });
  await runAfterCommit(afterCommit);
  return submitted;
  });
}

// The code for a public form that asks for one (POST /api/public/forms/{id}/code). `answers` is what the entry itself
// would send: it is checked the same way first, so nobody gets a code for an entry that would be refused. The answer is
// the browser's half of the code; it never says whether the address is known here.
export async function sendPublicFormCode(identifier: string, input: { way: unknown; answers: Record<string, unknown> }, meta: VisitMeta = {}): Promise<{ challenge: string }> {
  const { form, tenantId } = await openPublicForm(identifier), connection = isKnown(meta.ip) ? connectionOf(meta.ip.slice(0, 64)) : null;
  await countTry(form, connection);
  await within(entryLimits(form, connection), peekRateLimit);
  await assertFeatureEnabled(tenantId, "formBuilderEnabled");
  // A program that fills in everything hears what a person would.
  if (form.config?.spamProtection !== false && honeypotFilled(input.answers[FORM_HONEYPOT_FIELD])) return { challenge: randomBytes(32).toString("base64url") };
  const { asks, codes } = await codesNow({ kind: "FORM", tenantId, id: form.id, name: form.name }, form);
  if (!asks) throw codeNotNeeded();
  const answers = await validatedFormAnswers(form, input.answers, tenantId, await isFeatureEnabledForTenant(tenantId, "opportunityEnabled"));
  return { challenge: await sendFormCode(tenantId, form, codes!, { way: input.way, answers, connection: connection ?? "unknown" }) };
}

// A signed-in fill of a form shown on a record (contextual forms panel, POST /api/form-fills).
// lib/server/form-fills.ts has already checked that the user may use this form there and can open
// every linked record. The writes are attributed to the user.
export async function submitContextualForm(user: { id: string; tenantId: string }, formId: string, payload: Record<string, unknown>, link: FormSubmissionLink, canOpenLead: (leadId: string, client: Queryable) => Promise<boolean> = async () => false, onRecord?: FormAnswersOnRecord) {
  await assertFeatureEnabled(user.tenantId, "formBuilderEnabled");
  const formRow = await queryOne<any>(
    `select ${FORM_COLUMNS}, "tenantId" from "Form" where id = $1 and "tenantId" = $2 and "deletedAt" is null limit 1`,
    [formId, user.tenantId],
  );
  if (!formRow) throw new Error("FORM_NOT_FOUND");
  const form = formatFormRecord(formRow, 0);
  const opportunityModuleEnabled = await isFeatureEnabledForTenant(user.tenantId, "opportunityEnabled");
  // The same check as the public form (the panel runs it too).
  const answers = await validatedFormAnswers(form, payload, user.tenantId, opportunityModuleEnabled, onRecord);

  const afterCommit: CreateUnitOfWork["afterCommit"] = [];
  const submitted = await withTransaction(user, (client) =>
    writeFormSubmission({
      unit: { tx: client, afterCommit },
      form,
      tenantId: user.tenantId,
      payload: answers,
      opportunityModuleEnabled,
      link,
      actorId: user.id,
      leadCreatedBy: user.id,
      fallbackTaskOwnerId: user.id,
      canOpenLead,
    }),
  );
  await runAfterCommit(afterCommit);
  return submitted;
}

async function resolveLeadOwnerId(tenantId: string, leadId: string | null, client?: Queryable) {
  if (!leadId) return null;
  const lead = await queryOne<any>('select "ownerId" from "Lead" where "tenantId" = $1 and id = $2 limit 1', [tenantId, leadId], client);
  return lead?.ownerId ?? null;
}

async function createOpportunityFromFormModule(input: {
  source: ChangeSource;
  publicEntry?: PublicEntry;
  tenantId: string;
  leadId: string | null;
  actorId: string | null;
  createdBy: string | null;
  data: Record<string, unknown>;
  unit: CreateUnitOfWork;
  /** With a submission about somebody new or found: the capture rules decide whether the lead has this opportunity already. */
  capture?: { actor: CaptureActor; origin: CaptureOrigin; settings: CaptureSettings; alwaysNew: boolean };
}): Promise<{ id: string | null; captured?: OpportunityCapture | null; warning?: string }> {
  const client = input.unit.tx;
  if (!input.leadId || Object.keys(input.data).length === 0) return { id: null };

  const user = { id: "public-form", tenantId: input.tenantId };
  // Sequential: one connection runs one query at a time.
  const objectId = await getObjectId(user, "opportunity", client);
  const types = await query<any>(
    `select ot.id,
      coalesce(json_agg(json_build_object('id', sd.id, 'name', sd.name) order by sd."order") filter (where sd.id is not null), '[]') as stages
     from "OpportunityType" ot
     left join "StageDefinition" sd on sd."opportunityTypeId" = ot.id and sd."tenantId" = ot."tenantId"
     where ot."tenantId" = $1 and ot."isActive" = true
     group by ot.id
     order by ot."createdAt" asc`,
    [input.tenantId],
    client,
  );
  if (types.length === 0) {
    return { id: null, warning: "The Lead was created, but no Opportunity could be added: this tenant has no active Opportunity Type configured." };
  }
  const selectedType = input.data.opportunityTypeId ? types.find((type: any) => type.id === input.data.opportunityTypeId) : types[0];
  if (!selectedType?.id) {
    return { id: null, warning: "The Lead was created, but no Opportunity could be added: the selected Opportunity Type is no longer active." };
  }

  if (input.capture) {
    const { capture, unit } = input, leadId = input.leadId, { opportunityTypeId: _type, ...answers } = input.data;
    const hooks = unit.afterCommit.length;
    const captured = await bestEffort(client, "form_opportunity", () => captureOpportunity({
      ...capture, unit, leadId, typeId: selectedType.id, standInTitle: "Form Opportunity", opportunity: { ...answers, title: answers.title ?? answers.name, customFields: input.data },
    }));
    if (captured) return { id: captured.opportunityId, captured };
    unit.afterCommit.length = hooks;
    return { id: null, warning: "The Lead was saved, but its Opportunity couldn't be. A duplicate rule may not allow it." };
  }

  const now = new Date().toISOString();
  const opportunity = await insertReturning<any>("Opportunity", {
    id: randomUUID(),
    tenantId: input.tenantId,
    objectId,
    leadId: input.leadId,
    opportunityTypeId: selectedType.id,
    stageId: input.data.stageId ?? selectedType.stages?.[0]?.id ?? null,
    title: input.data.title ?? input.data.name ?? "Form Opportunity",
    amount: input.data.amount ? Number(input.data.amount) : null,
    expectedCloseDate: input.data.expectedCloseDate ?? null,
    priority: input.data.priority ?? "MEDIUM",
    tags: [],
    ownerId: null,
    createdBy: input.createdBy,
    createdAt: now,
    updatedAt: now,
  }, "*", client);
  // Answers mapped to the opportunity's custom fields, including its type's own.
  await saveCustomFieldValues(input.tenantId, "OPPORTUNITY", opportunity.id, selectedType.id, input.data, client, FORM_FIELD_WRITE);

  await createFormAuditLog(client, { tenantId: input.tenantId, actorId: input.actorId, action: "CREATE", entityType: "OPPORTUNITY", entityId: opportunity.id, after: opportunity, source: input.source });
  const actor = { id: input.actorId ?? "public-form", tenantId: input.tenantId, ...(input.publicEntry ? { publicEntry: input.publicEntry } : {}) };
  const distribution = await bestEffort(client, "form_opportunity_distribution", () => distributeRecord(actor, "OPPORTUNITY", opportunity.id, opportunity, input.unit));
  const opportunityWithOwner = distribution?.assignedUserId ? { ...opportunity, ownerId: distribution.assignedUserId } : opportunity;
  await bestEffort(client, "form_opportunity_webhook", (c) => enqueueWebhookEvent(input.tenantId, "OPPORTUNITY_CREATED", opportunityWithOwner, c));
  input.unit.afterCommit.push(async () => {
    await runAutomationsForEvent(actor, "OPPORTUNITY_CREATED", "OPPORTUNITY", opportunity.id, opportunityWithOwner).catch(() => undefined);
    await enqueueAppEvent(input.tenantId, "OPPORTUNITY_CREATED", opportunityWithOwner).catch(() => undefined);
    await startFirstCall(input.tenantId, { start: startOf({ changeSource: input.source }), leadId: input.leadId, opportunityId: opportunity.id });
  });

  return { id: opportunity.id as string };
}

// "When should we call?" is answered in the workspace's own time (27 Dec 2026). A day without a time:
// something due then is due by the end of it, a reminder comes at 9 in the morning.
async function answeredMoment(tenantId: string, value: unknown, dayTime: string, client: Queryable) {
  return value ? momentOfAnswer(value, await getTenantTimeZone(tenantId, client), dayTime) : null;
}

async function createActivityFromFormModule(input: {
  source: ChangeSource;
  publicEntry?: PublicEntry;
  tenantId: string;
  leadId: string | null;
  opportunityId: string | null;
  actorId: string | null;
  data: Record<string, unknown>;
  unit: CreateUnitOfWork;
}): Promise<{ id: string | null; warning?: string }> {
  const client = input.unit.tx;
  if (!input.leadId || Object.keys(input.data).length === 0) return { id: null };

  const user = { id: "public-form", tenantId: input.tenantId };
  const objectId = await getObjectId(user, "activity", client);
  // System activity types (calls, sent messages, voice bots) are logged by the CRM only, so a
  // form can't create one; the default is the first active type a person could pick.
  const type = await queryOne<any>(
    input.data.typeId
      ? 'select id from "ActivityType" where "tenantId" = $1 and id = $2 and "isSystem" = false'
      : 'select id from "ActivityType" where "tenantId" = $1 and "isActive" = true and "isSystem" = false order by "order" asc limit 1',
    input.data.typeId ? [input.tenantId, String(input.data.typeId)] : [input.tenantId],
    client,
  );
  if (!type?.id) return { id: null, warning: input.data.typeId ? "This form's activity type is logged by the CRM itself and can't be used by a form; no activity was created." : undefined };

  // "Activity"."createdBy" is NOT NULL with a foreign key to a real "User" row -- unlike
  // Lead/Opportunity/Task, it cannot be left null for a public submission with no resolvable
  // actor (see resolveFormActorId). Skip creating the Activity rather than violate the constraint.
  if (!input.actorId) {
    return { id: null, warning: "Could not create an Activity from this submission: this tenant has no active user to attribute it to." };
  }

  const now = new Date().toISOString();
  const activity = await insertReturning<any>("Activity", {
    id: randomUUID(),
    tenantId: input.tenantId,
    objectId,
    typeId: type.id,
    leadId: input.leadId,
    opportunityId: input.opportunityId,
    outcome: input.data.outcome ?? null,
    notes: input.data.notes ?? input.data.description ?? null,
    dueAt: await answeredMoment(input.tenantId, input.data.dueAt, "23:59", client),
    completedAt: null,
    slaStatus: "PENDING",
    slaTarget: null,
    isRecurring: false,
    recurrenceRule: null,
    seriesId: null,
    createdBy: input.actorId,
    createdSource: input.source,
    createdAt: now,
    updatedAt: now,
  }, "*", client);
  await saveCustomFieldValues(input.tenantId, "ACTIVITY", activity.id, type.id, input.data, client, FORM_FIELD_WRITE);

  await createFormAuditLog(client, { tenantId: input.tenantId, actorId: input.actorId, action: "CREATE", entityType: "ACTIVITY", entityId: activity.id, after: activity, source: input.source });
  const automationUser = { id: input.actorId, tenantId: input.tenantId, ...(input.publicEntry ? { publicEntry: input.publicEntry } : {}) };
  input.unit.afterCommit.push(async () => {
    await runAutomationsForEvent(automationUser, "ACTIVITY_CREATED", "ACTIVITY", activity.id, activity).catch(() => undefined);
    if (activity.opportunityId) {
      await runAutomationsForEvent(automationUser, "ACTIVITY_CREATED_ON_OPPORTUNITY", "ACTIVITY", activity.id, activity).catch(() => undefined);
    }
  });

  return { id: activity.id as string };
}

async function upsertTaskFromFormModule(input: {
  source: ChangeSource;
  publicEntry?: PublicEntry;
  tenantId: string;
  leadId: string | null;
  opportunityId: string | null;
  activityId: string | null;
  ownerId: string | null;
  actorId: string | null;
  data: Record<string, unknown>;
  unit: CreateUnitOfWork;
}) {
  if (!input.ownerId || Object.keys(input.data).length === 0) return null;
  const client = input.unit.tx;
  const now = new Date().toISOString();
  const task = await insertReturning<any>("Task", {
    id: randomUUID(),
    tenantId: input.tenantId,
    title: String(input.data.title ?? "Form follow-up task"),
    description: input.data.description ?? null,
    status: input.data.status ?? "OPEN",
    priority: input.data.priority ?? "MEDIUM",
    ownerId: input.ownerId,
    createdBy: input.actorId,
    leadId: input.leadId,
    opportunityId: input.opportunityId,
    activityId: input.activityId,
    dueAt: await answeredMoment(input.tenantId, input.data.dueAt, "23:59", client),
    reminderAt: await answeredMoment(input.tenantId, input.data.reminderAt, "09:00", client),
    completedAt: input.data.status === "COMPLETED" ? now : null,
    completedBy: null,
    metadata: { source: "FORM", ...entryMark() },
    createdAt: now,
    updatedAt: now,
  }, "*", client);

  await createFormAuditLog(client, { tenantId: input.tenantId, actorId: input.actorId, action: "CREATE", entityType: "TASK", entityId: task.id, after: task, source: input.source });
  // Mirrors emitTaskAutomation's exact naming/behavior (tasks-postgres.ts): both events fire
  // independently when a Task is linked to both an Opportunity and its parent Lead.
  const automationUser = { id: input.actorId ?? "public-form", tenantId: input.tenantId, ...(input.publicEntry ? { publicEntry: input.publicEntry } : {}) };
  const baseRecord = { ...task, metadata: { source: "FORM" }, taskId: task.id, leadId: task.leadId ?? null, opportunityId: task.opportunityId ?? null, activityId: task.activityId ?? null };
  input.unit.afterCommit.push(async () => {
    if (task.opportunityId) {
      await runAutomationsForEvent(automationUser, "TASK_CREATED_ON_OPPORTUNITY", "TASK", task.id, baseRecord).catch(() => undefined);
    }
    if (task.leadId) {
      await runAutomationsForEvent(automationUser, "TASK_CREATED_ON_LEAD", "TASK", task.id, baseRecord).catch(() => undefined);
    }
  });

  return task.id;
}

export async function getFormStatsForTenant(user: TenantUser, formId: string) {
  const tenant = tenantWhere(user, 2);
  const values: unknown[] = [formId, ...tenant.values];
  const scope = andWhere(values, linkedRecordScope(user as any, "item"));
  const submissions = await query<any>(
    `select item.status, item."isDuplicate", item."spamScore", item."createdAt" from "FormSubmission" item where item."formId" = $1 and item.${tenant.sql}${scope}`,
    values,
  );
  const total = submissions.length;
  const processed = submissions.filter((item) => item.status === "PROCESSED").length;
  const spam = submissions.filter((item) => item.status === "SPAM").length;
  const duplicate = submissions.filter((item) => item.isDuplicate || item.status === "DUPLICATE").length;
  const errors = submissions.filter((item) => item.status === "ERROR").length;
  const threshold = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const recentTrend = submissions.filter((item) => new Date(item.createdAt).getTime() >= threshold).length;
  return {
    total,
    processed,
    spam,
    duplicate,
    errors,
    conversionRate: total ? processed / total : 0,
    spamRate: total ? spam / total : 0,
    duplicateRate: total ? duplicate / total : 0,
    recentTrend,
    limited: seesOnlySomeRecords(user as any),
  };
}

export async function getFormSubmissionsForTenant(user: TenantUser, formId: string, limit: number, offset: number) {
  const safeLimit = Math.min(Math.max(Number(limit || 20), 1), 100);
  const safeOffset = Math.max(Number(offset || 0), 0);
  const tenant = tenantWhere(user, 2);
  // Only those of leads this person can open (owner, 24 Dec 2026); the exported file reads this too.
  const values: unknown[] = [formId, ...tenant.values];
  const scope = andWhere(values, linkedRecordScope(user as any, "item"));
  // Of all submissions, not of the page that is shown.
  const totalRow = await queryOne<{ count: number; processed: number }>(
    `select count(*)::int as count, count(*) filter (where item.status = 'PROCESSED')::int as processed from "FormSubmission" item where item."formId" = $1 and item.${tenant.sql}${scope}`,
    values,
  );
  const rows = await query<any>(
    `select item.id, item."createdAt", item.status, item."spamScore", item.data, item."leadId", item."isDuplicate", item."duplicateLeadId", item."utmParams", item.referrer as page
     from "FormSubmission" item
     where item."formId" = $1 and item.${tenant.sql}${scope}
     order by item."createdAt" desc, item.id
     limit $${values.length + 1} offset $${values.length + 2}`,
    [...values, safeLimit, safeOffset],
  );
  const leadIds = [...new Set(rows.map((item) => item.leadId).filter(Boolean))];
  const leads = leadIds.length
    ? await query<any>(
        `select id, name, email, status from "Lead" where ${tenantWhere(user).sql} and id = any($${tenantWhere(user).values.length + 1}::text[])`,
        [...tenantWhere(user).values, leadIds],
      )
    : [];
  const leadMap = new Map(leads.map((item) => [item.id, item]));
  // The lead and the answers follow the lead field rules, whatever the form calls each question
  // (23 Dec 2026); answers are saved by the question's field, its label or its id.
  const form = await queryOne<{ fields: any }>(`select fields from "Form" where id = $1 and ${tenant.sql}`, [formId, ...tenant.values]);
  const fieldByKey = new Map<string, string>();
  for (const field of Array.isArray(form?.fields) ? form!.fields : []) {
    const type = String(field?.type ?? "").toUpperCase();
    const target = /^lead\./.test(String(field?.mapping ?? "")) ? String(field.mapping).slice(5).replace(/^customFields\./, "") : type === "PHONE" ? "phone" : type === "EMAIL" ? "email" : null;
    if (target) for (const key of [field.mapping, field.label, field.id, field.key]) if (key) fieldByKey.set(String(key), target);
  }
  const fieldOf = (key: string) => fieldByKey.get(key) ?? (key.startsWith("lead.") ? key.slice(5).replace(/^customFields\./, "") : null);
  // Where the person came from: nothing for someone who can't see where leads come from.
  const sourceHidden = isFieldHidden(user as any, "leads", "source");
  return {
    submissions: rows.map(({ utmParams, page, ...item }) => ({
      ...item,
      cameFrom: sourceHidden ? null : campaignWords(utmParams) || null,
      page: sourceHidden ? null : page ?? null,
      data: item.data && typeof item.data === "object" ? maskFormAnswers(user as any, item.data, fieldOf) : item.data,
      lead: item.leadId ? maskLinkedLead(user as any, leadMap.get(item.leadId) ?? null) : null,
    })),
    total: totalRow?.count ?? 0,
    processed: totalRow?.processed ?? 0,
    limited: seesOnlySomeRecords(user as any),
  };
}

export async function exportFormSubmissionsForTenant(user: TenantUser, formId: string) {
  const timeZone = await getTenantTimeZone(user.tenantId);
  // Every submission (complete data): the reader returns at most 100 per call, so page through.
  const rows: any[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await getFormSubmissionsForTenant(user, formId, 100, offset);
    rows.push(...page.submissions);
    if (page.submissions.length < 100) break;
  }
  const headers = ["id", "createdAt", "status", "spamScore", "leadName", "leadEmail", "data", "cameFrom", "page"];
  return [
    headers.join(","),
    ...rows.map((item: any) =>
      [
        item.id,
        formatExportDateValue(item.createdAt, timeZone),
        item.status,
        item.spamScore ?? "",
        item.lead?.name ?? "",
        item.lead?.email ?? "",
        JSON.stringify(item.data),
        item.cameFrom ?? "",
        item.page ?? "",
      ]
        .map(csvQuotedCell)
        .join(",")
    ),
  ].join("\n");
}
