import { createObjectDefinition } from "@/lib/repositories/object-definitions";
import { randomUUID } from "crypto";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { listOpportunityTypesForTenant } from "@/lib/repositories/opportunities-postgres";
import { runAutomationsForEvent } from "@/lib/repositories/automations-postgres";
import { formatTenantDate, getTenantTimeZone, withWorkspaceTimes } from "@/lib/server/date-format";
import { enqueueWebhookEvent } from "@/lib/server/webhook-outbox";
import { enqueueAppEvent } from "@/lib/server/marketplace-events";
import { invalidateReportRollupsForTenant } from "@/lib/server/report-rollups";
import { applyFilterCondition, assertFilterGroupsSupported, buildGroupedFilterClause, escapeLike, normalizeFilterGroups, type FilterColumnEntry, type FilterValueKind } from "@/lib/query-filters";
import { substituteUserTokens } from "@/lib/server/user-token-filters";
import { deniedTypeIds } from "@/lib/template-actions";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { isLeadPhoneHiddenFor, maskCustomFieldsForUser, maskFieldsForUser, restoreCallNumberLines, sanitizeWritePayload, stripCallNumberLines } from "@/lib/server/field-permissions";
import { freeTextFilters, hideFilterColumns, mayBeHiddenNumber, searchableName, searchableText, searchClause } from "@/lib/server/list-filters";
import { hideContactsInText, isFieldHidden, maskHistoryValue, restoreContactsInText } from "@/lib/server/record-privacy";
import { heldNoteIds, heldNotesSql, readableNotesSql, withReadableNotes } from "@/lib/server/merged-fields";
import { canUseModule } from "@/lib/module-access";
import { aboutClosedLead, searchableNotesSql } from "@/lib/server/closed-numbers";
import { closeLinkedRecords, contactLeadSql } from "@/lib/server/open-links";
import { addOpenLeadClause, applyRecordScopeClause, recordAccessLevel } from "@/lib/server/record-scope";
import { appendWhere } from "@/lib/repositories/leads-postgres";
import { loadCustomFieldValues, saveCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { writeAuditRow } from "@/lib/server/audit-write";
import { withTransaction } from "@/lib/db/transaction";
import { cleanSource, messageProviderSource, userIdForWrite, type ChangeSource } from "@/lib/change-source";

type TenantUser = {
  id: string;
  tenantId: string | null;
  apiKeyId?: string;
  isImpersonating?: boolean;
  impersonatedBy?: string | null;
  changeSource?: ChangeSource | null;
  teamId?: string | null;
  recordScopeActorId?: string | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[] | null;
};

// F03 fix (WP04, slice 3): masks the activity's own fields per its activity-type field-
// permission config, AND the embedded lead/opportunity summaries hydrateActivities attaches --
// those come from a direct raw fetch (rowsByIds) that bypasses leads-postgres.ts/
// opportunities-postgres.ts's own masking entirely, so without this an activity list/detail
// view would leak a hidden Lead/Opportunity field through the embedded card even after those
// two repositories were fixed directly.
export function maskActivityForUser(user: TenantUser, item: any) {
  const masked = maskCustomFieldsForUser(user, "activities", maskFieldsForUser(user, "activities", item, item.typeId), item.typeId);
  if (masked.lead) masked.lead = maskFieldsForUser(user, "leads", masked.lead);
  if (masked.opportunity) masked.opportunity = maskFieldsForUser(user, "opportunities", masked.opportunity, masked.opportunity.opportunityTypeId);
  // A call activity's notes carry the From/To numbers; hidden with the lead phone field.
  // A disposition's own outcome (outcomeLabel) follows the Outcome field's permission.
  if (masked.outcomeHidden || (masked.outcomeLabel && fieldPermissionMap(user, "activities", item.typeId).outcome === "hidden")) delete masked.outcomeLabel;
  // (So do those of a call on a lead this person can't open: withReadableNotes, before this.)
  if (isLeadPhoneHiddenFor(user) && typeof masked.notes === "string") masked.notes = stripCallNumberLines(masked.notes);
  // Numbers and addresses someone typed, and the saved changes of this activity (23 Dec 2026).
  if (typeof masked.notes === "string") masked.notes = hideContactsInText(user, masked.notes);
  if (Array.isArray(masked.auditEvents)) {
    masked.auditEvents = masked.auditEvents.map((event: any) => ({
      ...event,
      before: maskHistoryValue(user, "ACTIVITY", event.before, item.typeId ?? null),
      after: maskHistoryValue(user, "ACTIVITY", event.after, item.typeId ?? null),
      diff: maskHistoryValue(user, "ACTIVITY", event.diff, item.typeId ?? null),
    }));
  }
  return masked;
}

type ActivityFilterCondition = {
  field: string;
  operator?: string;
  value: string | number | boolean | null;
};

// Real bug found and fixed while unifying this with Lead/Opportunity's own filter builders:
// this used to be a single flat {conditions, logic} object whose `logic` was silently ignored
// entirely (buildWhere always ANDed every condition together no matter what) -- now an array of
// real, independent groups, each with its own honored AND/OR logic, matching Lead/Opportunity's
// own LeadFilterInput[]/FilterInput[] shape exactly (see buildGroupedFilterClause,
// query-filters.ts). A bare condition (no `conditions` array) is still accepted as its own
// one-condition group, so an older flat {conditions, logic} caller still works unchanged.
type ActivityFilterInput =
  | ActivityFilterCondition
  | {
      logic?: "AND" | "OR";
      conditions?: ActivityFilterCondition[];
    };

export const ACTIVITY_COLUMNS =
  'id, "tenantId", "typeId", "leadId", "opportunityId", outcome, notes, "dueAt", "completedAt", "slaStatus", "slaTarget", "isRecurring", "recurrenceRule", "seriesId", "createdAt", "updatedAt", "createdBy", "createdSource", "updatedBy", "updatedSource"';

const ACTIVITY_FILTER_COLUMNS = new Map<string, { column: string; kind: FilterValueKind }>([
  ["typeId", { column: "typeId", kind: "select" }],
  ["leadId", { column: "leadId", kind: "text" }],
  ["opportunityId", { column: "opportunityId", kind: "text" }],
  ["outcome", { column: "outcome", kind: "select" }],
  ["notes", { column: "notes", kind: "text" }],
  ["dueAt", { column: "dueAt", kind: "date" }],
  ["completedAt", { column: "completedAt", kind: "date" }],
  ["slaStatus", { column: "slaStatus", kind: "select" }],
  ["createdBy", { column: "createdBy", kind: "user" }],
  ["createdAt", { column: "createdAt", kind: "date" }],
  ["updatedAt", { column: "updatedAt", kind: "date" }],
]);

// Activity types the CRM creates itself (voice bot plan wave A, migration 0141). Nobody can pick
// them by hand; on their activities only notes and custom fields can be edited. Each voice bot
// adds its own (systemKey VOICE_BOT, one per bot).
export const SYSTEM_ACTIVITY_TYPES = {
  CALL: { name: "Call", icon: "Phone", color: "#3b82f6" },
  EMAIL: { name: "Email", icon: "Mail", color: "#8b5cf6" },
  WHATSAPP: { name: "WhatsApp", icon: "MessageCircle", color: "#22c55e" },
  SMS: { name: "SMS", icon: "MessageSquare", color: "#f59e0b" },
  PAGE_VISIT: { name: "Page Visit", icon: "Globe", color: "#0ea5e9" },
  // A form submitted again by someone who is already a lead.
  FORM_SUBMISSION: { name: "Form submission", icon: "FileCheck", color: "#22c55e" },
  // Every call outcome logged with the Disposition button (16 Dec 2026, migration 0206).
  CALL_DISPOSITION: { name: "Call Disposition", icon: "ClipboardCheck", color: "#0ea5e9" },
} as const;
export type SystemActivityKey = keyof typeof SYSTEM_ACTIVITY_TYPES;

type CoreActivityType = { name: string; icon: string; color: string; defaultOutcome: string; defaultSLA: number | null; order: number; systemKey?: SystemActivityKey };

// "Call (logged manually)" and "Email (logged manually)" were removed (owner decision, 16 Dec 2026;
// migration 0206 deleted them and their activities). A call's outcome is logged with Disposition.
const CORE_ACTIVITY_TYPES: CoreActivityType[] = [
  { name: "Call", icon: "Phone", color: "#3b82f6", defaultOutcome: "FOLLOW_UP_NEEDED", defaultSLA: 60, order: 0, systemKey: "CALL" },
  { name: "Email", icon: "Mail", color: "#8b5cf6", defaultOutcome: "SUCCESS", defaultSLA: null, order: 2, systemKey: "EMAIL" },
  { name: "WhatsApp", icon: "MessageCircle", color: "#22c55e", defaultOutcome: "SUCCESS", defaultSLA: null, order: 4, systemKey: "WHATSAPP" },
  { name: "SMS", icon: "MessageSquare", color: "#f59e0b", defaultOutcome: "SUCCESS", defaultSLA: null, order: 5, systemKey: "SMS" },
  { name: "Meeting", icon: "Calendar", color: "#10b981", defaultOutcome: "SUCCESS", defaultSLA: 1440, order: 6 },
  { name: "Page Visit", icon: "Globe", color: "#0ea5e9", defaultOutcome: "SUCCESS", defaultSLA: null, order: 7, systemKey: "PAGE_VISIT" },
  { name: "Form Submitted", icon: "FileCheck", color: "#22c55e", defaultOutcome: "SUCCESS", defaultSLA: null, order: 8 },
  { name: "Automation Activity", icon: "Workflow", color: "#f97316", defaultOutcome: "SUCCESS", defaultSLA: null, order: 9 },
  { name: "Lead Captured", icon: "UserPlus", color: "#14b8a6", defaultOutcome: "SUCCESS", defaultSLA: null, order: 10 },
];

function tenantWhere(user: TenantUser, values: unknown[]) {
  if (user.tenantId) {
    values.push(user.tenantId);
    return `"tenantId" = $${values.length}`;
  }
  return '"tenantId" is null';
}

// Record access for activities (decision confirmed 2026-10-02: "linked records only").
// Activities have no owner of their own: a user whose role is OWN or TEAM sees an activity only
// when its linked lead or opportunity is one they can see (owned, team, or shared with them --
// the same rule as leads/opportunities, record-scope.ts). Unlinked activities are visible only
// to ALL-access roles. Before this, no scope was applied at all and every OWN/TEAM user saw
// every activity in the tenant. `activityRef` qualifies the Activity table in the caller's query.
export function applyActivityScopeClause(clauses: string[], values: unknown[], user: TenantUser, tenantIdParam: number | null, activityRef = '"Activity"') {
  // Permission template actions (16 Dec 2026): activities of a type whose View isn't allowed are
  // left out wherever activities are read (lists, the record feed, search, exports).
  const hiddenTypes = deniedTypeIds(user as any, "activities", "view");
  if (hiddenTypes.length) {
    values.push(hiddenTypes);
    clauses.push(`(${activityRef}."typeId" is null or ${activityRef}."typeId"::text <> all($${values.length}::text[]))`);
  }
  if (recordAccessLevel(user) === "ALL") return;
  const leadScope: string[] = [];
  applyRecordScopeClause(leadScope, values, user, "LEAD", tenantIdParam, "scope_l");
  const opportunityScope: string[] = [];
  applyRecordScopeClause(opportunityScope, values, user, "OPPORTUNITY", tenantIdParam, "scope_o");
  const tenantOf = (alias: string) => (tenantIdParam ? `${alias}."tenantId" = $${tenantIdParam}` : `${alias}."tenantId" is null`);
  clauses.push(
    `((${activityRef}."leadId" is not null and exists (select 1 from "Lead" scope_l where scope_l.id = ${activityRef}."leadId" and ${tenantOf("scope_l")} and ${leadScope.join(" and ")}))` +
      ` or (${activityRef}."opportunityId" is not null and exists (select 1 from "Opportunity" scope_o where scope_o.id = ${activityRef}."opportunityId" and ${tenantOf("scope_o")} and ${opportunityScope.join(" and ")})))`,
  );
}

export function buildWhere(user: TenantUser, filters: ActivityFilterInput[] | ActivityFilterInput | null) {
  const values: unknown[] = [];
  const clauses = [tenantWhere(user, values)];
  applyActivityScopeClause(clauses, values, user, user.tenantId ? values.length : null);
  // Notes are free text: a filter on them follows the search box's rules for hidden numbers and emails.
  // The words of a message held back from this person (merged-fields.ts) count as no notes.
  const readable = readableNotesSql(user, '"notes"');
  const withNotes = (expression: string) => {
    const columns: Map<string, FilterColumnEntry> = expression === '"notes"' ? ACTIVITY_FILTER_COLUMNS : new Map<string, FilterColumnEntry>([...ACTIVITY_FILTER_COLUMNS, ["notes", { column: "notes", kind: "text", expression }]]);
    return freeTextFilters(user, hideFilterColumns(user, "activities", columns), filters, { notes: {} });
  };
  let shown = withNotes(readable);
  // The rule for closed leads adds values of its own, and an unused value is an error. So it is added only when
  // the notes are really read: not when they are hidden, or the condition was closed by the rules above.
  const notes = shown.columns.get("notes");
  const reads: string[] = [];
  if (notes && !notes.hidden) buildGroupedFilterClause(reads, [], shown.groups, new Map([["notes", notes]]));
  if (reads.length) shown = withNotes(searchableNotesSql(user as any, values, readable));
  buildGroupedFilterClause(clauses, values, shown.groups, shown.columns);
  return { sql: `where ${clauses.join(" and ")}`, values };
}

// OWN/TEAM users must link an activity to a lead or opportunity they can see; otherwise it would
// disappear from their own view as soon as it was saved (decision 2026-10-02). ALL-access roles
// may still log unlinked activities; a record they link must exist in their workspace (27 Dec 2026).
// `stored`: the links the activity has already. Sent back unchanged they are no new link.
async function assertActivityLinksAllowed(user: TenantUser, leadId: unknown, opportunityId: unknown, system = false, stored?: { leadId?: unknown; opportunityId?: unknown }) {
  if (stored && (leadId || null) === (stored.leadId || null) && (opportunityId || null) === (stored.opportunityId || null)) return;
  const seesAll = recordAccessLevel(user) === "ALL";
  if (seesAll && (system || (!leadId && !opportunityId))) return;
  if (!leadId && !opportunityId) throw new Error("ACTIVITY_LINK_REQUIRED");
  for (const [table, recordType, id] of [["Lead", "LEAD", leadId], ["Opportunity", "OPPORTUNITY", opportunityId]] as const) {
    if (!id || (seesAll && stored && id === (table === "Lead" ? stored.leadId : stored.opportunityId))) continue;
    if (!system && !canUseModule(user as any, table === "Lead" ? "leads" : "opportunities", "read")) throw new Error("ACTIVITY_RECORD_NOT_ACCESSIBLE");
    const values: unknown[] = [id];
    const clauses = ['id = $1'];
    let tenantIdParam: number | null = null;
    if (user.tenantId) {
      values.push(user.tenantId);
      tenantIdParam = values.length;
      clauses.push(`"tenantId" = $${tenantIdParam}`);
    } else {
      clauses.push('"tenantId" is null');
    }
    applyRecordScopeClause(clauses, values, user, recordType, tenantIdParam);
    const visible = await queryOne<{ id: string }>(`select id from "${table}" where ${clauses.join(" and ")} limit 1`, values);
    if (visible) continue;
    // A call the CRM logs from an opportunity is also its lead's, though the caller can't open that lead
    // (27 Dec 2026). The opportunity itself is checked next.
    const onOwnLead = system && table === "Lead" && opportunityId && user.tenantId
      && (await queryOne(`select id from "Opportunity" where id = $1 and "leadId" = $2 and "tenantId" = $3`, [opportunityId, id, user.tenantId]));
    if (!onOwnLead) throw new Error("ACTIVITY_RECORD_NOT_ACCESSIBLE");
  }
}

export async function getObjectId(user: TenantUser, client?: Queryable) {
  const existing = await queryOne<{ id: string }>(
    `select id from "ObjectDefinition" where name = 'activity' and ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'} limit 1`,
    user.tenantId ? [user.tenantId] : [],
    client,
  );
  if (existing?.id) return existing.id;
  return createObjectDefinition(user.tenantId, "activity", "Activity", client);
}

export async function listActivityTypesForTenant(user: TenantUser) {
  async function fetchTypes() {
    return query<any>(
      `select id, name, icon, color, "defaultOutcome", "defaultSLA", "isActive", "systemKey", "isSystem", "createdAt", "updatedAt"
       from "ActivityType"
       where ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'}
       order by "order" asc`,
      user.tenantId ? [user.tenantId] : [],
    );
  }

  let data = await fetchTypes();
  if (user.tenantId) {
    const objectId = await getObjectId(user);
    const existingNames = new Set(data.map((item) => String(item.name).toLowerCase()));
    const existingSystemKeys = new Set(data.map((item) => item.systemKey).filter(Boolean));
    // System types are matched by their key, others by name. A name another type already uses
    // is left alone (ensureSystemActivityType gives that system type another name when needed).
    const missing = CORE_ACTIVITY_TYPES.filter((item) => (item.systemKey ? !existingSystemKeys.has(item.systemKey) : !existingNames.has(item.name.toLowerCase())));
    const now = new Date().toISOString();
    for (const item of missing) {
      await execute(
        `insert into "ActivityType" (id, "tenantId", "objectId", name, icon, color, "defaultOutcome", "defaultSLA", "order", "isActive", "systemKey", "isSystem", "createdAt", "updatedAt")
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10, $11, $12, $12)
         on conflict do nothing`,
        [randomUUID(), user.tenantId, objectId, item.name, item.icon, item.color, item.defaultOutcome, item.defaultSLA, item.order, item.systemKey ?? null, !!item.systemKey, now],
      );
    }
    if (missing.length) data = await fetchTypes();
  }

  return data.map((item) => ({ ...item, isSystem: !!item.isSystem, defaultSLA: item.defaultSLA ?? null, description: null }));
}

// The id of a system activity type, created on first use. If a hand-made type already has the
// name (one the 0141 rename couldn't move), the system type is called "<name> (system)".
export async function ensureSystemActivityType(user: TenantUser, key: SystemActivityKey, client?: Queryable) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const lookup = () => queryOne<{ id: string }>(`select id from "ActivityType" where "tenantId" = $1 and "systemKey" = $2 limit 1`, [user.tenantId, key], client);
  const existing = await lookup();
  if (existing) return existing.id;
  const definition = SYSTEM_ACTIVITY_TYPES[key];
  const objectId = await getObjectId(user, client);
  for (const name of [definition.name, `${definition.name} (system)`]) {
    const created = await queryOne<{ id: string }>(
      `insert into "ActivityType" (id, "tenantId", "objectId", name, icon, color, "defaultOutcome", "defaultSLA", "order", "isActive", "systemKey", "isSystem", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, 'SUCCESS', null, 100, true, $7, true, now(), now())
       on conflict do nothing
       returning id`,
      [randomUUID(), user.tenantId, objectId, name, definition.icon, definition.color, key],
      client,
    );
    if (created) return created.id;
    // Another request may have created it a moment ago.
    const winner = await lookup();
    if (winner) return winner.id;
  }
  throw new Error("ACTIVITY_TYPE_INSERT_FAILED");
}

async function activityTypeOf(user: TenantUser, typeId: unknown, client?: Queryable) {
  if (!typeId) return null;
  return queryOne<{ id: string; isSystem: boolean; systemKey: string | null }>(
    `select id, "isSystem", "systemKey" from "ActivityType" where id = $1 and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'} limit 1`,
    user.tenantId ? [String(typeId), user.tenantId] : [String(typeId)],
    client,
  );
}

// Activities of system types are created by the CRM only (decision 9).
export async function assertActivityTypeSelectable(user: TenantUser, typeId: unknown) {
  const type = await activityTypeOf(user, typeId);
  if (!type) throw new Error("ACTIVITY_TYPE_NOT_FOUND");
  if (type.isSystem) throw new Error("ACTIVITY_TYPE_SYSTEM");
}

// Whether the lead has a number that can be dialled, for "Call" in a list. The number itself isn't sent:
// the server dials from the record.
const LEAD_CAN_BE_CALLED = `(coalesce(phone, '') <> '' and "phoneReviewReason" is null) as "canBeCalled"`;

async function rowsByIds(table: string, columns: string, ids: string[], tenantId?: string | null) {
  if (!ids.length) return [];
  return query<any>(
    `select ${columns} from "${table}" where id = any($1::text[])${tenantId ? ' and "tenantId" = $2' : ""}`,
    tenantId ? [ids, tenantId] : [ids],
  );
}

// What a logged disposition's activity says as its outcome: "Follow up › Call back later". Read from the
// disposition itself, so rows logged before this existed show it too; when its outcome has since been
// deleted, from the "Outcome:" line its notes start with. Not stored in the activity's own `outcome`,
// which holds call and message results that reports count.
export async function loadDispositionOutcomes(tenantId: string | null, activities: Array<{ id: string; notes?: string | null }>): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  if (!activities.length) return labels;
  for (const activity of activities) {
    const line = /^Outcome: (.+)$/m.exec(activity.notes ?? "")?.[1]?.trim();
    if (line) labels.set(activity.id, line.replace(" > ", " › "));
  }
  const rows = await query<{ activityId: string; name: string; parentName: string | null }>(
    `select cd."dispositionActivityId" as "activityId", o.name, parent.name as "parentName"
       from "CallDisposition" cd
       join "DispositionOutcome" o on o.id = cd."dispositionOutcomeId"
       left join "DispositionOutcome" parent on parent.id = o."parentOutcomeId"
      where cd."dispositionActivityId" = any($1::text[]) and cd."tenantId" is not distinct from $2`,
    [activities.map((activity) => activity.id), tenantId],
  );
  for (const row of rows ?? []) labels.set(row.activityId, row.parentName ? `${row.parentName} › ${row.name}` : row.name);
  return labels;
}

async function hydrateActivities(user: TenantUser, activities: any[]) {
  const leadIds = [...new Set(activities.map((item) => item.leadId).filter(Boolean))];
  const opportunityIds = [...new Set(activities.map((item) => item.opportunityId).filter(Boolean))];
  const userIds = [...new Set(activities.map((item) => item.createdBy).filter(Boolean))];
  const activityIds = activities.map((item) => item.id);
  const [types, users, leads, opportunities, audits, opportunityTypes, customValues] = await Promise.all([
    listActivityTypesForTenant(user),
    rowsByIds("User", "id, name, email", userIds),
    rowsByIds("Lead", 'id, name, email, company, status, source, score, "ownerId", "createdAt", "updatedAt", ' + LEAD_CAN_BE_CALLED, leadIds, user.tenantId),
    rowsByIds("Opportunity", 'id, "leadId", "opportunityTypeId", "stageId", title, amount, priority, "ownerId", "createdAt", "updatedAt"', opportunityIds, user.tenantId),
    activityIds.length
      ? query<any>(
          `select id, action, "entityId", diff, before, after, "createdAt", "userId"
           from "AuditLog"
           where "entityType" = 'ACTIVITY' and "entityId" = any($1::text[])${user.tenantId ? ' and "tenantId" = $2' : ""}
           order by "createdAt" desc`,
          user.tenantId ? [activityIds, user.tenantId] : [activityIds],
        )
      : [],
    listOpportunityTypesForTenant(user),
    user.tenantId ? loadCustomFieldValues(user.tenantId, "ACTIVITY", activityIds) : Object.assign(new Map<string, Record<string, unknown>>(), { labels: {} as Record<string, string> }),
  ]);
  const typeMap = new Map(types.map((type: any) => [type.id, type]));
  const userMap = new Map(users.map((record: any) => [record.id, record]));
  // Last editors and audit authors who didn't create the activity would otherwise show as
  // "Unknown User".
  const knownIds = new Set(userMap.keys());
  const otherAuthorIds = [...new Set([...activities.map((item) => item.updatedBy), ...audits.map((entry: any) => entry.userId)].filter((id) => id && !knownIds.has(id)))] as string[];
  for (const record of await rowsByIds("User", "id, name, email", otherAuthorIds, user.tenantId)) userMap.set(record.id, record);
  const dispositionOutcomes = await loadDispositionOutcomes(user.tenantId, activities.filter((item) => (typeMap.get(item.typeId) as any)?.systemKey === "CALL_DISPOSITION"));
  const leadMap = new Map(leads.map((record: any) => [record.id, record]));
  const stageMap = new Map(opportunityTypes.flatMap((type: any) => (type.stages ?? []).map((stage: any) => [stage.id, stage])));
  const typeById = new Map(opportunityTypes.map((type: any) => [type.id, type]));
  const opportunityMap = new Map(opportunities.map((record: any) => [record.id, {
    ...record,
    stage: stageMap.get(record.stageId) ?? null,
    opportunityType: typeById.get(record.opportunityTypeId) ?? null,
  }]));
  const auditByActivityId = new Map<string, any[]>();
  for (const entry of audits) {
    const existing = auditByActivityId.get(entry.entityId) ?? [];
    existing.push({ ...entry, user: userMap.get(entry.userId) ?? { name: "Unknown User", email: "" } });
    auditByActivityId.set(entry.entityId, existing);
  }

  return activities.map((item) => ({
    ...item,
    ...(dispositionOutcomes.has(item.id) ? { outcomeLabel: dispositionOutcomes.get(item.id) } : {}),
    duration: null,
    customFields: customValues.get(item.id) ?? {},
    customFieldLabels: Object.fromEntries(Object.keys(customValues.get(item.id) ?? {}).map((key) => [key, customValues.labels[key] ?? key])),
    type: typeMap.get(item.typeId),
    user: userMap.get(item.createdBy) ?? null,
    lead: item.leadId ? leadMap.get(item.leadId) ?? null : null,
    opportunity: item.opportunityId ? opportunityMap.get(item.opportunityId) ?? null : null,
    auditEvents: auditByActivityId.get(item.id) ?? [],
  }));
}

// "Select all N matching" (UI/UX plan B8): the ids of every record the list would show for these
// filters, under the same record access, so a bulk action changes exactly what the count said.
// At most `cap` ids; `truncated` says more match, and callers refuse rather than act on part.
// Whether this user can open the activity (the same access rule as the lists): used by notes
// and record history for an activity.
export async function isActivityVisibleForTenant(user: TenantUser, id: string) {
  const where = buildWhere(user, null);
  const row = await queryOne<{ id: string }>(`select id from "Activity" ${where.sql} and id = $${where.values.length + 1} limit 1`, where.values.concat([id]));
  return !!row;
}

export async function listActivityIdsForTenant(user: TenantUser, filters: ActivityFilterInput[] | ActivityFilterInput | null, cap = 5000) {
  const resolvedFilters = await substituteUserTokens(normalizeFilterGroups(filters) as ActivityFilterInput[], user);
  const where = buildWhere(user, resolvedFilters);
  const rows = await query<{ id: string }>(
    `select id from "Activity" ${where.sql} order by "createdAt" desc limit $${where.values.length + 1}`,
    where.values.concat([cap + 1]),
  );
  return { ids: rows.slice(0, cap).map((row) => row.id), truncated: rows.length > cap, cap };
}

// strictFilters: refuse a filter that can't be applied instead of skipping it (Smart Views).
export type ActivityListOptions = { search?: string | null; sort?: { id: string; desc: boolean } | null; strictFilters?: boolean; extraWhere?: { sql: string; values: unknown[] } | null; };

// Whitelisted sort columns only; anything else is newest first.
const ACTIVITY_SORTS: Record<string, string> = {
  createdAt: '"createdAt"',
  dueAt: '"dueAt"',
  completedAt: '"completedAt"',
  outcome: "lower(outcome)",
  slaStatus: '"slaStatus"',
  type: '(select lower(t.name) from "ActivityType" t where t.id = "Activity"."typeId")',
};

// Notes, or the linked lead's name: only of a lead whose name this person may have, as the list names only those.
export function applyActivitySearch(where: { sql: string; values: unknown[] }, search: string | null | undefined, user: TenantUser) {
  const term = typeof search === "string" ? search.trim() : "";
  if (!term) return where;
  const values = [...where.values, `%${escapeLike(term)}%`];
  const param = `$${values.length}`;
  const mayHaveName = isFieldHidden(user, "leads", "name") ? null : contactLeadSql(user as any, values, "l");
  const held = heldNotesSql(user);
  const byNotes = !isFieldHidden(user, "activities", "notes") && !mayBeHiddenNumber(user, term);
  const notes = byNotes ? searchableNotesSql(user as any, values, "notes") : "notes";
  const clause = searchClause([
    `${param}::text is null`, // never true: keeps the term's type known when every searched field is hidden
    byNotes && `(${searchableText(user, notes)} ilike ${param}${held ? ` and not ${held}` : ""})`,
    !isFieldHidden(user, "leads", "name") && `exists (select 1 from "Lead" l where l.id = "Activity"."leadId" and ${searchableName(user, "l.name")} ilike ${param}${mayHaveName ? ` and ${mayHaveName}` : ""})`,
  ]);
  return { sql: where.sql ? `${where.sql} and ${clause}` : `where ${clause}`, values };
}

export async function listActivitiesForTenant(user: TenantUser, limit: number, filters: ActivityFilterInput[] | ActivityFilterInput | null, page = 1, options: ActivityListOptions = {}) {
  const currentLimit = Math.min(500, Math.max(1, Number.isFinite(limit) ? limit : 100));
  const currentPage = Math.max(1, Number.isFinite(page) ? page : 1);
  const offset = (currentPage - 1) * currentLimit;
  // "Current user/team tokens" -- see the matching comment in leads-postgres.ts's own
  // listLeadsForTenant.
  const resolvedFilters = await substituteUserTokens(normalizeFilterGroups(filters) as ActivityFilterInput[], user);
  if (options.strictFilters) assertFilterGroupsSupported(resolvedFilters, ACTIVITY_FILTER_COLUMNS);
  const where = appendWhere(applyActivitySearch(buildWhere(user, resolvedFilters), options.search, user), options.extraWhere);
  const sortExpression = options.sort?.id && !isFieldHidden(user, "activities", options.sort.id) ? ACTIVITY_SORTS[options.sort.id] : undefined;
  const orderBy = sortExpression ? `${sortExpression} ${options.sort!.desc ? "desc" : "asc"} nulls last, "createdAt" desc` : '"createdAt" desc';
  const [countRow, activities] = await Promise.all([
    queryOne<{ count: number }>(`select count(*)::int as count from "Activity" ${where.sql}`, where.values),
    query<any>(
      `select ${ACTIVITY_COLUMNS} from "Activity" ${where.sql} order by ${orderBy} limit $${where.values.length + 1} offset $${where.values.length + 2}`,
      where.values.concat([currentLimit, offset]),
    ),
  ]);
  const total = countRow?.count ?? 0;
  const hydrated = await hydrateActivities(user, activities);
  return {
    data: (await withReadableNotes(user, await closeLinkedRecords(user as any, hydrated))).map((item) => maskActivityForUser(user, item)),
    meta: { total, page: currentPage, last_page: Math.max(1, Math.ceil(total / currentLimit)), limit: currentLimit },
  };
}

async function createAuditLog(user: TenantUser, action: string, entityId: string, before: unknown, after: unknown, diff: unknown, client?: Queryable) {
  await writeAuditRow(user, { action, entityType: "ACTIVITY", entityId, before, after, diff }, client);
}

// Custom field values arrive as `data` (the record form) or `customFields` (the API), by field key.
// Fields the user's permission template marks hidden or read-only are dropped, as for core fields.
function customFieldInput(user: TenantUser, payload: Record<string, unknown>, typeId: string | null) {
  const value = payload.customFields ?? payload.data;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return sanitizeWritePayload(user, "activities", value as Record<string, unknown>, typeId).sanitized;
}

// `system`: the CRM itself is logging this (a call, a sent message, a page visit), so a system
// activity type is allowed. `linksChecked`: its caller has already decided which record it may be on. People, imports, automations and Next Best Action can't use one.
export async function createActivityForTenant(user: TenantUser, payload: Record<string, unknown>, options: { system?: boolean; linksChecked?: boolean } = {}) {
  if (!options.system) await assertActivityTypeSelectable(user, payload.typeId);
  if (!(options.system && options.linksChecked)) await assertActivityLinksAllowed(user, payload.leadId, payload.opportunityId, options.system);
  const objectId = await getObjectId(user);
  const { dueAt } = await withWorkspaceTimes(user.tenantId, { dueAt: payload.dueAt || null }, ["dueAt"]);
  const now = new Date().toISOString();
  const activity = await queryOne<any>(
    `insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", outcome, notes, "dueAt", "completedAt", "slaStatus", "slaTarget", "isRecurring", "recurrenceRule", "seriesId", "createdBy", "createdAt", "updatedAt", "createdSource")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, null, 'PENDING', null, false, null, null, $10, $11, $11, $12)
     returning ${ACTIVITY_COLUMNS}`,
    [
      randomUUID(),
      user.tenantId,
      objectId,
      payload.typeId,
      payload.leadId || null,
      payload.opportunityId || null,
      payload.outcome || null,
      payload.notes || null,
      dueAt,
      user.id,
      now,
      cleanSource(user.changeSource),
    ],
  );
  if (!activity) throw new Error("ACTIVITY_INSERT_FAILED");
  if (user.tenantId) await saveCustomFieldValues(user.tenantId, "ACTIVITY", activity.id, activity.typeId, customFieldInput(user, payload, activity.typeId));
  const [hydrated] = await hydrateActivities(user, [activity]);
  await createAuditLog(user, "CREATE", activity.id, null, hydrated, null);
  if (hydrated.leadId) {
    await runAutomationsForEvent(user, "ACTIVITY_CREATED", "ACTIVITY", hydrated.id, hydrated).catch(() => undefined);
  }
  if (hydrated.opportunityId) {
    await runAutomationsForEvent(user, "ACTIVITY_CREATED_ON_OPPORTUNITY", "ACTIVITY", hydrated.id, hydrated).catch(() => undefined);
  }
  await enqueueWebhookEvent(user.tenantId, "ACTIVITY_CREATED", hydrated).catch(() => undefined);
  await enqueueAppEvent(user.tenantId, "ACTIVITY_CREATED", hydrated).catch(() => undefined);
  await refreshNbaForActivity(user, hydrated).catch(() => undefined);
  await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
  return maskActivityForUser(user, (await withReadableNotes(user, await closeLinkedRecords(user as any, [hydrated])))[0]);
}

// Event-based NBA refresh (gap checklist: "worker job... plus event-based refresh on
// lead/opportunity/activity/task/communication/scoring changes") -- an Activity logged
// against a Lead/Opportunity is a real signal that record's recommendations may be stale
// (e.g. a just-logged call satisfies what a "call this lead" recommendation was suggesting).
// Dynamic import: next-best-action.ts already imports createActivityForTenant from this
// file, so a static import back would be circular.
async function refreshNbaForActivity(user: TenantUser, hydrated: { leadId?: string | null; opportunityId?: string | null }) {
  const { refreshNextBestActionsForRecord } = await import("@/lib/server/next-best-action");
  if (hydrated.leadId) await refreshNextBestActionsForRecord(user, "LEAD", hydrated.leadId);
  if (hydrated.opportunityId) await refreshNextBestActionsForRecord(user, "OPPORTUNITY", hydrated.opportunityId);
}

// Fields an activity's history shows. Custom fields are compared by key as "customFields.<key>"
// (the same convention as leads), so a custom field edit is part of the same history entry.
const ACTIVITY_HISTORY_FIELDS = ["typeId", "leadId", "opportunityId", "outcome", "notes", "dueAt", "completedAt", "slaStatus", "slaTarget", "isRecurring", "recurrenceRule"];

function comparable(value: unknown) {
  if (value instanceof Date) return value.toISOString();
  if (value === undefined || value === "") return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const time = new Date(value).getTime();
    if (!Number.isNaN(time)) return new Date(time).toISOString();
  }
  return value;
}

function sameValue(a: unknown, b: unknown) {
  return JSON.stringify(comparable(a)) === JSON.stringify(comparable(b));
}

export function activityDiff(before: Record<string, any>, after: Record<string, any>) {
  const result: Record<string, { before: unknown; after: unknown }> = {};
  for (const key of ACTIVITY_HISTORY_FIELDS) {
    if (!sameValue(before[key], after[key])) result[key] = { before: comparable(before[key]), after: comparable(after[key]) };
  }
  const customKeys = new Set([...Object.keys(before.customFields ?? {}), ...Object.keys(after.customFields ?? {})]);
  for (const key of customKeys) {
    const was = before.customFields?.[key] ?? null;
    const now = after.customFields?.[key] ?? null;
    if (!sameValue(was, now)) result[`customFields.${key}`] = { before: was, after: now };
  }
  return Object.keys(result).length ? result : null;
}

function historySnapshot(row: Record<string, any>, customFields: Record<string, unknown> = {}) {
  return { ...Object.fromEntries(ACTIVITY_HISTORY_FIELDS.map((key) => [key, comparable(row[key])])), customFields };
}

export async function updateActivityForTenant(user: TenantUser, id: string, payload: Record<string, unknown>) {
  // Same record access as the list: an activity outside the user's scope is "not found".
  const lookup = buildWhere(user, null);
  const existing = await queryOne<any>(
    `select ${ACTIVITY_COLUMNS} from "Activity" ${lookup.sql} and id = $${lookup.values.length + 1} limit 1`,
    [...lookup.values, id],
  );
  if (!existing) throw new Error("ACTIVITY_NOT_FOUND");

  // F03 fix: drop any field this user's permission template marks "readonly"/"hidden" for this
  // activity's type before it can influence the update (see field-permissions.ts).
  const { sanitized } = sanitizeWritePayload(user, "activities", payload, (payload.typeId as string | undefined) ?? existing.typeId);
  // Someone who doesn't see these notes (merged-fields.ts) got a sentence in their place: it is never saved over them.
  if (sanitized.notes !== undefined && (await heldNoteIds(user, [existing.id])).size) delete sanitized.notes;
  // A user who can't see phone numbers got the notes without the call's From/To lines; their edit
  // keeps the stored lines instead of erasing them for everyone (review, 21 Dec 2026).
  if (typeof sanitized.notes === "string") {
    const phoneHidden = isLeadPhoneHiddenFor(user) || (await aboutClosedLead(user as any, [existing]))[0];
    const restored = restoreContactsInText(user, phoneHidden ? stripCallNumberLines(existing.notes) : existing.notes, sanitized.notes);
    sanitized.notes = phoneHidden ? restoreCallNumberLines(existing.notes, restored) : restored;
  }

  Object.assign(sanitized, await withWorkspaceTimes(user.tenantId, sanitized, ["dueAt", "completedAt", "slaTarget"]));
  const patch: Record<string, unknown> = {};
  for (const key of ["typeId", "leadId", "opportunityId", "outcome", "notes", "dueAt", "completedAt", "slaStatus", "slaTarget"]) {
    if (sanitized[key] !== undefined) patch[key] = sanitized[key] || null;
  }
  // A system activity records what happened (decision 10): only its notes, custom fields and
  // whether it's done (Mark complete) can change. Fields sent back unchanged are fine.
  const currentType = await activityTypeOf(user, existing.typeId);
  if (currentType?.isSystem) {
    for (const key of Object.keys(patch)) {
      if (key === "notes" || key === "completedAt") continue;
      const before = existing[key] instanceof Date ? existing[key].toISOString() : existing[key] ?? null;
      const after = patch[key] instanceof Date ? (patch[key] as Date).toISOString() : patch[key] ?? null;
      const same = before === after || (before && after && new Date(String(before)).getTime() === new Date(String(after)).getTime() && !Number.isNaN(new Date(String(after)).getTime()));
      if (!same) throw new Error("ACTIVITY_SYSTEM_READ_ONLY");
      delete patch[key];
    }
  } else if ("typeId" in patch && patch.typeId !== existing.typeId) {
    await assertActivityTypeSelectable(user, patch.typeId);
  }
  if ("leadId" in patch || "opportunityId" in patch) {
    await assertActivityLinksAllowed(user, "leadId" in patch ? patch.leadId : existing.leadId, "opportunityId" in patch ? patch.opportunityId : existing.opportunityId, false, existing);
  }
  const typeId = (patch.typeId as string | undefined) ?? existing.typeId;
  const customInput = customFieldInput(user, payload, typeId);
  // The row is read locked inside the transaction, so the audit diff compares against what is
  // really there; the audit row commits with the change; custom field edits are part of the same
  // history entry; a save that changes nothing writes nothing.
  const activity = await withTransaction(user as any, async (client) => {
    const keyValues: unknown[] = user.tenantId ? [id, user.tenantId] : [id];
    const tenantSql = user.tenantId ? '"tenantId" = $2' : '"tenantId" is null';
    const locked = await queryOne<any>(`select ${ACTIVITY_COLUMNS} from "Activity" where id = $1 and ${tenantSql} for update`, keyValues, client);
    if (!locked) throw new Error("ACTIVITY_NOT_FOUND");
    const load = async () => (user.tenantId ? (await loadCustomFieldValues(user.tenantId, "ACTIVITY", [id], client)).get(id) ?? {} : {});
    const customBefore = await load();
    if (user.tenantId && customInput) await saveCustomFieldValues(user.tenantId, "ACTIVITY", id, typeId, customInput, client);
    const customAfter = customInput ? await load() : customBefore;
    const changedColumns = Object.keys(patch).filter((column) => !sameValue(locked[column], patch[column]));
    const before = historySnapshot(locked, customBefore);
    if (!changedColumns.length && !activityDiff(before, historySnapshot(locked, customAfter))) return locked;

    const values: unknown[] = [];
    const assignments = changedColumns.map((column) => {
      values.push(patch[column]);
      return `"${column}" = $${values.length}`;
    });
    for (const [column, value] of [["updatedAt", new Date().toISOString()], ["updatedBy", userIdForWrite(user)], ["updatedSource", cleanSource(user.changeSource)]] as const) {
      values.push(value);
      assignments.push(`"${column}" = $${values.length}`);
    }
    values.push(id);
    const idIndex = values.length;
    let tenantClause = '"tenantId" is null';
    if (user.tenantId) {
      values.push(user.tenantId);
      tenantClause = `"tenantId" = $${values.length}`;
    }
    const updated = await queryOne<any>(
      `update "Activity" set ${assignments.join(", ")} where id = $${idIndex} and ${tenantClause} returning ${ACTIVITY_COLUMNS}`,
      values,
      client,
    );
    if (!updated) throw new Error("ACTIVITY_NOT_FOUND");
    const after = historySnapshot(updated, customAfter);
    await createAuditLog(user, "UPDATE", id, before, after, activityDiff(before, after), client);
    return updated;
  });
  const [hydrated] = await hydrateActivities(user, [activity]);
  if (hydrated.leadId) {
    await runAutomationsForEvent(user, "ACTIVITY_UPDATED", "ACTIVITY", hydrated.id, hydrated).catch(() => undefined);
  }
  if (hydrated.opportunityId) {
    await runAutomationsForEvent(user, "ACTIVITY_UPDATED_ON_OPPORTUNITY", "ACTIVITY", hydrated.id, hydrated).catch(() => undefined);
  }
  await enqueueWebhookEvent(user.tenantId, "ACTIVITY_UPDATED", hydrated).catch(() => undefined);
  await enqueueAppEvent(user.tenantId, "ACTIVITY_UPDATED", hydrated).catch(() => undefined);
  await refreshNbaForActivity(user, hydrated).catch(() => undefined);
  await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
  return maskActivityForUser(user, (await withReadableNotes(user, await closeLinkedRecords(user as any, [hydrated])))[0]);
}

// createdBy (22 Dec 2026): a phone-system call's activity belongs to whoever the call is attributed to,
// and follows when the dialler names a different agent (a forwarded call).
const SYSTEM_CHANGE_COLUMNS = new Set(["outcome", "notes", "completedAt", "slaStatus", "createdBy"]);

// A change the CRM makes to an activity on its own: a call's status from the phone system, a
// recording note, a message's delivery status. Written like an edit in the app (locked row, an
// audit row with a before/after diff) but by its source: "updatedBy" is null and "updatedSource"
// says what did it. The audit row's "userId" is the activity's creator (it must be a real user).
// No-op changes write nothing, so repeated provider callbacks don't add history entries.
export async function applyActivitySystemChange(
  input: {
    tenantId: string;
    activityId: string;
    patch?: Partial<Record<"outcome" | "notes" | "completedAt" | "slaStatus" | "createdBy", unknown>>;
    appendNote?: { text: string; unlessContains: string } | null;
    source: ChangeSource;
    actorId?: string | null;
  },
  client?: Queryable,
) {
  const locked = await queryOne<any>(
    `select ${ACTIVITY_COLUMNS} from "Activity" where id = $1 and "tenantId" = $2 for update`,
    [input.activityId, input.tenantId],
    client,
  );
  if (!locked) return false;
  const next: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(input.patch ?? {})) {
    if (!SYSTEM_CHANGE_COLUMNS.has(column)) throw new Error(`ACTIVITY_SYSTEM_CHANGE_COLUMN:${column}`);
    if (!sameValue(locked[column], value)) next[column] = value ?? null;
  }
  if (input.appendNote) {
    const current = String(next.notes ?? locked.notes ?? "");
    if (!current.includes(input.appendNote.unlessContains)) next.notes = [current || null, input.appendNote.text].filter(Boolean).join("\n");
  }
  if (!Object.keys(next).length) return false;
  const source = cleanSource(input.source);
  const values: unknown[] = Object.values(next);
  const assignments = Object.keys(next).map((column, index) => `"${column}" = $${index + 1}`);
  values.push(source, input.activityId, input.tenantId);
  const updated = await queryOne<any>(
    `update "Activity" set ${assignments.join(", ")}, "updatedAt" = now(), "updatedBy" = null, "updatedSource" = $${values.length - 2}
      where id = $${values.length - 1} and "tenantId" = $${values.length}
      returning ${ACTIVITY_COLUMNS}`,
    values,
    client,
  );
  if (!updated) return false;
  const actorId = input.actorId ?? locked.createdBy ?? null;
  if (actorId) {
    const before = historySnapshot(locked);
    const after = historySnapshot(updated);
    await createAuditLog({ id: actorId, tenantId: input.tenantId, changeSource: source }, "UPDATE", input.activityId, before, after, activityDiff(before, after), client);
  }
  return true;
}

// Round-2 plan wave 3 (B1): counted in SQL over every activity the user can see (the newest 1,000
// before). Days are the workspace's calendar days, labelled as formatTenantDate does (DD/MM/YYYY).
// `extraWhere`: a dashboard's dates, person and team (report-scope.ts), placeholders from $1.
export async function getActivityStatsForTenant(user: TenantUser, extraWhere: { sql: string; values: unknown[] } | null = null) {
  const timeZone = await getTenantTimeZone(user.tenantId);
  const scoped = appendWhere(buildWhere(user, null), extraWhere);
  const tz = scoped.values.length + 1;
  const [typeRows, dayRows, types] = await Promise.all([
    query<{ typeId: string | null; count: number }>(
      `select "typeId", count(*)::int as count from "Activity" ${scoped.sql} group by "typeId" order by max("createdAt") desc`,
      scoped.values,
    ),
    query<{ day: string; count: number }>(
      `select to_char(("createdAt" at time zone $${tz})::date, 'DD/MM/YYYY') as day, count(*)::int as count from "Activity" ${scoped.sql} group by 1`,
      [...scoped.values, timeZone],
    ),
    listActivityTypesForTenant(user),
  ]);
  const typeMap = new Map(types.map((type: any) => [type.id, type.name]));
  const byTypeMap = new Map<string, number>();
  const trendMap = new Map<string, number>();
  for (const row of typeRows) {
    const typeName = String(typeMap.get(row.typeId) ?? "Unknown");
    byTypeMap.set(typeName, (byTypeMap.get(typeName) ?? 0) + row.count);
  }
  for (const row of dayRows) trendMap.set(row.day, row.count);
  return {
    byType: [...byTypeMap.entries()].map(([type, count]) => ({ type, count })),
    trend: [...trendMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count })),
  };
}

// ---- Sent messages as activities (decision 24, 2026-10-27) ---------------------------------------
// Every email, WhatsApp or SMS the CRM sends to a lead or opportunity is a locked activity of the
// matching system type. Its outcome follows the message: QUEUED, SENT, DELIVERED, READ, CLICKED,
// or FAILED / BOUNCED / NOT_SENT. Created straight in the database, without the "activity
// created" automations: an automation that sends a message on a new activity would otherwise
// trigger itself again for every message it sends.
const MESSAGE_TYPE_KEYS: Record<string, SystemActivityKey> = { EMAIL: "EMAIL", WHATSAPP: "WHATSAPP", SMS: "SMS" };
const MESSAGE_PROGRESS: Record<string, number> = { QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3, CLICKED: 4 };
const MESSAGE_FAILURES = new Set(["FAILED", "BOUNCED", "NOT_SENT"]);

// A delivery event as an activity outcome (null: the event doesn't change it).
export function messageOutcomeForEvent(eventType: string) {
  const event = String(eventType ?? "").toUpperCase();
  if (event === "QUEUED" || event === "SENT" || event === "DELIVERED" || event === "CLICKED") return event;
  if (event === "OPENED" || event === "READ") return "READ";
  if (event === "SUPPRESSED") return "NOT_SENT";
  if (event === "BOUNCED" || event === "HARD_BOUNCE" || event === "SOFT_BOUNCE") return "BOUNCED";
  if (event === "FAILED" || event === "UNDELIVERED" || event === "REJECTED" || event === "DROPPED") return "FAILED";
  return null;
}

// Events arrive in any order: progress only moves forward, and a failure replaces progress
// unless the message was already read or clicked (proof it arrived).
export function nextMessageOutcome(current: string | null, incoming: string | null) {
  if (!incoming) return current;
  if (!current) return incoming;
  if (MESSAGE_FAILURES.has(current)) return current;
  if (MESSAGE_FAILURES.has(incoming)) return (MESSAGE_PROGRESS[current] ?? 0) >= MESSAGE_PROGRESS.READ ? current : incoming;
  return (MESSAGE_PROGRESS[incoming] ?? 0) > (MESSAGE_PROGRESS[current] ?? 0) ? incoming : current;
}

const MESSAGE_SOURCES: Record<string, string> = {
  MARKETING_CAMPAIGN: "campaign",
  AUTOMATION: "automation",
  JOURNEY: "journey",
};

export async function createMessageActivity(
  input: {
    tenantId: string; outboxId: string; channel: string; entityType: string | null; entityId: string | null;
    recipient: string; subject: string | null; body: string; status: string; sourceType: string | null; createdBy: string | null;
    sourceId?: string | null;
    // What sent it (automation, journey, campaign), else the person (createdBy).
    changeSource?: ChangeSource | null;
  },
  client?: Queryable,
) {
  const key = MESSAGE_TYPE_KEYS[String(input.channel).toUpperCase()];
  const entityType = String(input.entityType ?? "").toUpperCase();
  if (!key || !input.entityId || (entityType !== "LEAD" && entityType !== "OPPORTUNITY")) return null;
  const table = entityType === "LEAD" ? "Lead" : "Opportunity";
  // Who it's "by": the person who sent it, else the record's owner, else the workspace's first user
  // (an automation or campaign has no person; the activity needs a real user).
  const owner = await queryOne<{ recordId: string | null; userId: string | null }>(
    `select r.id as "recordId",
            coalesce((select id from "User" where id = $3 and "tenantId" = $1),
                     (select id from "User" where id = r."ownerId" and "tenantId" = $1),
                     (select id from "User" where "tenantId" = $1 order by "createdAt" asc limit 1)) as "userId"
       from "${table}" r where r.id = $2 and r."tenantId" = $1`,
    [input.tenantId, input.entityId, input.createdBy ?? ""],
    client,
  );
  if (!owner?.recordId || !owner.userId) return null;
  const actor = { id: owner.userId, tenantId: input.tenantId };
  const typeId = await ensureSystemActivityType(actor, key, client);
  const source = MESSAGE_SOURCES[String(input.sourceType ?? "")];
  const notes = [
    input.subject ? `Subject: ${input.subject}` : null,
    `To: ${input.recipient}`,
    source ? `Sent by ${source}` : null,
    "",
    input.body.length > 1000 ? `${input.body.slice(0, 1000)}…` : input.body,
  ].filter((line) => line !== null).join("\n");
  const activity = await queryOne<{ id: string }>(
    `insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", outcome, notes, "dueAt", "completedAt", "slaStatus", "slaTarget", "isRecurring", "recurrenceRule", "seriesId", "createdBy", "createdAt", "updatedAt", "createdSource")
     values ($1, $2, $3, $4, $5, $6, $7, $8, null, now(), 'PENDING', null, false, null, null, $9, now(), now(), $10)
     returning id`,
    [
      randomUUID(), input.tenantId, await getObjectId(actor, client), typeId,
      entityType === "LEAD" ? input.entityId : null, entityType === "OPPORTUNITY" ? input.entityId : null,
      messageOutcomeForEvent(input.status) ?? "QUEUED", notes, owner.userId,
      cleanSource(input.changeSource) ?? (input.sourceType === "MARKETING_CAMPAIGN" && input.sourceId ? { kind: "CAMPAIGN", id: input.sourceId, label: null } : null),
    ],
    client,
  );
  if (!activity) return null;
  await execute(`update "CommunicationOutbox" set "activityId" = $1 where id = $2 and "tenantId" = $3`, [activity.id, input.outboxId, input.tenantId], client);
  return activity.id;
}

// A form submitted again by someone who is already a lead, when the form updates or keeps that
// lead (duplicate handling Update or Skip), is noted on the lead's timeline. It is "by" the form's
// actor (its default owner or an active user); with nobody to attribute it to, nothing is logged.
// No automations run for it: it is a note, like a page visit.
export async function logFormSubmissionOnLead(
  // matchedBy: "email", "phone" or `the duplicate rule "<name>"`.
  input: { tenantId: string; leadId: string; actorId: string | null; formName: string; action: "UPDATE" | "SKIP" | "CREATE_BLOCKED"; matchedBy: string; source?: ChangeSource | null },
  client?: Queryable,
) {
  if (!input.actorId) return null;
  const actor = { id: input.actorId, tenantId: input.tenantId };
  const typeId = await ensureSystemActivityType(actor, "FORM_SUBMISSION", client);
  const outcome = input.action === "SKIP"
    ? "The lead wasn't changed: this form keeps existing leads as they are."
    : input.action === "CREATE_BLOCKED"
      ? "No second lead was created, because that duplicate rule blocks duplicates; the submission was linked to this lead."
      : "This form updates existing leads: its answers were saved to this lead (status, source and an existing phone never change).";
  const notes = `Submitted the form "${input.formName}" again (matched by ${input.matchedBy}). ${outcome}`;
  const activity = await queryOne<{ id: string }>(
    `insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", outcome, notes, "dueAt", "completedAt", "slaStatus", "slaTarget", "isRecurring", "recurrenceRule", "seriesId", "createdBy", "createdAt", "updatedAt", "createdSource")
     values ($1, $2, $3, $4, $5, null, 'SUCCESS', $6, null, now(), 'PENDING', null, false, null, null, $7, now(), now(), $8)
     returning id`,
    [randomUUID(), input.tenantId, await getObjectId(actor, client), typeId, input.leadId, notes, input.actorId, cleanSource(input.source ?? { kind: "WEB_FORM", label: input.formName })],
    client,
  );
  return activity?.id ?? null;
}

// Moves a sent message's activity on with a delivery event. Provider webhooks don't know the
// outbox row, only the provider's message id, which the "SENT" event recorded.
export async function updateMessageActivityForEvent(
  tenantId: string, outboxId: string | null, providerMessageId: string | null, eventType: string, client?: Queryable,
) {
  const incoming = messageOutcomeForEvent(eventType);
  if (!incoming) return;
  let resolvedOutboxId = outboxId;
  if (!resolvedOutboxId && providerMessageId) {
    const sent = await queryOne<{ outboxId: string }>(
      `select "outboxId" from "CommunicationDeliveryEvent" where "tenantId" = $1 and "providerMessageId" = $2 and "outboxId" is not null limit 1`,
      [tenantId, providerMessageId],
      client,
    );
    resolvedOutboxId = sent?.outboxId ?? null;
  }
  if (!resolvedOutboxId) return;
  const current = await queryOne<{ activityId: string; outcome: string | null; channel: string | null }>(
    `select a.id as "activityId", a.outcome, o.channel from "CommunicationOutbox" o join "Activity" a on a.id = o."activityId" and a."tenantId" = o."tenantId"
      where o.id = $1 and o."tenantId" = $2`,
    [resolvedOutboxId, tenantId],
    client,
  );
  if (!current) return;
  const next = nextMessageOutcome(current.outcome, incoming);
  if (next === current.outcome) return;
  await applyActivitySystemChange(
    { tenantId, activityId: current.activityId, patch: { outcome: next }, source: messageProviderSource(current.channel) },
    client,
  );
}
