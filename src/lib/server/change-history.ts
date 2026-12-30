import { educationLevels } from "@/lib/application-eligibility";
import { query } from "@/lib/db/query";
import { describeChangeSource, normalizeStoredSource, type ChangeSource } from "@/lib/change-source";
import { statusDisplay } from "@/lib/display/status";
import { formatPhone, type CountryCode, type PhoneDisplayFormat } from "@/lib/phone";
import { canUseModule } from "@/lib/module-access";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { hideContactsInValue, isFieldHidden } from "@/lib/server/record-privacy";
import { contactLeadNames } from "@/lib/server/open-links";
import { applyRecordScopeClause } from "@/lib/server/record-scope";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { listLeadStatusesForTenant } from "@/lib/repositories/lead-statuses-postgres";
import { listOpportunityTypesForTenant } from "@/lib/repositories/opportunities-postgres";
import { listActivityTypesForTenant } from "@/lib/repositories/activities-postgres";
import type { ChangeEntry, ChangeValueType, FieldChange } from "@/types/record-feed";
import { personName } from "@/lib/person-name";

// Audit rows → "Label: old → new" for the Activity and History tabs.
// Only catalogued fields are shown (an allow-list), hidden fields never leave the server, names
// and option labels are resolved here; dates, money, booleans and lists stay typed for the browser.

export const CANT_OPEN_LEAD = "a lead you can't open";
export const CANT_OPEN_OPPORTUNITY = "an opportunity you can't open";

export type HistoryEntity = "LEAD" | "OPPORTUNITY" | "ACTIVITY" | "NOTE" | "CASE" | "APPLICATION" | "TASK";
export type AuditRowLike = {
  id: string; action: string; entityType: string; entityId: string;
  before: any; after: any; diff: any; metadata: any; userId: string | null; createdAt: string | Date;
};
type HistoryUser = { id: string; tenantId: string | null; role?: any; permissionTemplates?: any[] | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null };
type CustomFieldInfo = { label: string; type: string; options: Array<{ value: string; label: string }> };
type Kind =
  | "TEXT" | "LONG_TEXT" | "NUMBER" | "MONEY" | "DATE" | "DATETIME" | "BOOLEAN" | "PHONE" | "USER" | "LEAD_STATUS"
  | "STAGE" | "OPPORTUNITY_TYPE" | "ACTIVITY_TYPE" | "PRIORITY" | "OUTCOME" | "SLA" | "LEAD_REF" | "OPPORTUNITY_REF" | "NAME" | "TASK_STATUS" | "DOCUMENT" | "FACTS" | "CUSTOM";
type FieldInfo = { label: string; kind: Kind; custom?: CustomFieldInfo };

export type HistoryContext = {
  isAdmin: boolean;
  phoneCountry: CountryCode;
  phoneDisplayFormat: PhoneDisplayFormat;
  users: Map<string, { name: string | null; email: string | null }>;
  leadStatuses: Map<string, string>;
  stages: Map<string, string>;
  opportunityTypes: Map<string, string>;
  activityTypes: Map<string, string>;
  records: Map<string, string>;
  // Linked records that exist but are outside the viewer's record scope: their names are never loaded.
  hiddenRecords: Set<string>;
  customFields: Map<string, CustomFieldInfo>; // "<LEAD|OPPORTUNITY|ACTIVITY>:<key>"
  sourceLabels: Map<string, string>; // "<kind>:<id>" for legacy rows without a stored name
  names: Map<string, string>; // case statuses, queues, programmes, stages, document names … by id
  hidden: (entity: HistoryEntity, typeId: string | null) => Set<string>;
  /** Written text without the numbers and addresses this person may not see. */
  clean: <T>(text: T) => T;
};

const STANDARD_FIELDS: Record<HistoryEntity, Record<string, { label: string; kind: Kind }>> = {
  LEAD: {
    name: { label: "Name", kind: "TEXT" }, email: { label: "Email", kind: "TEXT" }, phone: { label: "Phone", kind: "PHONE" },
    company: { label: "Company", kind: "TEXT" }, source: { label: "Source", kind: "TEXT" }, status: { label: "Status", kind: "LEAD_STATUS" },
    ownerId: { label: "Owner", kind: "USER" },
  },
  OPPORTUNITY: {
    title: { label: "Title", kind: "TEXT" }, amount: { label: "Amount", kind: "MONEY" }, stageId: { label: "Stage", kind: "STAGE" },
    opportunityTypeId: { label: "Opportunity type", kind: "OPPORTUNITY_TYPE" }, priority: { label: "Priority", kind: "PRIORITY" },
    expectedCloseDate: { label: "Expected close date", kind: "DATE" }, ownerId: { label: "Owner", kind: "USER" }, leadId: { label: "Lead", kind: "LEAD_REF" },
  },
  ACTIVITY: {
    typeId: { label: "Type", kind: "ACTIVITY_TYPE" }, leadId: { label: "Lead", kind: "LEAD_REF" }, opportunityId: { label: "Opportunity", kind: "OPPORTUNITY_REF" },
    outcome: { label: "Outcome", kind: "OUTCOME" }, notes: { label: "Notes", kind: "LONG_TEXT" }, dueAt: { label: "Due", kind: "DATETIME" },
    completedAt: { label: "Completed", kind: "DATETIME" }, slaStatus: { label: "SLA", kind: "SLA" }, slaTarget: { label: "SLA target", kind: "DATETIME" },
    isRecurring: { label: "Repeats", kind: "BOOLEAN" }, recurrenceRule: { label: "Repeat rule", kind: "TEXT" },
  },
  NOTE: { content: { label: "Note", kind: "LONG_TEXT" }, isPinned: { label: "Pinned", kind: "BOOLEAN" } },
  CASE: {
    subject: { label: "Subject", kind: "TEXT" }, description: { label: "Description", kind: "LONG_TEXT" }, statusId: { label: "Status", kind: "NAME" },
    priorityId: { label: "Priority", kind: "NAME" }, typeId: { label: "Type", kind: "NAME" }, queueId: { label: "Queue", kind: "NAME" }, ownerId: { label: "Owner", kind: "USER" },
    requesterName: { label: "Requester", kind: "TEXT" }, requesterEmail: { label: "Requester's email", kind: "TEXT" }, requesterPhone: { label: "Requester's phone", kind: "PHONE" },
    relatedLeadId: { label: "Lead", kind: "LEAD_REF" }, relatedOpportunityId: { label: "Opportunity", kind: "OPPORTUNITY_REF" },
    slaPausedAt: { label: "SLA paused", kind: "DATETIME" }, escalatedAt: { label: "Escalated", kind: "DATETIME" },
  },
  APPLICATION: {
    applicationNumber: { label: "Application number", kind: "TEXT" }, programId: { label: "Program", kind: "NAME" }, stageId: { label: "Stage", kind: "NAME" },
    ownerId: { label: "Owner", kind: "USER" }, eligibilityFacts: { label: "Eligibility information", kind: "FACTS" },
  },
  TASK: {
    title: { label: "Title", kind: "TEXT" }, description: { label: "Description", kind: "LONG_TEXT" }, status: { label: "Status", kind: "TASK_STATUS" },
    priority: { label: "Priority", kind: "PRIORITY" }, ownerId: { label: "Owner", kind: "USER" }, dueAt: { label: "Due", kind: "DATETIME" },
    reminderAt: { label: "Reminder", kind: "DATETIME" }, leadId: { label: "Lead", kind: "LEAD_REF" }, opportunityId: { label: "Opportunity", kind: "OPPORTUNITY_REF" },
    queueId: { label: "Team queue", kind: "NAME" }, claimedBy: { label: "Claimed by", kind: "USER" }, completionNote: { label: "Completion note", kind: "LONG_TEXT" },
  },
};

// These record their changes as whole "before" and "after" copies, without a list of what changed.
const SNAPSHOT_ENTITIES = new Set(["CASE", "APPLICATION", "APPLICATION_DOCUMENT"]);
// A case's requester is a lead's name, email and phone, so the lead's hidden fields hide them too.
const CASE_LEAD_FIELDS: Record<string, string> = { name: "requesterName", email: "requesterEmail", phone: "requesterPhone" };
const DOCUMENT_STATUS: Record<string, string> = { UPLOADED: "Uploaded", PENDING: "Waiting for review", VERIFIED: "Verified", REJECTED: "Rejected" };
const FACT_LABELS: Record<string, string> = { educationLevel: "Education", percentage: "Percentage", entranceExams: "Entrance exams", notes: "Notes" };
const EDUCATION_NAMES = new Map<string, string>(educationLevels.map((level) => [level.id, level.name]));
const factText = (key: string, fact: unknown) => (key === "educationLevel" ? EDUCATION_NAMES.get(String(fact)) ?? String(fact) : key === "percentage" ? `${fact}%` : Array.isArray(fact) ? fact.join(", ") : String(fact));

const PERMISSION_MODULE = { LEAD: "leads", OPPORTUNITY: "opportunities", ACTIVITY: "activities", APPLICATION: "applications" } as const;
const SHOWN_ACTIONS = new Set(["CREATE", "UPDATE", "DELETE", "ASSIGN", "AUTOMATION_UPDATE", "MERGE", "UNMERGE", "RESTORE"]);
// A paused or resumed case clock is a change of its "SLA paused" field.
const ACTION_ALIASES: Record<string, string> = { SLA_PAUSE: "UPDATE", SLA_RESUME: "UPDATE" };

function asObject(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}
function isEmpty(value: unknown) {
  return value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
}
function isBeforeAfter(value: unknown) {
  const object = asObject(value);
  return !!object && ("before" in object || "after" in object) && Object.keys(object).every((key) => key === "before" || key === "after");
}
function iso(value: string | Date) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
function humanize(key: string) {
  return key.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (char) => char.toUpperCase());
}

// One row for a document: "<document>: Waiting for review → Verified".
function documentChange(row: AuditRowLike): RawChange[] {
  const before = asObject(row.before);
  const after = asObject(row.after);
  const status = String(row.action).toUpperCase() === "CREATE" ? "UPLOADED" : after?.status;
  if (!status) return [];
  return [{ field: `document:${row.entityId}`, before: before?.verificationStatus ?? null, after: status, beforeUnknown: !before?.verificationStatus }];
}

type RawChange = { field: string; before?: unknown; after: unknown; beforeUnknown?: boolean };

// A flat list of field values; a nested `customFields` object becomes "customFields.<key>".
function flatten(snapshot: Record<string, any> | null) {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(snapshot ?? {})) {
    if (key === "customFields" && asObject(value)) {
      for (const [customKey, customValue] of Object.entries(value)) out[`customFields.${customKey}`] = customValue;
    } else out[key] = value;
  }
  return out;
}

function snapshotChanges(before: Record<string, any> | null, after: Record<string, any> | null): RawChange[] {
  const was = flatten(before);
  const now = flatten(after);
  return [...new Set([...Object.keys(was), ...Object.keys(now)])]
    .filter((field) => JSON.stringify(was[field] ?? null) !== JSON.stringify(now[field] ?? null))
    .map((field) => ({ field, before: was[field] ?? null, after: now[field] ?? null }));
}

export function rawChanges(row: AuditRowLike, action: string): RawChange[] | null {
  const diff = asObject(row.diff);
  const before = asObject(row.before);
  const after = asObject(row.after);
  if (row.entityType === "APPLICATION_DOCUMENT") return documentChange(row);
  if (action === "UPDATE" && !diff && SNAPSHOT_ENTITIES.has(row.entityType)) return snapshotChanges(before, after);
  switch (action) {
    case "CREATE":
      return Object.entries(flatten(after)).filter(([, value]) => !isEmpty(value)).map(([field, value]) => ({ field, after: value, beforeUnknown: true }));
    case "DELETE":
      return Object.entries(flatten(before)).filter(([, value]) => !isEmpty(value)).map(([field, value]) => ({ field, after: value, beforeUnknown: true }));
    case "ASSIGN":
      return [{ field: "ownerId", before: before?.ownerId ?? null, after: after?.ownerId ?? null, beforeUnknown: !before || !("ownerId" in before) }];
    case "AUTOMATION_UPDATE":
      return Object.entries(flatten(asObject(diff?.fields))).map(([field, value]) => ({ field, after: value, beforeUnknown: true }));
    case "MERGE":
      return snapshotChanges(before, after);
    case "UNMERGE":
    case "RESTORE":
      return [];
    case "UPDATE": {
      const changes: RawChange[] = [];
      for (const [key, value] of Object.entries(diff ?? {})) {
        if (key === "customFields" && asObject(value) && !isBeforeAfter(value)) {
          for (const [customKey, customValue] of Object.entries(value as object)) {
            changes.push(isBeforeAfter(customValue)
              ? { field: `customFields.${customKey}`, before: (customValue as any).before ?? null, after: (customValue as any).after ?? null }
              : { field: `customFields.${customKey}`, after: customValue, beforeUnknown: true });
          }
        } else if (isBeforeAfter(value)) changes.push({ field: key, before: (value as any).before ?? null, after: (value as any).after ?? null });
        else changes.push({ field: key, after: value, beforeUnknown: true });
      }
      return changes;
    }
    default:
      return null;
  }
}

function fieldInfo(entity: HistoryEntity, field: string, ctx: HistoryContext): FieldInfo | null {
  if (field.startsWith("customFields.")) {
    if (entity === "NOTE") return null;
    const key = field.slice("customFields.".length);
    const custom = ctx.customFields.get(`${entity}:${key}`);
    return custom ? { label: custom.label, kind: "CUSTOM", custom } : { label: humanize(key), kind: "TEXT" };
  }
  if (entity === "APPLICATION" && field.startsWith("document:")) return { label: ctx.names.get(field.slice("document:".length)) ?? "Document", kind: "DOCUMENT" };
  return STANDARD_FIELDS[entity][field] ?? null;
}

function optionLabel(custom: CustomFieldInfo, value: unknown) {
  return custom.options.find((option) => option.value === String(value))?.label ?? String(value);
}

function phone(value: unknown, ctx: HistoryContext) {
  try { return formatPhone(value, ctx.phoneDisplayFormat, ctx.phoneCountry) || String(value); } catch { return String(value); }
}

function resolve(info: FieldInfo, value: unknown, ctx: HistoryContext): { type: ChangeValueType; value: unknown } {
  const text = (resolved: unknown) => ({ type: "TEXT" as const, value: isEmpty(value) ? null : resolved });
  switch (info.kind) {
    case "USER": { const person = ctx.users.get(String(value)); return text(personName(person, "Unknown user")); }
    case "LEAD_STATUS": return text(ctx.leadStatuses.get(String(value)) ?? statusDisplay("leadStatus", value).label);
    case "STAGE": return text(ctx.stages.get(String(value)) ?? "Deleted stage");
    case "OPPORTUNITY_TYPE": return text(ctx.opportunityTypes.get(String(value)) ?? "Deleted type");
    case "ACTIVITY_TYPE": return text(ctx.activityTypes.get(String(value)) ?? "Deleted type");
    case "PRIORITY": return text(statusDisplay("priority", value).label);
    case "OUTCOME": return text(statusDisplay("outcome", value).label);
    case "TASK_STATUS": return text(statusDisplay("taskStatus", value).label);
    case "NAME": return text(ctx.names.get(String(value)) ?? "Deleted");
    case "DOCUMENT": return text(DOCUMENT_STATUS[String(value)] ?? humanize(String(value).toLowerCase()));
    case "FACTS": return { type: "LIST", value: Object.entries(asObject(value) ?? {}).filter(([key, fact]) => key in FACT_LABELS && !isEmpty(fact) && !(Array.isArray(fact) && !fact.length)).map(([key, fact]) => `${FACT_LABELS[key]}: ${ctx.clean(factText(key, fact))}`) };
    case "SLA": return text(statusDisplay("sla", value).label);
    case "LEAD_REF":
    case "OPPORTUNITY_REF": {
      const name = ctx.records.get(String(value));
      if (name === undefined && ctx.hiddenRecords.has(String(value))) return text(info.kind === "LEAD_REF" ? CANT_OPEN_LEAD : CANT_OPEN_OPPORTUNITY);
      return text(name ?? "Deleted record");
    }
    case "PHONE": return text(phone(value, ctx));
    case "CUSTOM": {
      const custom = info.custom!;
      const type = String(custom.type).toUpperCase();
      if (isEmpty(value)) return { type: type === "BOOLEAN" || type === "CHECKBOX" ? "BOOLEAN" : "TEXT", value: null };
      if (["DROPDOWN", "SELECT", "PICKLIST", "RADIO"].includes(type)) return text(optionLabel(custom, value));
      if (["MULTI_SELECT", "MULTISELECT"].includes(type)) return { type: "LIST", value: (Array.isArray(value) ? value : [value]).map((item) => optionLabel(custom, item)) };
      if (type === "BOOLEAN" || type === "CHECKBOX") return { type: "BOOLEAN", value: value === true || value === "true" };
      if (type === "CURRENCY") return { type: "MONEY", value: Number(value) };
      if (type === "PERCENT") return { type: "PERCENT", value: Number(value) };
      if (type === "NUMBER" || type === "DECIMAL") return { type: "NUMBER", value: Number(value) };
      if (type === "DATE") return { type: "DATE", value };
      if (type === "DATETIME") return { type: "DATETIME", value };
      if (type === "PHONE") return text(phone(value, ctx));
      if (type === "TEXTAREA" || type === "LONG_TEXT") return { type: "LONG_TEXT", value: ctx.clean(value) };
      return text(ctx.clean(String(value)));
    }
    default:
      return { type: info.kind as ChangeValueType, value: isEmpty(value) ? null : info.kind === "TEXT" || info.kind === "LONG_TEXT" ? ctx.clean(value) : value };
  }
}

function withSourceLabel(source: ChangeSource | null, ctx: HistoryContext) {
  if (!source || source.label || !source.id) return source;
  return { ...source, label: ctx.sourceLabels.get(`${source.kind}:${source.id}`) ?? null };
}

function reasonOf(row: AuditRowLike, action: string, ctx: HistoryContext) {
  const diff = asObject(row.diff);
  if (action === "MERGE") {
    const loserId = String(diff?.loserId);
    return `Merged with ${ctx.records.get(loserId) ?? (ctx.hiddenRecords.has(loserId) ? CANT_OPEN_LEAD : "another record")}`;
  }
  if (action === "UNMERGE") return "Merge undone";
  if (action === "RESTORE") return "Restored from the recycle bin";
  if (action === "ASSIGN" && typeof diff?.reason === "string") return diff.reason;
  const reason = asObject(row.metadata)?.reason;
  return typeof reason === "string" ? reason : null;
}

// One field's label and display value (the feed's custom fields and facts), or null when the
// field is unknown, internal or hidden for this person.
export function fieldValue(entity: HistoryEntity, field: string, value: unknown, ctx: HistoryContext, typeId: string | null = null) {
  const info = fieldInfo(entity, field, ctx);
  if (!info) return null;
  const key = field.startsWith("customFields.") ? field.slice("customFields.".length) : field;
  if (ctx.hidden(entity, typeId).has(key)) return null;
  const resolved = resolve(info, value, ctx);
  return { label: info.label, type: resolved.type, value: resolved.value };
}

// Field values of a snapshot (a deleted item's last values, a created record's first ones).
export function snapshotFields(snapshot: unknown, ctx: HistoryContext, entity: { type: HistoryEntity; typeId?: string | null }): FieldChange[] {
  const entry = toChangeEntry({ id: "snapshot", action: "CREATE", entityType: entity.type, entityId: "", before: null, after: snapshot, diff: null, metadata: null, userId: null, createdAt: new Date(0) }, ctx, entity);
  return entry?.changes ?? [];
}

export function toChangeEntry(row: AuditRowLike, ctx: HistoryContext, entity: { type: HistoryEntity; typeId?: string | null }): ChangeEntry | null {
  const recorded = String(row.action ?? "").toUpperCase();
  // An added document is a change to its application, not a new application.
  const action = row.entityType === "APPLICATION_DOCUMENT" ? "UPDATE" : ACTION_ALIASES[recorded] ?? recorded;
  if (!SHOWN_ACTIONS.has(action)) return null;
  const raw = rawChanges(row, action);
  if (!raw) return null;
  const hidden = ctx.hidden(entity.type, entity.typeId ?? null);
  const changes: FieldChange[] = [];
  for (const change of raw) {
    const info = fieldInfo(entity.type, change.field, ctx);
    if (!info) continue;
    const key = change.field.startsWith("customFields.") ? change.field.slice("customFields.".length) : change.field;
    if (hidden.has(key)) continue;
    const after = resolve(info, change.after, ctx);
    if (change.beforeUnknown) {
      changes.push({ field: change.field, label: info.label, type: after.type, beforeUnknown: true, after: after.value });
      continue;
    }
    const before = resolve(info, change.before, ctx);
    if (JSON.stringify(before.value) === JSON.stringify(after.value)) continue;
    changes.push({ field: change.field, label: info.label, type: after.type, before: before.value, after: after.value });
  }
  if (!changes.length && (action === "UPDATE" || action === "ASSIGN" || action === "AUTOMATION_UPDATE")) return null;
  const metadata = asObject(row.metadata) ?? {};
  const source = withSourceLabel(normalizeStoredSource(metadata, row.diff), ctx);
  const by = describeChangeSource(source, row.userId && metadata.actor !== "SYSTEM" ? ctx.users.get(row.userId) : null, {
    isAdmin: ctx.isAdmin,
    impersonator: metadata.impersonatedBy ? ctx.users.get(String(metadata.impersonatedBy)) : null,
  });
  const shownAction = action === "ASSIGN" || action === "AUTOMATION_UPDATE" ? "UPDATE" : (action as ChangeEntry["action"]);
  return { id: row.id, at: iso(row.createdAt), action: shownAction, by, reason: reasonOf(row, action, ctx), changes };
}

// Newest first in, newest first out. Rows from one save (same actor, within `windowMs`) become
// one item; an older CREATE absorbs the updates right after it. Per field the oldest "before"
// and the newest "after" are kept.
export function groupChangeEntries(entries: ChangeEntry[], windowMs = 2000): ChangeEntry[] {
  const groups: ChangeEntry[] = [];
  const solo = new Set(["DELETE", "MERGE", "UNMERGE", "RESTORE"]);
  for (const entry of entries) {
    const last = groups[groups.length - 1];
    const joinable = !!last
      && last.by.kind === entry.by.kind && last.by.text === entry.by.text
      && Math.abs(Date.parse(last.at) - Date.parse(entry.at)) <= windowMs
      && !solo.has(last.action) && !solo.has(entry.action) && last.action !== "CREATE";
    if (!joinable) {
      groups.push({ ...entry, changes: entry.changes.map((change) => ({ ...change })) });
      continue;
    }
    for (const change of entry.changes) {
      const existing = last.changes.find((item) => item.field === change.field);
      if (!existing) last.changes.push({ ...change });
      else if (change.beforeUnknown) { delete existing.before; existing.beforeUnknown = true; }
      else existing.before = change.before;
    }
    if (entry.action === "CREATE") last.action = "CREATE";
    last.reason = last.reason ?? entry.reason;
  }
  return groups;
}

export function historyContextFrom(parts: Partial<Omit<HistoryContext, "hidden" | "clean" | "isAdmin">> & { user: HistoryUser; leadName?: string | null }): HistoryContext {
  const cache = new Map<string, Set<string>>();
  return {
    isAdmin: !!(parts.user.isTenantAdmin || parts.user.isPlatformAdmin),
    phoneCountry: parts.phoneCountry ?? "IN",
    phoneDisplayFormat: parts.phoneDisplayFormat ?? "DASHED",
    users: parts.users ?? new Map(),
    leadStatuses: parts.leadStatuses ?? new Map(),
    stages: parts.stages ?? new Map(),
    opportunityTypes: parts.opportunityTypes ?? new Map(),
    activityTypes: parts.activityTypes ?? new Map(),
    records: parts.records ?? new Map(),
    hiddenRecords: parts.hiddenRecords ?? new Set(),
    customFields: parts.customFields ?? new Map(),
    sourceLabels: parts.sourceLabels ?? new Map(),
    names: parts.names ?? new Map(),
    clean: (value) => hideContactsInValue(parts.user as any, value, parts.leadName),
    hidden(entity, typeId) {
      if (entity === "CASE") return new Set([...this.hidden("LEAD", null)].map((field) => CASE_LEAD_FIELDS[field]).filter(Boolean));
      if (entity === "NOTE" || entity === "TASK") return new Set();
      const key = `${entity}:${typeId ?? ""}`;
      if (!cache.has(key)) {
        const permissions = fieldPermissionMap(parts.user as any, PERMISSION_MODULE[entity], typeId);
        cache.set(key, new Set(Object.entries(permissions).filter(([, access]) => access === "hidden").map(([field]) => field)));
      }
      return cache.get(key)!;
    },
  };
}

function idsOf(row: AuditRowLike, field: string) {
  const out: string[] = [];
  const push = (value: unknown) => { if (typeof value === "string" && value) out.push(value); };
  const diff = asObject(row.diff);
  push(asObject(row.before)?.[field]);
  push(asObject(row.after)?.[field]);
  push(asObject(diff?.[field])?.before);
  push(asObject(diff?.[field])?.after);
  push(asObject(diff?.fields)?.[field]);
  return out;
}

// Where the names behind a history's ids are kept.
const NAME_SOURCES: Partial<Record<string, Array<{ field: string; table: string }>>> = {
  CASE: [{ field: "statusId", table: "CaseStatus" }, { field: "priorityId", table: "CasePriority" }, { field: "typeId", table: "CaseType" }, { field: "queueId", table: "CaseQueue" }],
  APPLICATION: [{ field: "programId", table: "Program" }, { field: "stageId", table: "ApplicationStage" }],
  TASK: [{ field: "queueId", table: "Team" }],
};

async function loadHistoryNames(tenantId: string, rows: AuditRowLike[]): Promise<Map<string, string>> {
  const wanted = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.entityType === "APPLICATION_DOCUMENT") wanted.set("ApplicationDocument", (wanted.get("ApplicationDocument") ?? new Set()).add(row.entityId));
    for (const { field, table } of NAME_SOURCES[row.entityType] ?? []) for (const id of idsOf(row, field)) wanted.set(table, (wanted.get(table) ?? new Set()).add(id));
  }
  const found = await Promise.all([...wanted].map(([table, ids]) =>
    query<{ id: string; name: string }>(`select id::text as id, name from "${table}" where "tenantId"::text = $1 and id::text = any($2::text[])`, [tenantId, [...ids]])));
  return new Map(found.flat().map((item) => [item.id, item.name]));
}

const LEGACY_SOURCE_TABLES: Record<string, string> = { AUTOMATION: "AutomationV2", API_KEY: "ApiKey", ASSIGNMENT_RULE: "AssignmentRule" };

// Everything toChangeEntry needs for these rows, in a fixed number of queries (no N+1).
export async function loadHistoryContext(user: HistoryUser, rows: AuditRowLike[], extra: { userIds?: string[]; recordIds?: string[]; leadName?: string | null } = {}): Promise<HistoryContext> {
  const tenantId = user.tenantId;
  const userIds = new Set(extra.userIds ?? []);
  const recordIds = new Set(extra.recordIds ?? []);
  const legacy: Record<string, Set<string>> = { AUTOMATION: new Set(), API_KEY: new Set(), ASSIGNMENT_RULE: new Set() };
  for (const row of rows) {
    if (row.userId) userIds.add(row.userId);
    const impersonator = asObject(row.metadata)?.impersonatedBy;
    if (typeof impersonator === "string") userIds.add(impersonator);
    [...idsOf(row, "ownerId"), ...idsOf(row, "claimedBy")].forEach((id) => userIds.add(id));
    [...idsOf(row, "leadId"), ...idsOf(row, "opportunityId"), ...idsOf(row, "relatedLeadId"), ...idsOf(row, "relatedOpportunityId")].forEach((id) => recordIds.add(id));
    const loser = asObject(row.diff)?.loserId;
    if (typeof loser === "string") recordIds.add(loser);
    const source = normalizeStoredSource(row.metadata, row.diff);
    if (source?.id && !source.label && legacy[source.kind]) legacy[source.kind].add(source.id);
  }
  if (!tenantId) return historyContextFrom({ user });
  const byIds = <T extends Record<string, any>>(sql: string, ids: Set<string>) =>
    (ids.size ? query<T>(sql, [tenantId, [...ids]]) : Promise.resolve([] as T[]));
  // The viewer's own record scope decides whether a linked record's name may be shown.
  const scopedRecords = <T extends Record<string, any>>(type: "LEAD" | "OPPORTUNITY", table: string, nameColumn: string, ids: Set<string>) => {
    if (!ids.size) return Promise.resolve([] as T[]);
    const scope: string[] = [];
    const values: unknown[] = [tenantId, [...ids]];
    applyRecordScopeClause(scope, values, user as any, type, 1);
    if (!canUseModule(user as any, type === "LEAD" ? "leads" : "opportunities", "read")) scope.push("false");
    return query<T>(
      `select id, ${nameColumn} as name, ${type === "OPPORTUNITY" ? '"opportunityTypeId"' : "null"} as "typeId", (${scope.length ? scope.join(" and ") : "true"}) as "canOpen" from "${table}" where "tenantId" = $1 and id = any($2::text[])`,
      values,
    );
  };
  const [users, statuses, opportunityTypes, activityTypes, fields, leads, opportunities, phoneSettings, ...legacyRows] = await Promise.all([
    byIds<{ id: string; name: string | null; email: string | null }>(`select id, name, email from "User" where "tenantId" = $1 and id = any($2::text[])`, userIds),
    listLeadStatusesForTenant(user as any, { includeInactive: true }).catch(() => []),
    listOpportunityTypesForTenant(user as any).catch(() => []),
    listActivityTypesForTenant(user as any).catch(() => []),
    query<{ object: string; key: string; label: string; type: string; options: unknown }>(
      `select od.name as object, fd.key, fd.label, fd.type, fd.options
         from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
        where fd."tenantId" = $1 and fd."isCustom" = true and od.name in ('lead', 'opportunity', 'activity', 'application')
        order by fd."deletedAt" desc nulls first`,
      [tenantId],
    ),
    scopedRecords<{ id: string; name: string; typeId: string | null; canOpen: boolean }>("LEAD", "Lead", "name", recordIds),
    scopedRecords<{ id: string; name: string; typeId: string | null; canOpen: boolean }>("OPPORTUNITY", "Opportunity", "title", recordIds),
    getTenantPhoneSettings(tenantId),
    ...Object.entries(legacy).map(([kind, ids]) => byIds<{ id: string; name: string }>(`select id, name from "${LEGACY_SOURCE_TABLES[kind]}" where "tenantId" = $1 and id = any($2::text[])`, ids).then((list) => list.map((item) => [`${kind}:${item.id}`, item.name] as const))),
  ]);
  const names = await loadHistoryNames(tenantId, rows);
  const customFields = new Map<string, CustomFieldInfo>();
  for (const field of fields) {
    const key = `${field.object.toUpperCase()}:${field.key}`;
    if (customFields.has(key)) continue; // an active field wins over a deleted one with the same key
    const options = (Array.isArray(field.options) ? field.options : []).map((option: any) =>
      typeof option === "string" ? { value: option, label: option } : { value: String(option?.value ?? option?.label ?? ""), label: String(option?.label ?? option?.value ?? "") });
    customFields.set(key, { label: field.label, type: field.type, options });
  }
  // A closed lead's name is known where this person has an opportunity of it; it stays without a link.
  const contactNames = await contactLeadNames(user as any, leads.filter((item) => !item.canOpen).map((item) => item.id));
  return historyContextFrom({
    user,
    leadName: extra.leadName,
    names,
    phoneCountry: phoneSettings.defaultPhoneCountry,
    phoneDisplayFormat: phoneSettings.phoneDisplayFormat,
    users: new Map(users.map((item) => [item.id, { name: item.name, email: item.email }])),
    leadStatuses: new Map((statuses as any[]).map((status) => [status.key, status.label])),
    stages: new Map((opportunityTypes as any[]).flatMap((type) => [...(type.stages ?? []), ...(type.archivedStages ?? [])].map((stage: any) => [stage.id, stage.label || stage.name || stage.id]))),
    opportunityTypes: new Map((opportunityTypes as any[]).map((type) => [type.id, type.name])),
    activityTypes: new Map((activityTypes as any[]).map((type) => [type.id, type.name])),
    records: new Map([
      ...leads.map((item) => ({ ...item, name: isFieldHidden(user as any, "leads", "name") ? "name hidden" : item.name })),
      ...opportunities.map((item) => ({ ...item, name: isFieldHidden(user as any, "opportunities", "title", item.typeId) ? "name hidden" : item.name })),
    ].filter((item) => item.canOpen).map((item) => [item.id, item.name] as const).concat([...contactNames])),
    hiddenRecords: new Set([...leads, ...opportunities].filter((item) => !item.canOpen).map((item) => item.id)),
    customFields,
    sourceLabels: new Map(legacyRows.flat()),
  });
}
