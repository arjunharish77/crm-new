import { query, queryOne } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { describeChangeSource, normalizeStoredSource } from "@/lib/change-source";
import { CLOSED_LEAD, CLOSED_OPPORTUNITY } from "@/lib/closed-links";
import { auditHref, auditSentence } from "@/lib/display/audit";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { FieldRuleError } from "@/lib/field-rules";
import { leadStatusKey } from "@/lib/lead-status-options";
import {
  AI_CHANGES_DAYS, AI_CHANGES_PAGE, AI_UNDO_DAYS, AI_UNDO_MAX, changedLater, fieldState, noUndoReason, undoMessage,
  type AiChange, type AiChangeField, type AiHeldContact, type AiChangeOpened, type AiUndoResult,
} from "@/lib/mcp/ai-changes";
import { HELD_CONTACT } from "@/lib/mcp/request-view";
import { canUseModule } from "@/lib/module-access";
import { PhoneValidationError } from "@/lib/phone";
import { listCustomFieldDefinitions, loadCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { writeAuditRow } from "@/lib/server/audit-write";
import { fieldValue, loadHistoryContext, rawChanges, toChangeEntry, type AuditRowLike, type HistoryContext } from "@/lib/server/change-history";
import { updateLeadForTenant, updateOpportunityForTenant } from "@/lib/server/crm";
import { reassignRecordOwner } from "@/lib/server/distribution-engine";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { personName } from "@/lib/server/mcp/change-checks";
import { isContactField } from "@/lib/server/mcp/contact-fields";
import { FROM_SQL, MAY_DECIDE_SQL, STATE_SQL } from "@/lib/server/mcp/request-store";
import { portalChanges, portalField, putDraftBack, type PortalChange } from "@/lib/server/mcp/portals-undo";
import { McpSettingsError } from "@/lib/server/mcp/settings";
import { AccessDeniedError, ModuleAccessError } from "@/lib/server/module-access-error";
import { contactLeadNames, openRecordIds } from "@/lib/server/open-links";
import { assertCanOpen, linkedLeadName } from "@/lib/server/record-history";
import { hideContactsInValue, isFieldHidden } from "@/lib/server/record-privacy";
import { applyTaskScopeClause, recordAccessLevel } from "@/lib/server/record-scope";
import { TaskLinkNotAllowedError } from "@/lib/server/task-link-error";
import { assertTaskLinksAllowed } from "@/lib/server/task-links";
import { getTaskForTenant, updateTaskForTenant } from "@/lib/server/tasks";
import { assertCanChangeOwner, assertLeadAction, assertOpportunityRecordsAction } from "@/lib/server/template-access";

// AI changes, with Undo (docs/crm/modules/mcp.md). The list is the CRM's own history ("AuditLog"): the rows an
// AI app or an agent wrote. An undo is a normal change by the person who presses it, through the same functions
// as the screens, so every permission, field rule, notification and automation applies. That a change was undone
// is kept as a history row of its own (action UNDO, type AI_CHANGE, the id of the undone row), which is also what
// makes a second press do nothing.

/** The signed-in person with their role and permission templates, from their CRM session. */
type Viewer = any;
type Row = AuditRowLike & { recent: boolean };
type RecordType = "LEAD" | "OPPORTUNITY" | "TASK";
type OpenRecord = Record<string, any> & { id: string; name: string | null; typeId: string | null; leadName: string | null };
type Settled = { fields: Set<string>; asked: boolean; by: string; userId: string };

const MARK = { action: "UNDO", entityType: "AI_CHANGE" };
const MODULES = { LEAD: "leads", OPPORTUNITY: "opportunities", TASK: "tasks" } as const;
const NOUN = { LEAD: "Lead", OPPORTUNITY: "Opportunity", TASK: "Task" } as const;
const FIELDS: Record<RecordType, readonly string[]> = {
  LEAD: ["name", "email", "phone", "company", "source", "status"],
  OPPORTUNITY: ["title", "amount", "expectedCloseDate", "priority", "stageId"],
  TASK: ["title", "description", "status", "priority", "ownerId", "dueAt", "reminderAt", "completionNote"],
};
const CUSTOM = "customFields.";
const customKey = (field: string) => (field.startsWith(CUSTOM) ? field.slice(CUSTOM.length) : null);
const recordType = (row: AuditRowLike): RecordType | null => (["LEAD", "OPPORTUNITY", "TASK"].includes(row.entityType) ? row.entityType as RecordType : null);
const isBlank = (value: unknown) => value === null || value === undefined || (typeof value === "string" && !value.trim());
const plain = (value: unknown) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

// ---- which changes this person sees --------------------------------------------------------------------

const COLUMNS = `a.id, a.action, a."entityType", a."entityId", a.before, a.after, a.diff, a.metadata, a."userId", a."createdAt"`;

/** Their own AI's changes and those of agents they answer for; a workspace admin sees everyone's. */
function visibleSql(user: Viewer, values: unknown[]): string {
  values.push(user.tenantId, AI_CHANGES_DAYS);
  const kind = `a.metadata -> 'source' ->> 'kind'`;
  let mine = "";
  if (!user.isTenantAdmin) {
    values.push(user.id);
    mine = ` and ((${kind} = 'AI_APP' and a."userId" = $3)
      or (${kind} = 'AI_AGENT' and a.metadata -> 'source' ->> 'id' in (select g.id from "McpAgent" g where g."tenantId" = $1 and g."responsibleUserId" = $3)))`;
  }
  // A bulk change keeps a row about the whole run beside each record's own; the records' rows are the changes.
  return `a."tenantId" = $1 and a."createdAt" > now() - make_interval(days => $2) and ${kind} in ('AI_APP', 'AI_AGENT') and a."entityType" not in ('LEAD_FIELD', 'OPPORTUNITY_FIELD')${mine}`;
}

async function readRows(user: Viewer, ids: string[]): Promise<Row[]> {
  const values: unknown[] = [];
  const where = visibleSql(user, values);
  values.push(ids, AI_UNDO_DAYS);
  return query<Row>(
    `select ${COLUMNS}, a."createdAt" > now() - make_interval(days => $${values.length}) as recent
       from "AuditLog" a where ${where} and a.id = any($${values.length - 1}::text[]) order by a."createdAt" desc, a.id desc`,
    values,
  );
}

/** What was undone already, per change. */
async function readSettled(tenantId: string, ids: string[], client?: TransactionClient): Promise<Map<string, Settled>> {
  const rows = ids.length ? await query<{ id: string; userId: string; name: string | null; after: any }>(
    `select a."entityId" as id, a."userId", coalesce(nullif(btrim(u.name), ''), case when u.id is not null then 'No name' end) as name, a.after from "AuditLog" a
       left join "User" u on u.id = a."userId" and u."tenantId" = a."tenantId"
      where a."tenantId" = $1 and a."entityType" = $2 and a.action = $3 and a."entityId" = any($4::text[]) order by a."createdAt"`,
    [tenantId, MARK.entityType, MARK.action, ids], client as never,
  ) : [];
  const found = new Map<string, Settled>();
  for (const row of rows) {
    const known = found.get(row.id) ?? { fields: new Set<string>(), asked: false, by: "", userId: "" };
    for (const field of Array.isArray(row.after?.fields) ? row.after.fields : []) known.fields.add(String(field));
    found.set(row.id, { fields: known.fields, asked: known.asked || row.after?.asked === true, by: row.name || "Someone who has left", userId: row.userId });
  }
  return found;
}

/** The fields of the record that were changed again after this change, whoever did it. */
async function fieldsChangedLater(tenantId: string, row: Row, client?: TransactionClient): Promise<Set<string>> {
  const rows = await query<Row>(
    `select ${COLUMNS} from "AuditLog" a
      where a."tenantId" = $1 and a."entityType" = $2 and a."entityId" = $3 and a.id <> $4
        and a."createdAt" >= (select own."createdAt" from "AuditLog" own where own."tenantId" = $1 and own.id = $4)
      order by a."createdAt", a.id`,
    [tenantId, row.entityType, row.entityId, row.id], client as never,
  );
  const later = rows.flatMap((other) => (rawChanges(other, other.action.toUpperCase()) ?? []).map((change) => ({ id: other.id, userId: other.userId ?? null, field: change.field, before: change.before, after: change.after })));
  return changedLater(later, await readSettled(tenantId, [...new Set(later.map((change) => change.id))], client));
}

// ---- the records ----------------------------------------------------------------------------------------

/** Of these records the ones this person can open, as they are now. */
async function openRecords(user: Viewer, type: RecordType, ids: string[]): Promise<Map<string, OpenRecord>> {
  let rows: OpenRecord[] = [];
  if (!ids.length) return new Map();
  if (type === "TASK") {
    if (!canUseModule(user, "tasks", "read")) return new Map();
    const values: unknown[] = [user.tenantId, ids];
    const clauses = [`t."tenantId" = $1`, "t.id = any($2::text[])"];
    applyTaskScopeClause(clauses, values, user, 1, "t");
    rows = await query<OpenRecord>(
      `select t.id, t.title as name, null as "typeId", l.name as "leadName", t.title, t.description, t.status, t.priority, t."ownerId", t."dueAt", t."reminderAt", t."completionNote", t."recurrenceRule"
         from "Task" t left join "Lead" l on l.id = t."leadId" and l."tenantId" = t."tenantId" where ${clauses.join(" and ")}`,
      values,
    );
  } else {
    const open = [...await openRecordIds(user, type, ids)];
    if (!open.length) return new Map();
    rows = type === "LEAD"
      ? await query<OpenRecord>(`select id, name, null as "typeId", name as "leadName", email, phone, company, source, status, "ownerId" from "Lead" where "tenantId" = $1 and id = any($2::text[]) and "mergedIntoId" is null`, [user.tenantId, open])
      : await query<OpenRecord>(
        `select o.id, o.title as name, o."opportunityTypeId"::text as "typeId", l.name as "leadName", o.title, o.amount, o."expectedCloseDate", o.priority, o."stageId", o."ownerId"
           from "Opportunity" o left join "Lead" l on l.id = o."leadId" and l."tenantId" = o."tenantId" where o."tenantId" = $1 and o.id = any($2::text[]) and o."mergedIntoId" is null`,
        [user.tenantId, open]);
  }
  return new Map(rows.map((row) => [row.id, row]));
}

type Link = { type: "LEAD" | "OPPORTUNITY"; id: string };
type Records = Record<RecordType, Map<string, OpenRecord>> & { portals: Map<string, PortalChange>; links: Map<string, Link>; /** Closed leads they know from an opportunity of theirs. */ names: Map<string, string> };

/** The lead or opportunity each note and activity belongs to, by history row. A note's own history doesn't say, so it is looked up. */
async function linksOf(tenantId: string, rows: AuditRowLike[]): Promise<Map<string, Link>> {
  const noteIds = rows.filter((row) => row.entityType === "NOTE").map((row) => row.entityId);
  const notes = new Map((noteIds.length ? await query<{ id: string; type: string; recordId: string }>(
    `select id, upper("entityType") as type, "entityId" as "recordId" from "Note" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, noteIds]) : []).map((note) => [note.id, note]));
  const links = new Map<string, Link>();
  for (const row of rows) {
    const note = row.entityType === "NOTE" ? notes.get(row.entityId) : null;
    if (note?.type === "LEAD" || note?.type === "OPPORTUNITY") links.set(row.id, { type: note.type, id: note.recordId });
    if (row.entityType !== "ACTIVITY") continue;
    const saved = { ...(row.before ?? {}), ...(row.after ?? {}) };
    if (typeof saved.opportunityId === "string") links.set(row.id, { type: "OPPORTUNITY", id: saved.opportunityId });
    else if (typeof saved.leadId === "string") links.set(row.id, { type: "LEAD", id: saved.leadId });
  }
  return links;
}

async function recordsOf(user: Viewer, rows: AuditRowLike[]): Promise<Records> {
  const links = await linksOf(user.tenantId, rows);
  const ids = (type: RecordType) => [...new Set(rows.flatMap((row) => {
    if (recordType(row) === type) return [row.entityId];
    const link = links.get(row.id);
    return link?.type === type ? [link.id] : [];
  }))];
  const [LEAD, OPPORTUNITY, TASK] = await Promise.all([openRecords(user, "LEAD", ids("LEAD")), openRecords(user, "OPPORTUNITY", ids("OPPORTUNITY")), openRecords(user, "TASK", ids("TASK"))]);
  const names = await contactLeadNames(user, ids("LEAD"));
  const portals = await portalChanges(user, rows.filter((row): row is Row => row.entityType === "PORTAL"));
  return { LEAD, OPPORTUNITY, TASK, portals, links, names };
}

function nameOf(user: Viewer, type: RecordType, record: OpenRecord): string {
  const hidden = type === "LEAD" ? isFieldHidden(user, "leads", "name") : type === "OPPORTUNITY" && isFieldHidden(user, "opportunities", "title", record.typeId);
  return (!hidden && hideContactsInValue(user, record.name ?? "", type === "LEAD" ? null : record.leadName).trim()) || `${NOUN[type]} without a name`;
}

/** A record this person can't open reads the same as one that is gone, unless they see every record. */
function closedName(user: Viewer, type: RecordType): string {
  if (canUseModule(user, MODULES[type], "read") && recordAccessLevel(user) === "ALL") return `${NOUN[type]} that is no longer there`;
  return type === "LEAD" ? CLOSED_LEAD : type === "OPPORTUNITY" ? CLOSED_OPPORTUNITY : "A task you can't open";
}

// Tasks and opportunities name their lead in free text, so each row is cleaned with its own lead's name.
const contextFor = (user: Viewer, ctx: HistoryContext, leadName: string | null | undefined): HistoryContext => ({ ...ctx, clean: (value) => hideContactsInValue(user, value, leadName) });

// ---- one row, for the list ------------------------------------------------------------------------------

function describe(user: Viewer, row: Row, records: Records, shared: HistoryContext, settled: Settled | undefined): AiChange | null {
  const metadata = row.metadata ?? {};
  const type = recordType(row);
  const what = auditSentence({ action: row.action, entityType: row.entityType, entityId: row.entityId }).what;
  const base = {
    id: row.id,
    at: new Date(row.createdAt).toISOString(),
    by: describeChangeSource(normalizeStoredSource(metadata, row.diff), row.userId ? shared.users.get(row.userId) : null, { isAdmin: !!user.isTenantAdmin }).text,
    what: what.charAt(0).toUpperCase() + what.slice(1),
  };
  const none = (note: string | null) => ({ state: "NONE" as const, note });
  const instead = noUndoReason(row.entityType, row.action);

  const portal = records.portals.get(row.id);
  if (portal) return { ...base, what: portal.what, record: { name: portal.name, href: portal.href }, changes: [], undo: settled?.fields.has("draft") ? { state: "DONE", note: `Undone by ${settled.by}` } : portal.undo };
  if (!type) {
    const link = records.links.get(row.id);
    const linked = link ? records[link.type].get(link.id) : null;
    const own = row.entityType === "CASE" ? "A case" : row.entityType === "APPLICATION" ? "An application" : "";
    return {
      ...base,
      record: link
        ? { name: linked ? nameOf(user, link.type, linked) : records.names.get(link.id) ?? closedName(user, link.type), href: linked ? auditHref({ action: "UPDATE", entityType: link.type, entityId: link.id }, { isAdmin: false }) : null }
        // Their pages check for themselves who may open them.
        : { name: own, href: own ? auditHref({ action: row.action, entityType: row.entityType, entityId: row.entityId }, { isAdmin: false }) : null },
      changes: [],
      undo: none(instead),
    };
  }

  const record = records[type].get(row.entityId);
  if (!record) return { ...base, record: { name: records.names.get(row.entityId) ?? closedName(user, type), href: null }, changes: [], undo: none(null) };
  const entry = toChangeEntry(row, contextFor(user, shared, record.leadName), { type, typeId: record.typeId });
  // Nothing this person may see changed: the record's history leaves such a row out too.
  if (!entry) return null;
  const known = { ...base, record: { name: nameOf(user, type, record), href: auditHref({ action: "UPDATE", entityType: type, entityId: row.entityId }, { isAdmin: false }) }, changes: entry.changes };
  if (instead) return { ...known, undo: none(instead) };
  const fields = entry.changes.filter((change) => undoable(row, type, change.field) && !change.beforeUnknown).map((change) => change.field);
  if (!fields.length) return { ...known, undo: none(entry.changes.every((change) => change.beforeUnknown) ? "The old value isn't on record." : "This field has no Undo. Change it on the record.") };
  if (fields.every((field) => settled?.fields.has(field))) return { ...known, undo: settled!.asked ? { state: "ASKED", note: `${settled!.by} asked for the earlier owner. A manager has to approve it.` } : { state: "DONE", note: `Undone by ${settled!.by}` } };
  if (!row.recent) return { ...known, undo: none(`Changes older than ${AI_UNDO_DAYS} days can't be undone.`) };
  if (!canUseModule(user, MODULES[type], "write")) return { ...known, undo: none("Your role can't change this record.") };
  return { ...known, undo: { state: "OFFERED", note: null } };
}

/** An owner is given back only where the change was one of owner: that has its own function and rules. */
function undoable(row: AuditRowLike, type: RecordType, field: string): boolean {
  if (type !== "TASK" && field === "ownerId") return row.action.toUpperCase() === "ASSIGN";
  return FIELDS[type].includes(field) || (type !== "TASK" && customKey(field) !== null);
}

/** The fields that hold a phone number or an address, as the history names them. */
async function contactFields(tenantId: string): Promise<string[]> {
  const custom = await query<{ key: string; label: string; type: string }>(`select distinct f.key, f.label, f.type from "FieldDefinition" f join "ObjectDefinition" o on o.id = f."objectId" where f."tenantId" = $1 and f."isCustom" and o.name in ('lead', 'opportunity')`, [tenantId]);
  return ["phone", "email", ...custom.filter(isContactField).map((field) => `${CUSTOM}${field.key}`)];
}

/** Messages and calls that AI changes of the last 30 days set off: the ones that still wait first. An admin sees everyone's. */
async function listHeldContacts(user: Viewer): Promise<AiHeldContact[]> {
  const rows = await query<{ id: string; createdAt: string; state: AiHeldContact["state"]; leadId: string | null; mine: boolean; by: string }>(
    `select r.id, r."createdAt", ${STATE_SQL} as state, case when r."recordType" = 'LEAD' then r."recordIds" ->> 0 end as "leadId", (${MAY_DECIDE_SQL}) as mine, ${FROM_SQL} as by
       from "McpActionRequest" r left join "McpAgent" g on g.id = r."agentId" and g."tenantId" = r."tenantId"
       left join "McpConnection" c on c.id = r."connectionId" and c."tenantId" = r."tenantId" left join "McpApp" a on a.id = c."appId"
      where r."tenantId" = $1 and r."tool" = $3 and r."createdAt" > now() - make_interval(days => $4) and ($5::boolean or r."confirmerUserId" = $2)
      order by (r."state" = 'WAITING' and r."expiresAt" > now()) desc, r."createdAt" desc, r.id limit 20`, [user.tenantId, user.id, HELD_CONTACT, AI_UNDO_DAYS, !!user.isTenantAdmin]);
  const leads = await openRecords(user, "LEAD", [...new Set(rows.flatMap((row) => (row.leadId ? [row.leadId] : [])))]);
  return rows.map((row) => {
    const lead = row.leadId ? leads.get(row.leadId) : null;
    return {
      requestId: row.id, at: new Date(row.createdAt).toISOString(), by: row.by, state: row.state, mine: row.mine,
      record: lead ? { name: nameOf(user, "LEAD", lead), href: auditHref({ action: "UPDATE", entityType: "LEAD", entityId: lead.id }, { isAdmin: false }) } : { name: row.leadId ? closedName(user, "LEAD") : "A record", href: null },
    };
  });
}

/** What AI apps and agents changed: phone numbers and emails first, then newest first. A row that shows nothing to this person is left out, so a page can be shorter. */
export async function listAiChanges(user: Viewer, page = 1): Promise<{ changes: AiChange[]; hasMore: boolean; held: AiHeldContact[] }> {
  const at = Number.isInteger(page) && page > 0 && page <= 1000 ? page : 1;
  const values: unknown[] = [];
  const where = visibleSql(user, values);
  values.push(AI_UNDO_DAYS, AI_CHANGES_PAGE + 1, (at - 1) * AI_CHANGES_PAGE, await contactFields(user.tenantId));
  const found = await query<Row & { contact: boolean }>(
    `select q.*, q.recent and q."entityType" in ('LEAD', 'OPPORTUNITY') and q.action = 'UPDATE' and coalesce(q.diff ?| $${values.length}::text[], false) as contact
       from (select ${COLUMNS}, a."createdAt" > now() - make_interval(days => $${values.length - 3}) as recent from "AuditLog" a where ${where}) q
      order by contact desc, q."createdAt" desc, q.id desc limit $${values.length - 2} offset $${values.length - 1}`,
    values,
  );
  const rows = found.slice(0, AI_CHANGES_PAGE);
  const [records, shared, settled] = await Promise.all([recordsOf(user, rows), loadHistoryContext(user, rows), readSettled(user.tenantId, rows.map((row) => row.id))]);
  return {
    changes: rows.flatMap((row) => { const change = describe(user, row, records, shared, settled.get(row.id)); return change ? [row.contact ? { ...change, contact: true } : change] : []; }),
    hasMore: found.length > AI_CHANGES_PAGE, held: at === 1 ? await listHeldContacts(user) : [],
  };
}

// ---- one change, field by field --------------------------------------------------------------------------

type PlanField = AiChangeField & { to: unknown };
type Plan = { change: AiChange; type: RecordType | null; record: OpenRecord | null; fields: PlanField[] };

const numberTypes = ["NUMBER", "DECIMAL", "CURRENCY", "PERCENT"];

/** Compares each field with what the record holds now, and says which can go back. Null: nothing here this person may see. */
async function planOf(user: Viewer, row: Row, client?: TransactionClient): Promise<Plan | null> {
  const [records, settledRows, later] = await Promise.all([recordsOf(user, [row]), readSettled(user.tenantId, [row.id], client), recordType(row) ? fieldsChangedLater(user.tenantId, row, client) : new Set<string>()]);
  const type = recordType(row);
  const record = type ? records[type].get(row.entityId) ?? null : null;
  const shared = await loadHistoryContext(user, [row], { userIds: record?.ownerId ? [record.ownerId] : [] });
  const settled = settledRows.get(row.id);
  const change = describe(user, row, records, shared, settled);
  if (!change) return null;
  const portal = records.portals.get(row.id);
  if (portal) return { change, type: null, record: null, fields: change.undo.state === "OFFERED" ? [portalField(portal)] : [] };
  if (!type || !record || noUndoReason(row.entityType, row.action)) return { change, type, record, fields: [] };

  const object = type === "TASK" ? null : type;
  const [stored, definitions] = object
    ? await Promise.all([loadCustomFieldValues(user.tenantId, object, [record.id]), listCustomFieldDefinitions(user.tenantId, object, record.typeId)])
    : [null, []];
  const ctx = contextFor(user, shared, record.leadName);
  const raw = new Map((rawChanges(row, row.action.toUpperCase()) ?? []).map((item) => [item.field, item]));
  const stopped = change.undo.state === "NONE" ? change.undo.note ?? "This can't be undone" : await mayEdit(user, type, record.id);
  const fields: PlanField[] = [];
  for (const shown of change.changes) {
    const { before, after } = raw.get(shown.field) ?? {};
    const key = customKey(shown.field);
    const definition = key ? definitions.find((item) => item.key === key) : null;
    const customType = String(definition?.type ?? "").toUpperCase();
    const current = plain(key ? stored?.get(record.id)?.[key] : record[shown.field]);
    const status = type === "LEAD" && shown.field === "status";
    const compared = (value: unknown) => (status && !isBlank(value) ? leadStatusKey(value) : value);
    const kind = shown.field === "amount" || numberTypes.includes(customType) ? "number"
      : ["expectedCloseDate", "dueAt", "reminderAt"].includes(shown.field) || customType === "DATE" || customType === "DATETIME" ? "date"
        : Array.isArray(current) || Array.isArray(after) ? "json" : "text";
    const refusal = !undoable(row, type, shown.field) ? "This field has no Undo" : key && !definition ? "The field is no longer in use" : stopped ?? await fieldRefusal(user, type, record, shown.field, before);
    fields.push({
      ...shown,
      now: fieldValue(type, shown.field, current, ctx, record.typeId)?.value ?? null,
      ...fieldState({ kind, current: compared(current), before: compared(before), after: compared(after), beforeUnknown: shown.beforeUnknown, changedLater: later.has(shown.field), settled: !!settled?.fields.has(shown.field), refusal }),
      to: isBlank(before) ? null : before,
    });
  }
  return { change, type, record, fields };
}

/** Why this person can't change this record at all; null when they can. The checks of the record's own address. */
async function mayEdit(user: Viewer, type: RecordType, id: string): Promise<string | null> {
  if (!canUseModule(user, MODULES[type], "write")) return "Your role can't change this record";
  try {
    if (type === "LEAD") assertLeadAction(user, "edit");
    if (type === "OPPORTUNITY") {
      await assertFeatureEnabled(user.tenantId, "opportunityEnabled");
      await assertOpportunityRecordsAction(user, "edit", [id]);
    }
    return null;
  } catch (error) {
    return reasonOf(error);
  }
}

async function fieldRefusal(user: Viewer, type: RecordType, record: OpenRecord, field: string, before: unknown): Promise<string | null> {
  if ((field === "name" || field === "title") && isBlank(before)) return "It can't be empty";
  if (field === "ownerId") {
    if (isBlank(before)) return "It had no owner before";
    if (!(await personName(user.tenantId, String(before)))) return "The earlier owner is no longer an active user";
    if (type === "TASK") return null;
    try { await assertCanChangeOwner(user, type, [record.id]); return null; } catch (error) { return reasonOf(error); }
  }
  if (type === "TASK") return field === "status" && before === "COMPLETED" ? "This would complete the task again. Complete it on the task itself" : null;
  // The CRM's own update leaves out a field this person may not change, without a word.
  if (fieldPermissionMap(user, MODULES[type], record.typeId)[customKey(field) ?? field] === "readonly") return "You can't change this field";
  if (field === "stageId" && !(await queryOne(`select 1 as found from "StageDefinition" where "tenantId" = $1 and id = $2 and "opportunityTypeId" = $3 and "archivedAt" is null`, [user.tenantId, String(before ?? ""), record.typeId]))) return "The earlier stage is no longer in use";
  return null;
}

/** A refusal of the CRM's own functions, in words that fit after "Company (…". */
function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (error instanceof FieldRuleError || error instanceof PhoneValidationError) return message.replace(/\.$/, "");
  if (error instanceof AccessDeniedError || error instanceof ModuleAccessError || error instanceof TaskLinkNotAllowedError) return String(error.userMessage).replace(/\.$/, "");
  if (message === "LEAD_STATUS_UNKNOWN") return "The earlier status is no longer in use";
  if (message.startsWith("DUPLICATE_RULE_BLOCK")) return "A duplicate rule stopped it: another record has the same details";
  if (message === "TASK_COMPLETION_NOTE_REQUIRED") return "The task needs a completion note";
  if (message === "REASSIGNMENT_LIMIT_EXCEEDED") return "The owner of this record has been changed too often lately";
  if (message === "REASSIGNMENT_TARGET_USER_NOT_FOUND") return "The earlier owner is no longer in this workspace";
  if (message.startsWith("FEATURE_DISABLED") || message.startsWith("MODULE_DISABLED")) return "That part of the CRM isn't switched on";
  logEvent("warn", "MCP_UNDO_FAILED", { error: errorDetail(error) });
  return "It couldn't be changed";
}

/** One change with the values the record holds now. Null: not there, or not this person's to see. */
export async function openAiChange(user: Viewer, id: string): Promise<AiChangeOpened | null> {
  const [row] = await readRows(user, [id]);
  const plan = row ? await planOf(user, row) : null;
  if (!plan) return null;
  const hints: string[] = [];
  let { change } = plan;
  if (row.entityType === "CASE" || row.entityType === "APPLICATION") {
    change = { ...change, changes: await otherChanges(user, row, row.entityType) };
  } else if (row.entityType === "NOTE" || row.entityType === "ACTIVITY") hints.push("The text is on the record itself.");
  if (row.entityType === "PORTAL" && plan.fields.length) hints.push("Only the draft goes back. Staging and the live portal stay as they are.");
  const ready = plan.fields.filter((field) => field.state === "READY");
  if (ready.some((field) => field.field === "status" && plan.type === "TASK") && plan.record?.status === "COMPLETED" && plan.record.recurrenceRule) hints.push("This task repeats. The next one that was made when it was completed stays.");
  if (ready.some((field) => field.field === "ownerId")) hints.push("People are told about a new owner as usual.");
  return { ...change, fields: plan.fields.map(({ to: _to, ...field }) => field), hints };
}

/** A case's or application's old and new values, for someone who can open it. */
async function otherChanges(user: Viewer, row: Row, type: "CASE" | "APPLICATION") {
  try {
    await assertCanOpen(user, type, row.entityId);
  } catch {
    return [];
  }
  const ctx = await loadHistoryContext(user, [row], { leadName: await linkedLeadName(user.tenantId, type, row.entityId) });
  return toChangeEntry(row, ctx, { type })?.changes ?? [];
}

// ---- undo -------------------------------------------------------------------------------------------------

/** Undoes these changes one after the other, the newest first, so a record changed twice ends where it began. */
export async function undoAiChanges(user: Viewer, ids: unknown): Promise<AiUndoResult[]> {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string" || !id || id.length > 64)) throw new McpSettingsError("Choose the changes to undo.");
  const asked = [...new Set(ids as string[])];
  if (asked.length > AI_UNDO_MAX) throw new McpSettingsError(`At most ${AI_UNDO_MAX} changes can be undone at once.`);
  const rows = await readRows(user, asked);
  const results: AiUndoResult[] = [];
  for (const row of rows) results.push(await undoOne(user, row));
  const found = new Set(rows.map((row) => row.id));
  for (const id of asked) if (!found.has(id)) results.push({ id, record: "", outcome: "REFUSED", message: "This change wasn't found.", left: [] });
  return results;
}

async function undoOne(user: Viewer, row: Row): Promise<AiUndoResult> {
  const answer = (record: string, outcome: AiUndoResult["outcome"], message: string, left: AiUndoResult["left"] = []): AiUndoResult => ({ id: row.id, record, outcome, message, left });
  let record = "";
  try {
    // One undo of a record at a time: a second press in the same moment is told so, and a later one finds the mark.
    return await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
      const lock = await tx.query<{ locked: boolean }>("select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as locked", [`mcp-undo:${user.tenantId}:${row.entityType}:${row.entityId}`]);
      const plan = await planOf(user, row, tx);
      if (!plan) return answer("", "REFUSED", "This change wasn't found.");
      record = plan.change.record.name;
      if (!lock.rows[0]?.locked) return answer(record, "REFUSED", "This record is being changed by another undo right now. Look again in a moment.");
      if (plan.change.undo.state !== "OFFERED") return answer(record, plan.change.undo.state === "NONE" ? "REFUSED" : "NOTHING", plan.change.undo.note ?? "You can't undo this change.");
      if (row.entityType === "PORTAL") {
        if (!(await putDraftBack(user, row, Number(plan.fields[0]?.to)))) return answer(record, "REFUSED", "Nothing was undone: somebody has worked on the draft since.");
        await writeAuditRow(user, { ...MARK, entityId: row.id, after: { entityType: row.entityType, entityId: row.entityId, fields: ["draft"] } }, tx);
        return answer(record, "UNDONE", `The draft is version ${plan.fields[0].to} again. What the AI app made is kept as a version too.`);
      }
      const ready = plan.fields.filter((field) => field.state === "READY");
      const left = plan.fields.filter((field) => field.state !== "READY").map((field) => ({ label: field.label, reason: field.reason ?? "", type: field.type, now: field.now }));
      if (!ready.length) return answer(record, left.every((field) => field.reason.startsWith("Already") || field.reason.startsWith("Holds")) ? "NOTHING" : "REFUSED", undoMessage([], left), left);

      const wait = await putBack(user, plan.type!, row.entityId, ready);
      await writeAuditRow(user, { ...MARK, entityId: row.id, after: { entityType: row.entityType, entityId: row.entityId, fields: ready.map((field) => field.field), ...(wait ? { asked: true } : {}) } }, tx);
      if (wait) return answer(record, "ASKED", "A manager has to approve the change of owner. Until then it stays as it is.", left);
      return answer(record, left.length ? "PARTLY" : "UNDONE", undoMessage(ready.map((field) => field.label), left), left);
    });
  } catch (error) {
    return answer(record, "REFUSED", `Nothing was undone. ${reasonOf(error)}.`);
  }
}

/** The old values through the record's own update, all at once. True: it waits for an approval. */
async function putBack(user: Viewer, type: RecordType, id: string, fields: PlanField[]): Promise<boolean> {
  const gone = () => { throw new AccessDeniedError("The record is no longer there, or you can't change it"); };
  if (type !== "TASK" && fields.some((field) => field.field === "ownerId")) {
    const done = await reassignRecordOwner(user, type, id, { newOwnerId: String(fields[0].to), reason: "AI change undone" });
    if (!done) gone();
    return "pendingApproval" in done!;
  }
  const values: Record<string, unknown> = {};
  const custom: Record<string, unknown> = {};
  for (const field of fields) {
    const key = customKey(field.field);
    if (key) custom[key] = field.to;
    else values[field.field] = field.to;
  }
  if (type === "TASK") {
    const task = await getTaskForTenant(user, id);
    if (!task) gone();
    await assertTaskLinksAllowed(user, values, task);
    if (!(await updateTaskForTenant(user, id, values))) gone();
    return false;
  }
  if (Object.keys(custom).length) values.customFields = custom;
  if ("stageId" in values) values.stageChangeNote = "AI change undone";
  // `holdPairs`: a dropdown isn't put back when the choice that depends on it wouldn't belong any more.
  const saved = type === "LEAD" ? await updateLeadForTenant(user, id, values, { holdPairs: true, asItWas: true }) : await updateOpportunityForTenant(user, id, values, { holdPairs: true, feeHold: false });
  if (!saved) gone();
  return false;
}

/** Whether AI requests belongs in this person's menu for its changes: they answer for an agent, their own AI changed something, or they are the admin of a workspace that uses AI apps. */
export async function hasAiChanges(user: Viewer): Promise<boolean> {
  const found = await queryOne<{ yes: boolean }>(
    `select exists (select 1 from "McpAgent" where "tenantId" = $1 and ($3::boolean or "responsibleUserId" = $2))
         or ($3::boolean and exists (select 1 from "McpConnection" where "tenantId" = $1))
         or exists (select 1 from "AuditLog" a where a."tenantId" = $1 and a."userId" = $2 and a."createdAt" > now() - make_interval(days => $4) and a.metadata -> 'source' ->> 'kind' = 'AI_APP') as yes`,
    [user.tenantId, user.id, !!user.isTenantAdmin, AI_CHANGES_DAYS],
  );
  return !!found?.yes;
}
