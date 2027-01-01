// Change one field on many leads or opportunities, with a preview and an undo (old checklist #275,
// 25 Dec 2026). The rules and the shape of a run are in lib/bulk-field-update.ts.
//
//   - The preview reads; it never writes. It decides for exactly the records chosen: gets the new
//     value, already has it, or can't be changed and why.
//   - The change calls the normal update of each record (updateLeadForTenant,
//     updateOpportunityForTenant), one record at a time, so record access, field permissions, field
//     rules, the audit log, automations and webhooks all apply as for a single edit, and a record that
//     is refused doesn't stop the rest. This is what the bulk "Change status" does too.
//   - The undo reads each record's own audit line of the run for the old value, and puts it back
//     through the same update only while the record still holds the value the run gave it.
//
// Nothing here is stored outside the audit log, so there is no migration.
import { randomUUID } from "crypto";
import {
  BULK_CHANGE_UNDO_DAYS, BULK_FIELD_BATCH, BULK_FIELD_REQUEST_MAX, BULK_FIELD_UPDATE_MAX, BULK_NOUNS, BULK_QUIET_NOTE, BULK_RUN_ENTITY, BULK_RUN_OPEN_HOURS,
  bulkUndoState, decideChange, decideUndo, groupRefusals,
  type BulkApplyResult, type BulkChangeEntry, type BulkFieldChoice, type BulkFieldInput, type BulkFieldKind, type BulkFieldModule,
  type BulkPreview, type BulkRecordFacts, type BulkRefusal, type BulkSelection, type BulkUndoResult,
} from "@/lib/bulk-field-update";
import { formFieldType } from "@/lib/custom-field-types";
import { query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { fieldPermissionMap, type FieldAccess, type FieldPermissionModule } from "@/lib/field-permission-map";
import { checkRecordValues, FieldRuleError, fieldRuleKind, fieldValueProblem, leftBehindChoices, ruleFieldsFromRows, type FieldRuleMode, type RuleField } from "@/lib/field-rules";
import { matchOptionValue, optionLabelOf, optionValueOf, type FieldOption } from "@/lib/option-match";
import { PhoneValidationError } from "@/lib/phone";
import { customValueAsStored, listCustomFieldDefinitions, loadCustomFieldValues, type CustomFieldObject } from "@/lib/repositories/custom-field-values-postgres";
import { leadStatusKey } from "@/lib/repositories/lead-statuses-postgres";
import { buildLeadWhere, listLeadIdsForTenant } from "@/lib/repositories/leads-postgres";
import { buildWhere as buildOpportunityWhere, listOpportunityIdsForTenant, listOpportunityTypesForTenant } from "@/lib/repositories/opportunities-postgres";
import { writeAuditRow } from "@/lib/server/audit-write";
import { updateLeadForTenant, updateOpportunityForTenant } from "@/lib/server/crm";
import { getTenantTimeZone, isWallClockText, parseInWorkspaceZone } from "@/lib/server/date-format";
import { typedDateHint } from "@/lib/typed-date";
import { fieldRuleModeFor } from "@/lib/server/field-rules";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { customFieldsForRules, missingStageFields, needsFirst } from "@/lib/server/stage-rules";
import { matchStageReason, readStageRules, type StageRules } from "@/lib/stage-rules";
import { templateAllows } from "@/lib/template-actions";
import { UserError } from "@/lib/user-error";

// The signed-in person, as the routes pass it on (the same object the record updates take).
type BulkUser = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[] | null;
  [key: string]: unknown;
};

/** A request that can't be carried out as a whole; `message` is written for the person. */
export class BulkFieldError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409, message: string) {
    super(message);
    this.name = "BulkFieldError";
  }
}

const MODULES: Record<BulkFieldModule, { table: string; permission: FieldPermissionModule; object: CustomFieldObject; nameField: string }> = {
  LEAD: { table: '"Lead"', permission: "leads", object: "LEAD", nameField: "name" },
  OPPORTUNITY: { table: '"Opportunity"', permission: "opportunities", object: "OPPORTUNITY", nameField: "title" },
};

type StandardField = { key: string; label: string; input: BulkFieldInput; kind: BulkFieldKind; clearable: boolean };

// The fields of the edit forms for which one value on many records makes sense. Left out on purpose:
// the name or title, email and phone (one per person: the same on many records makes duplicates), the
// lead an opportunity belongs to, an opportunity's type (it decides the stages and fields), and the
// owner (it has its own action, "Assign", with a reason and approvals).
const STANDARD: Record<BulkFieldModule, StandardField[]> = {
  LEAD: [
    { key: "status", label: "Status", input: "LEAD_STATUS", kind: "text", clearable: false },
    { key: "source", label: "Source", input: "SOURCE", kind: "text", clearable: true },
    { key: "company", label: "Company", input: "TEXT", kind: "text", clearable: true },
  ],
  OPPORTUNITY: [
    { key: "stageId", label: "Stage", input: "STAGE", kind: "text", clearable: false },
    { key: "priority", label: "Priority", input: "PRIORITY", kind: "text", clearable: false },
    { key: "amount", label: "Amount", input: "NUMBER", kind: "number", clearable: true },
    { key: "expectedCloseDate", label: "Expected close date", input: "DATE", kind: "date", clearable: true },
  ],
};

const PRIORITIES: Record<string, string> = { LOW: "Low", MEDIUM: "Medium", HIGH: "High" };
const CUSTOM_PREFIX = "customFields.";
const TEXT_MAX = 200;

type Definition = { id: string; key: string; label: string; type: string; options: unknown; entityTypeId: string | null; isRequired: boolean };

type FieldRef = {
  module: BulkFieldModule;
  /** The name of the change in a record's history: "status", "customFields.course". */
  key: string;
  /** The name in field permissions and in the update's payload. */
  name: string;
  label: string;
  input: BulkFieldInput;
  kind: BulkFieldKind;
  clearable: boolean;
  definition: Definition | null;
};

const blank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

function requireTenant(user: BulkUser): string {
  if (!user.tenantId) throw new BulkFieldError(403, "Open a workspace first.");
  return user.tenantId;
}

const isAdmin = (user: BulkUser) => !!(user.isTenantAdmin || user.isPlatformAdmin);

/** Whether this person may change records without setting off automations and webhooks (owner's answer 20): workspace admins. */
export const mayRunQuietly = (user: BulkUser) => isAdmin(user);

// "Don't run automations and webhooks for this change": true only when it was asked for by someone who may.
function quietAsked(user: BulkUser, asked: unknown): boolean {
  if (asked !== true) return false;
  if (!mayRunQuietly(user)) throw new BulkFieldError(403, "Only a workspace admin can change records without running automations and webhooks.");
  return true;
}

// The same answer for a field that is hidden, read-only or doesn't exist, so a hidden one can't be found.
const fieldDenied = () => new AccessDeniedError("You can't change this field. Pick one from the list.", "BULK_FIELD_DENIED");

function accessOf(user: BulkUser, module: BulkFieldModule, name: string, typeId: string | null): FieldAccess {
  return fieldPermissionMap(user, MODULES[module].permission, typeId)[name] ?? "editable";
}

/** The opportunity types this person's templates set field permissions for. */
function typedScopes(user: BulkUser): string[] {
  const scopes = (Array.isArray(user.permissionTemplates) ? user.permissionTemplates : [])
    .flatMap((template) => Object.keys(template?.permissions?.fieldPermissions ?? {}))
    .filter((scope) => scope.startsWith("opportunity:"))
    .map((scope) => scope.slice("opportunity:".length));
  return [...new Set(scopes)];
}

function inputOf(type: string): BulkFieldInput {
  return String(type ?? "").toUpperCase() === "PHONE" ? "PHONE" : (formFieldType(type) as BulkFieldInput);
}

function kindOf(input: BulkFieldInput): BulkFieldKind {
  if (input === "NUMBER") return "number";
  if (input === "DATE" || input === "DATETIME") return "date";
  if (input === "MULTI_SELECT") return "json";
  return "text";
}

async function customDefinition(tenantId: string, module: BulkFieldModule, key: string): Promise<Definition | null> {
  return queryOne<Definition>(
    `select fd.id, fd.key, fd.label, fd.type, fd.options, fd."entityTypeId", fd."isRequired"
       from "FieldDefinition" fd
       join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
      where fd."tenantId" = $1 and od.name = $2 and fd."isCustom" = true and fd."deletedAt" is null and fd."isActive" = true and fd.key = $3
      order by fd."createdAt" asc limit 1`,
    [tenantId, module === "LEAD" ? "lead" : "opportunity", key],
  );
}

/** The field a request names, if this person may change it somewhere; refused otherwise. */
async function resolveField(user: BulkUser, module: BulkFieldModule, key: unknown): Promise<FieldRef> {
  const tenantId = requireTenant(user);
  if (typeof key !== "string" || !key || key.length > 200) throw fieldDenied();
  let ref: FieldRef;
  if (key.startsWith(CUSTOM_PREFIX)) {
    const definition = await customDefinition(tenantId, module, key.slice(CUSTOM_PREFIX.length));
    if (!definition) throw fieldDenied();
    const input = inputOf(definition.type);
    ref = { module, key, name: definition.key, label: definition.label, input, kind: kindOf(input), clearable: !definition.isRequired, definition };
  } else {
    const standard = STANDARD[module].find((field) => field.key === key);
    if (!standard) throw fieldDenied();
    ref = { module, key, name: standard.key, label: standard.label, input: standard.input, kind: standard.kind, clearable: standard.clearable, definition: null };
  }
  // Opportunity fields are set per type: refused here only when no type leaves the field open.
  const scopes: Array<string | null> = module === "LEAD" ? [null] : ref.definition?.entityTypeId ? [ref.definition.entityTypeId] : [null, ...typedScopes(user)];
  if (!scopes.some((typeId) => accessOf(user, module, ref.name, typeId) === "editable")) throw fieldDenied();
  return ref;
}

type Change = {
  ref: FieldRef;
  /** As a record holds it once saved: what "already has this value" and the undo compare with. */
  value: unknown;
  valueLabel: string;
  /** What the update is sent (a custom value goes as it was entered, like the edit form's). */
  send: unknown;
  stage: { typeId: string; name: string; isClosed: boolean; rules: StageRules; custom: Awaited<ReturnType<typeof customFieldsForRules>> } | null;
};

/** The new value, checked once for the whole request. */
async function prepareChange(user: BulkUser, ref: FieldRef, raw: unknown): Promise<Change> {
  const tenantId = requireTenant(user);
  const empty = blank(raw);
  if (empty && !ref.clearable) throw new BulkFieldError(400, ref.definition ? `${ref.label} is required, so it can't be emptied.` : `Choose a value for ${ref.label}.`);
  if (empty) return { ref, value: null, valueLabel: "", send: null, stage: null };
  // Text, a number, yes or no; a list of those only for a field that takes several choices.
  const plain = (item: unknown) => (typeof item === "string" && item.length <= 10000) || typeof item === "number" || typeof item === "boolean";
  const fits = Array.isArray(raw) ? ref.input === "MULTI_SELECT" && raw.length <= 200 && raw.every(plain) : plain(raw);
  if (!fits) throw new BulkFieldError(400, `That isn't a value ${ref.label} can hold.`);

  if (ref.definition) {
    const definition = ref.definition;
    const options = Array.isArray(definition.options) ? (definition.options as FieldOption[]) : [];
    const chosen = ref.input === "DROPDOWN" ? [raw] : ref.input === "MULTI_SELECT" ? (Array.isArray(raw) ? raw : [raw]) : [];
    if (options.length && chosen.some((item) => matchOptionValue(options, item) === null)) throw new BulkFieldError(400, `Choose one of the choices of ${ref.label}.`);
    let value: unknown;
    try {
      value = customValueAsStored(definition, raw, { phoneCountry: ref.input === "PHONE" ? await getTenantPhoneCountry(tenantId) : undefined, timeZone: isWallClockText(raw) ? await getTenantTimeZone(tenantId) : undefined });
    } catch (error) {
      if (error instanceof PhoneValidationError) throw new BulkFieldError(400, error.message);
      if (ref.input === "DATE" || ref.input === "DATETIME") throw new BulkFieldError(400, `${ref.label}: this date can't be read. ${typedDateHint()}`);
      throw new BulkFieldError(400, `That isn't a value ${ref.label} can hold.`);
    }
    const label = typeof value === "boolean" ? (value ? "Yes" : "No")
      : Array.isArray(value) ? value.map((item) => optionLabel(options, item)).join(", ")
      : ref.input === "DROPDOWN" ? optionLabel(options, value) : String(value ?? "");
    return { ref, value, valueLabel: label.slice(0, TEXT_MAX), send: raw, stage: null };
  }

  if (ref.input === "LEAD_STATUS") {
    const text = String(raw).trim();
    const statuses = await query<{ key: string; label: string }>(`select key, label from "LeadStatusDefinition" where "tenantId" = $1 and "isActive" order by "order", label`, [tenantId]);
    const all = statuses.length ? statuses : await query<{ key: string; label: string }>(`select key, label from "LeadStatusDefinition" where "tenantId" = $1 limit 1`, [tenantId]);
    // A workspace without statuses of its own keeps the old free text, as a single edit does.
    if (!all.length) return { ref, value: text.slice(0, 60), valueLabel: text.slice(0, 60), send: text.slice(0, 60), stage: null };
    const match = statuses.find((status) => status.key === leadStatusKey(text) || status.label.toLowerCase() === text.toLowerCase());
    if (!match) throw new BulkFieldError(400, "Choose one of the workspace's lead statuses.");
    return { ref, value: match.key, valueLabel: match.label, send: match.key, stage: null };
  }
  if (ref.input === "STAGE") {
    const stage = await queryOne<{ id: string; name: string; typeId: string; isClosed: boolean; rules: unknown }>(
      `select id, name, "opportunityTypeId" as "typeId", "isClosed", rules from "StageDefinition" where "tenantId" = $1 and id = $2 and "archivedAt" is null limit 1`,
      [tenantId, String(raw)],
    );
    if (!stage) throw new BulkFieldError(400, "Choose a stage from the list.");
    const rules = readStageRules(stage.rules);
    const custom = await customFieldsForRules(tenantId, rules, stage.typeId);
    return { ref, value: stage.id, valueLabel: stage.name, send: stage.id, stage: { typeId: stage.typeId, name: stage.name, isClosed: stage.isClosed, rules, custom } };
  }
  if (ref.input === "PRIORITY") {
    const priority = String(raw).trim().toUpperCase();
    if (!PRIORITIES[priority]) throw new BulkFieldError(400, "Choose Low, Medium or High.");
    return { ref, value: priority, valueLabel: PRIORITIES[priority], send: priority, stage: null };
  }
  if (ref.input === "NUMBER") {
    const number = typeof raw === "number" ? raw : Number(String(raw).trim());
    if (!Number.isFinite(number) || number < 0 || number > 1e13) throw new BulkFieldError(400, `Enter ${ref.label.toLowerCase()} as a number of 0 or more.`);
    return { ref, value: number, valueLabel: String(number), send: number, stage: null };
  }
  if (ref.input === "DATE") {
    const date = parseInWorkspaceZone(raw, isWallClockText(raw) ? await getTenantTimeZone(tenantId) : "UTC");
    if (!date) throw new BulkFieldError(400, `${ref.label}: this date can't be read. ${typedDateHint()}`);
    return { ref, value: date.toISOString(), valueLabel: date.toISOString(), send: date.toISOString(), stage: null };
  }
  const text = String(raw).trim().slice(0, TEXT_MAX);
  if (!text) {
    if (!ref.clearable) throw new BulkFieldError(400, `Choose a value for ${ref.label}.`);
    return { ref, value: null, valueLabel: "", send: null, stage: null };
  }
  return { ref, value: text, valueLabel: text, send: text, stage: null };
}

function optionLabel(options: FieldOption[], value: unknown) {
  const match = options.find((option) => optionValueOf(option) === String(value));
  return match === undefined ? String(value ?? "") : optionLabelOf(match);
}

// ---- reading the records -------------------------------------------------------------------------

type RecordRow = { id: string; name: string | null; typeId: string | null; [column: string]: unknown };

type Loaded = {
  rows: Map<string, RecordRow>;
  /** Ids in the workspace that this person's access doesn't reach. */
  outOfReach: Set<string>;
  custom: Map<string, Record<string, unknown>> | null;
};

async function loadRecords(user: BulkUser, ref: FieldRef, ids: string[]): Promise<Loaded> {
  const tenantId = requireTenant(user);
  const table = MODULES[ref.module].table;
  // The same conditions as the list and the record page: workspace, not merged away, record access.
  const where = ref.module === "LEAD" ? buildLeadWhere(user as never, null) : buildOpportunityWhere(user as never, null);
  const columns = ref.module === "LEAD"
    ? 'id, name, null::text as "typeId", status, source, company'
    : 'id, title as name, "opportunityTypeId"::text as "typeId", "stageId", priority, amount, "expectedCloseDate"';
  const found = await query<RecordRow>(`select ${columns} from ${table} ${where.sql} and id = any($${where.values.length + 1}::text[])`, [...where.values, ids]);
  const rows = new Map(found.map((row) => [String(row.id), row]));
  const missing = ids.filter((id) => !rows.has(id));
  const outOfReach = new Set<string>();
  if (missing.length) {
    const there = await query<{ id: string }>(`select id from ${table} where "tenantId" = $1 and "mergedIntoId" is null and id = any($2::text[])`, [tenantId, missing]);
    for (const row of there) outOfReach.add(String(row.id));
  }
  const custom = ref.definition && rows.size ? await loadCustomFieldValues(tenantId, MODULES[ref.module].object, [...rows.keys()]) : null;
  return { rows, outOfReach, custom };
}

/** A value in the form two values of the field are compared in: a status by its key ("Follow up" is FOLLOW_UP). */
function comparable(ref: FieldRef, value: unknown): unknown {
  return ref.input === "LEAD_STATUS" && !blank(value) ? leadStatusKey(value) : value;
}

/** What the record holds in this field now, in that form. */
function currentValue(ref: FieldRef, row: RecordRow, loaded: Loaded): unknown {
  if (ref.definition) return loaded.custom?.get(row.id)?.[ref.name] ?? null;
  return comparable(ref, row[ref.name] ?? null);
}

// Per opportunity type (null for leads): the person's access to the field, and the workspace's rules for it.
type TypeFacts = { access: FieldAccess; mayEdit: boolean; onType: boolean; nameHidden: boolean; mode: FieldRuleMode; fields: RuleField[] | null };

class TypeCache {
  private readonly facts = new Map<string, TypeFacts>();
  private timeZone: string | undefined;
  readonly now = new Date();
  constructor(private readonly user: BulkUser, private readonly ref: FieldRef) {}

  async of(typeId: string | null): Promise<TypeFacts> {
    const key = typeId ?? "";
    const known = this.facts.get(key);
    if (known) return known;
    const { user, ref } = this;
    const kind = MODULES[ref.module];
    const onType = !ref.definition?.entityTypeId || ref.definition.entityTypeId === typeId;
    let fields: RuleField[] | null = null;
    if (ref.definition && onType) {
      const all = ruleFieldsFromRows(await listCustomFieldDefinitions(requireTenant(user), kind.object, typeId));
      const own = all.find((field) => field.key === ref.name);
      // Its own rules, the dropdown it depends on, or a dropdown that depends on it.
      if (own && (own.rules || own.dependsOn || all.some((field) => field.dependsOn?.parentKey === ref.name))) fields = all;
    }
    const facts: TypeFacts = {
      access: accessOf(user, ref.module, ref.name, typeId),
      mayEdit: ref.module === "LEAD" ? templateAllows(user, "leads", "edit") : templateAllows(user, "opportunities", "edit", typeId),
      onType,
      nameHidden: isFieldHidden(user, kind.permission, kind.nameField, typeId),
      mode: fieldRuleModeFor(user as never, kind.permission, typeId, { holdPairs: true }),
      fields,
    };
    this.facts.set(key, facts);
    return facts;
  }

  /** The workspace's rule or dependent dropdown that `value` breaks on a record with these stored values. */
  async ruleProblem(type: TypeFacts, value: unknown, sent: unknown, stored: Record<string, unknown> | undefined): Promise<BulkRecordFacts["ruleProblem"]> {
    if (!type.fields || type.mode.enforce === false) return null;
    const name = this.ref.name;
    const field = type.fields.find((item) => item.key === name)!;
    const dated = fieldRuleKind(field.type) === "date" && !!field.rules?.date;
    if (dated && !this.timeZone) this.timeZone = await getTenantTimeZone(requireTenant(this.user));
    const context = { now: this.now, timeZone: this.timeZone };
    const message = blank(value) ? undefined : checkRecordValues({ fields: type.fields, next: { [name]: value }, current: stored ?? {}, raw: { [name]: sent }, hiddenKeys: type.mode.hiddenKeys, ...context })[name];
    if (message) {
      const ownRule = fieldValueProblem(field, String(field.type).toUpperCase() === "DATE" ? sent : value, context);
      return { kind: ownRule ? "rule" : "parent", message };
    }
    // Changing this dropdown alone would leave a dropdown that depends on it with a choice that
    // doesn't fit (owner's answer 32): the record is refused, nothing is cleared for it.
    const [left] = leftBehindChoices({ fields: type.fields, next: { [name]: blank(value) ? null : value }, current: stored ?? {}, hiddenKeys: type.mode.hiddenKeys });
    if (!left) return null;
    return {
      kind: "child",
      message: blank(value)
        ? `Its ${left.childLabel} needs a ${left.parentLabel}. Empty ${left.childLabel} on these records first.`
        : `Its ${left.childLabel} wouldn't belong to the new ${left.parentLabel}. Change or empty ${left.childLabel} on these records first.`,
    };
  }
}

type Judged = { id: string; name: string | null; facts: BulkRecordFacts };

/** The facts of each chosen record, in the order chosen. `change` is null for an undo (no new value to check). */
async function judge(user: BulkUser, ref: FieldRef, ids: string[], change: Change | null, types = new TypeCache(user, ref)): Promise<Judged[]> {
  const loaded = await loadRecords(user, ref, ids);
  const judged: Judged[] = [];
  const stage = change?.stage?.rules.required.length ? change.stage : null;
  const dealValues = stage?.custom.length && loaded.rows.size ? await loadCustomFieldValues(requireTenant(user), "OPPORTUNITY", [...loaded.rows.keys()]) : null;
  const stageProblem = (row: RecordRow) => {
    const missing = stage && stage.typeId === row.typeId ? missingStageFields(user, stage.rules, stage.custom, { ...row, opportunityTypeId: stage.typeId, customFields: dealValues?.get(row.id) ?? {} }) : [];
    return stage && missing.length ? { kind: "stage" as const, message: needsFirst(stage.name, missing) } : null;
  };
  for (const id of ids) {
    const row = loaded.rows.get(id);
    if (!row) {
      judged.push({ id, name: null, facts: { visible: false, exists: loaded.outOfReach.has(id), mayEdit: false, fieldAccess: "editable", onType: true, stageFits: true, current: null, ruleProblem: null } });
      continue;
    }
    const type = await types.of(row.typeId);
    const current = currentValue(ref, row, loaded);
    const open = type.mayEdit && type.access === "editable" && type.onType;
    judged.push({
      id,
      name: type.nameHidden ? null : row.name,
      facts: {
        visible: true,
        exists: true,
        mayEdit: type.mayEdit,
        fieldAccess: type.access,
        onType: type.onType,
        stageFits: !change?.stage || change.stage.typeId === row.typeId,
        current,
        ruleProblem: change && open ? stageProblem(row) ?? await types.ruleProblem(type, change.value, change.send, loaded.custom?.get(id)) : null,
      },
    });
  }
  return judged;
}

function cleanIds(ids: unknown, max: number, noun: [string, string]): string[] {
  const list = Array.isArray(ids) ? [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 128))] : [];
  if (!list.length) throw new BulkFieldError(400, `Choose at least one ${noun[0]}.`);
  if (list.length > max) throw new BulkFieldError(400, `At most ${max.toLocaleString("en-IN")} ${noun[1]} can be changed at once. Narrow the selection.`);
  return list;
}

/** The records chosen: the ticked ones, or every record the list's search and filters match. */
async function chosenIds(user: BulkUser, module: BulkFieldModule, selection: BulkSelection | null | undefined): Promise<string[]> {
  const noun = BULK_NOUNS[module];
  if (!selection || typeof selection !== "object") throw new BulkFieldError(400, `Choose at least one ${noun[0]}.`);
  if (!("all" in selection) || selection.all !== true) return cleanIds((selection as { ids?: unknown }).ids, BULK_FIELD_UPDATE_MAX, noun);
  let filters: unknown = selection.filters ?? null;
  if (typeof filters === "string") {
    try { filters = filters ? JSON.parse(filters) : null; } catch { throw new BulkFieldError(400, "The list's filters couldn't be read. Reload the page and try again."); }
  }
  const q = typeof selection.q === "string" ? selection.q : null;
  const typeId = typeof selection.opportunityTypeId === "string" && selection.opportunityTypeId ? selection.opportunityTypeId : null;
  const matching = module === "LEAD"
    ? await listLeadIdsForTenant(user as never, filters as never, BULK_FIELD_UPDATE_MAX, q)
    : await listOpportunityIdsForTenant(user as never, filters as never, typeId, BULK_FIELD_UPDATE_MAX, q);
  if (matching.truncated) throw new BulkFieldError(400, `More than ${BULK_FIELD_UPDATE_MAX.toLocaleString("en-IN")} ${noun[1]} match. At most ${BULK_FIELD_UPDATE_MAX.toLocaleString("en-IN")} can be changed at once: narrow the filters.`);
  if (!matching.ids.length) throw new BulkFieldError(400, `No ${noun[1]} match any more. Reload the list.`);
  return matching.ids;
}

const nameless = (module: BulkFieldModule) => (module === "LEAD" ? "A lead" : "An opportunity");

// ---- the list of fields ----------------------------------------------------------------------------

/** The fields this person may change in bulk, with what each one's box needs. `typeId`: the opportunity type the list shows. */
export async function listBulkFieldChoices(user: BulkUser, module: BulkFieldModule, typeId: string | null = null): Promise<BulkFieldChoice[]> {
  const tenantId = requireTenant(user);
  const open = (name: string, scope: string | null = typeId) => accessOf(user, module, name, scope) === "editable";
  const choices: BulkFieldChoice[] = [];
  for (const field of STANDARD[module]) {
    if (!open(field.key)) continue;
    const choice: BulkFieldChoice = { key: field.key, label: field.label, input: field.input, custom: false, clearable: field.clearable };
    if (field.input === "LEAD_STATUS") {
      choice.options = (await query<{ key: string; label: string }>(`select key, label from "LeadStatusDefinition" where "tenantId" = $1 and "isActive" order by "order", label`, [tenantId])).map((status) => ({ value: status.key, label: status.label }));
    } else if (field.input === "PRIORITY") {
      choice.options = Object.entries(PRIORITIES).map(([value, label]) => ({ value, label }));
    } else if (field.input === "STAGE") {
      // A stage belongs to one type: offered once the list shows one type.
      if (!typeId) continue;
      const type = (await listOpportunityTypesForTenant(user as never)).find((item: { id: string }) => item.id === typeId);
      choice.options = (type?.stages ?? []).map((stage: { id: string; name: string; isClosed: boolean; rules?: unknown }) => ({ value: stage.id, label: stage.name, closed: !!stage.isClosed, reasons: readStageRules(stage.rules).reasons }));
      if (!choice.options?.length) continue;
    }
    choices.push(choice);
  }
  const hidden = new Set(Object.entries(fieldPermissionMap(user, MODULES[module].permission, typeId)).filter(([, access]) => access === "hidden").map(([name]) => name));
  const customFields = ruleFieldsFromRows(await listCustomFieldDefinitions(tenantId, MODULES[module].object, module === "LEAD" ? null : typeId));
  for (const field of customFields) {
    if (!open(field.key, field.entityTypeId ?? typeId)) continue;
    const dependents = hidden.has(field.key) ? [] : customFields.filter((other) => other.dependsOn?.parentKey === field.key && !hidden.has(other.key)).map((other) => other.label);
    const input = inputOf(field.type);
    const options = Array.isArray(field.options) ? (field.options as FieldOption[]) : [];
    choices.push({
      key: `${CUSTOM_PREFIX}${field.key}`,
      label: field.label,
      input,
      custom: true,
      clearable: !field.isRequired,
      ...(input === "DROPDOWN" || input === "MULTI_SELECT" ? { options: options.map((option) => ({ value: optionValueOf(option), label: optionLabelOf(option) })) } : {}),
      dependsOnLabel: field.dependsOn && !hidden.has(field.dependsOn.parentKey) ? field.dependsOn.parentLabel : null,
      ...(dependents.length ? { dependentLabels: dependents } : {}),
    });
  }
  return choices;
}

// ---- preview ------------------------------------------------------------------------------------

/** What changing `field` to `value` would do to exactly the records chosen. Reads only. */
export async function previewBulkFieldUpdate(user: BulkUser, input: { module: BulkFieldModule; field: unknown; value: unknown; selection: BulkSelection | null | undefined; quiet?: unknown }): Promise<BulkPreview> {
  const quiet = quietAsked(user, input.quiet);
  const ref = await resolveField(user, input.module, input.field);
  const change = await prepareChange(user, ref, input.value);
  const ids = await chosenIds(user, input.module, input.selection);
  const types = new TypeCache(user, ref);
  const willChange: string[] = [];
  const refused: Array<{ reason: BulkRefusal; name: string | null; detail?: string | null }> = [];
  let same = 0;
  for (let start = 0; start < ids.length; start += 500) {
    for (const record of await judge(user, ref, ids.slice(start, start + 500), change, types)) {
      const decision = decideChange(ref.kind, comparable(ref, change.value), record.facts);
      if (decision.outcome === "change") willChange.push(record.id);
      else if (decision.outcome === "same") same += 1;
      // A record out of this person's reach is counted without its name.
      else refused.push({ reason: decision.reason, name: record.facts.visible ? record.name ?? nameless(input.module) : null, detail: decision.detail });
    }
  }
  return {
    total: ids.length,
    change: willChange.length,
    same,
    refused: groupRefusals(refused),
    ids: willChange,
    field: { key: ref.key, label: ref.label, input: ref.input },
    value: change.value,
    valueLabel: change.valueLabel,
    quiet,
  };
}

// ---- the change -----------------------------------------------------------------------------------

type RunRow = { id: string; action: string; userId: string; after: Record<string, any> | null; recent?: boolean; open?: boolean };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const canonical = (value: unknown) => JSON.stringify(value ?? null);

async function stageInUse(tenantId: string, stageId: unknown): Promise<boolean> {
  return !!(await queryOne(`select 1 as found from "StageDefinition" where "tenantId" = $1 and id = $2 and "archivedAt" is null limit 1`, [tenantId, String(stageId ?? "")]));
}

/**
 * One record through its normal update. Null when it was saved; why not otherwise.
 * A parent dropdown changed alone is held to answer 32 (`holdPairs`): refused when the record's dependent
 * choice wouldn't belong any more. `quiet`: without automations, webhooks and connected-app events.
 */
async function writeOne(user: BulkUser, ref: FieldRef, id: string, value: unknown, note: string | null, quiet: boolean, undo = false): Promise<{ reason: BulkRefusal; detail?: string } | null> {
  try {
    const payload: Record<string, unknown> = ref.definition ? { customFields: { [ref.name]: value } } : { [ref.name]: value, ...(note ? { stageChangeNote: note } : {}) };
    const options = { holdPairs: true, ...(quiet ? { quiet: true } : {}), ...(undo ? { asItWas: true } : {}), ...(ref.input !== "STAGE" ? {} : undo ? { feeHold: false } : { stageRules: true }) };
    const saved = ref.module === "LEAD" ? await updateLeadForTenant(user as never, id, payload, options) : await updateOpportunityForTenant(user as never, id, payload, options);
    return saved ? null : { reason: "GONE" };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    // The module was switched off meanwhile: the whole request stops.
    if (message.startsWith("FEATURE_DISABLED")) throw error;
    if (error instanceof FieldRuleError) return { reason: error.leftBehind.length ? "CHILD_LEFT_BEHIND" : ref.input === "STAGE" ? "STAGE_FIELDS" : "FIELD_RULE", detail: error.message };
    if (error instanceof AccessDeniedError) return { reason: "NOT_YOURS" };
    if (error instanceof UserError) return { reason: "FIELD_RULE", detail: message };
    if (message === "LEAD_STATUS_UNKNOWN") return { reason: "STATUS_GONE" };
    if (message.startsWith("DUPLICATE_RULE_BLOCK")) return { reason: "DUPLICATE" };
    logEvent("warn", "BULK_FIELD_UPDATE_RECORD_FAILED", { module: ref.module, field: ref.key, recordId: id, error: errorDetail(error) });
    return { reason: "FAILED" };
  }
}

/**
 * The audit line each of these records got for this field from this person's update: the first one
 * written at or after the moment that record's update started. An automation the update set off may
 * change the same field again straight away; its line comes later and says what did it.
 */
async function auditLinesOf(user: BulkUser, ref: FieldRef, written: Array<{ id: string; startedAt: string }>): Promise<Map<string, string>> {
  if (!written.length) return new Map();
  const rows = await query<{ id: string; entityId: string }>(
    `select distinct on (a."entityId") a.id, a."entityId"
       from unnest($4::text[], $5::timestamptz[]) as w(id, started)
       join "AuditLog" a on a."entityId" = w.id and a."createdAt" >= w.started
      where a."tenantId" = $1 and a."entityType" = $2 and a.action = 'UPDATE' and a."userId" = $3 and jsonb_exists(a.diff, $6)
      order by a."entityId", a."createdAt" asc, (a.metadata -> 'source' is not null) asc, a.id asc`,
    [requireTenant(user), ref.module, user.id, written.map((record) => record.id), written.map((record) => record.startedAt), ref.key],
  );
  return new Map(rows.map((row) => [row.entityId, row.id]));
}

/**
 * Changes the field on one batch of records and adds the batch to the run. Without `runId` a new run
 * starts; with it, the batch joins that run, which must be this person's, for the same field and
 * value, recent, and not undone.
 */
export async function applyBulkFieldUpdate(
  user: BulkUser,
  input: { module: BulkFieldModule; field: unknown; value: unknown; ids: unknown; runId?: unknown; note?: unknown; quiet?: unknown },
): Promise<BulkApplyResult> {
  const tenantId = requireTenant(user);
  const quiet = quietAsked(user, input.quiet);
  const ref = await resolveField(user, input.module, input.field);
  const change = await prepareChange(user, ref, input.value);
  const ids = cleanIds(input.ids, BULK_FIELD_REQUEST_MAX, BULK_NOUNS[input.module]);
  const entityType = BULK_RUN_ENTITY[input.module];
  const note = typeof input.note === "string" && input.note.trim() ? input.note.trim().slice(0, 1000) : null;

  const reasons = change.stage?.rules.reasons ?? [];
  if (reasons.length && !matchStageReason(reasons, note)) throw new BulkFieldError(400, `Choose why they move to ${change.valueLabel}: ${reasons.join(", ")}.`);

  let runId: string = randomUUID();
  if (input.runId !== undefined && input.runId !== null) {
    const stale = () => new BulkFieldError(409, "This bulk change can't be continued. Start it again from the list.");
    if (typeof input.runId !== "string" || !UUID.test(input.runId)) throw stale();
    const rows = await query<RunRow>(
      `select a.id, a.action, a."userId", a.after - 'records' as after, a."createdAt" > now() - make_interval(hours => $4) as open
         from "AuditLog" a where a."tenantId" = $1 and a."entityType" = $2 and a."entityId" = $3`,
      [tenantId, entityType, input.runId, BULK_RUN_OPEN_HOURS],
    );
    // A run is quiet from its first batch to its last, or not at all.
    const mine = rows.length > 0 && rows.every((row) => row.action === "BULK_UPDATE" && row.userId === user.id && row.open && row.after?.field === ref.key && canonical(row.after?.value) === canonical(change.value) && (row.after?.quiet === true) === quiet);
    if (!mine) throw stale();
    const sent = rows.reduce((sum, row) => sum + Number(row.after?.requested ?? 0), 0);
    if (sent + ids.length > BULK_FIELD_UPDATE_MAX) throw new BulkFieldError(400, `At most ${BULK_FIELD_UPDATE_MAX.toLocaleString("en-IN")} ${BULK_NOUNS[input.module][1]} can be changed at once.`);
    runId = input.runId;
  }

  const refused: Array<{ reason: BulkRefusal; name: string | null; detail?: string | null }> = [];
  const written: Array<{ id: string; startedAt: string }> = [];
  let same = 0;
  // An error part way (the module switched off, the database gone for a moment) must not leave the
  // records already changed outside any run: they are recorded below, then the error goes on.
  let stoppedBy: unknown = null;
  try {
    for (const record of await judge(user, ref, ids, change)) {
      const decision = decideChange(ref.kind, comparable(ref, change.value), record.facts);
      const name = record.facts.visible ? record.name ?? nameless(input.module) : null;
      if (decision.outcome === "same") { same += 1; continue; }
      if (decision.outcome === "refused") { refused.push({ reason: decision.reason, name, detail: decision.detail }); continue; }
      // The audit log's times come from this server's clock too, to the millisecond.
      const startedAt = new Date().toISOString();
      const failure = await writeOne(user, ref, record.id, change.send, change.stage?.isClosed ? note : null, quiet);
      if (failure) refused.push({ ...failure, name });
      else written.push({ id: record.id, startedAt });
    }
  } catch (error) {
    if (!written.length) throw error;
    stoppedBy = error;
  }
  // A record counts as changed when its own audit line says this field changed.
  const lines = await auditLinesOf(user, ref, written);
  const records = written.filter((record) => lines.has(record.id)).map((record) => ({ id: record.id, audit: lines.get(record.id)! }));
  same += written.length - records.length;

  await writeAuditRow(user as never, {
    action: "BULK_UPDATE",
    entityType,
    entityId: runId,
    after: {
      name: `${ref.label}: ${change.valueLabel || "emptied"}${quiet ? ` (${BULK_QUIET_NOTE})` : ""}`,
      // Made without automations, webhooks and connected-app events (admins only); its undo is too.
      ...(quiet ? { quiet: true } : {}),
      field: ref.key,
      fieldLabel: ref.label,
      input: ref.input,
      value: change.value,
      valueLabel: change.valueLabel,
      requested: ids.length,
      changed: records.length,
      same,
      refused: refused.length,
      records,
    },
  });
  if (stoppedBy) throw stoppedBy;
  return { runId, changed: records.length, same, refused: groupRefusals(refused) };
}

// ---- recent runs and undo ----------------------------------------------------------------------------

const sum = (rows: RunRow[], key: string) => rows.reduce((total, row) => total + Number(row.after?.[key] ?? 0), 0);

/** The bulk changes of the last 30 days that changed something: an admin's list holds everyone's, anyone else's their own. */
export async function listBulkChanges(user: BulkUser, module: BulkFieldModule): Promise<BulkChangeEntry[]> {
  const tenantId = requireTenant(user);
  const values: unknown[] = [tenantId, BULK_RUN_ENTITY[module], BULK_CHANGE_UNDO_DAYS];
  const own = isAdmin(user) ? "" : `and a."userId" = $${values.push(user.id)}`;
  const rows = await query<RunRow & { runId: string; userName: string | null; createdAt: string | Date }>(
    `with runs as (
       select a."entityId" as id
         from "AuditLog" a
        where a."tenantId" = $1 and a."entityType" = $2 and a.action = 'BULK_UPDATE'
          and a."createdAt" > now() - make_interval(days => $3) ${own}
        group by a."entityId"
       having sum(coalesce((a.after->>'changed')::int, 0)) > 0
        order by min(a."createdAt") desc
        limit 50
     )
     select a.id, a."entityId" as "runId", a.action, a."userId", coalesce(nullif(btrim(u.name), ''), case when u.id is not null then 'No name' end) as "userName", a."createdAt", a.after - 'records' - 'again' as after
       from "AuditLog" a
       join runs r on r.id = a."entityId"
       left join "User" u on u.id = a."userId" and u."tenantId" = a."tenantId"
      where a."tenantId" = $1 and a."entityType" = $2
      order by a."createdAt" asc, a.id asc`,
    values,
  );
  const byRun = new Map<string, typeof rows>();
  for (const row of rows) byRun.set(row.runId, [...(byRun.get(row.runId) ?? []), row]);
  const entries: BulkChangeEntry[] = [];
  for (const [id, lines] of byRun) {
    const updates = lines.filter((line) => line.action === "BULK_UPDATE");
    const undos = lines.filter((line) => line.action === "BULK_UNDO");
    const first = updates[0];
    if (!first) continue;
    const changed = sum(updates, "changed");
    // Records that couldn't be put back stay open and are tried again by the next undo (a new pass), so
    // only the last pass says how many are refused now, and they don't count towards "undone".
    const lastPass = Math.max(1, ...undos.map((line) => Number(line.after?.pass) || 1));
    const undone = { restored: sum(undos, "restored"), changedSince: sum(undos, "changedSince"), gone: sum(undos, "gone"), refused: sum(undos.filter((line) => (Number(line.after?.pass) || 1) === lastPass), "refused") };
    const state = bulkUndoState(changed, undone.restored + undone.changedSince + undone.gone);
    const key = String(first.after?.field ?? "");
    // A field hidden from this person since then keeps its value to itself.
    const name = key.startsWith(CUSTOM_PREFIX) ? key.slice(CUSTOM_PREFIX.length) : key;
    const hidden = isFieldHidden(user, MODULES[module].permission, name);
    entries.push({
      id,
      module,
      field: key,
      fieldLabel: String(first.after?.fieldLabel ?? "A field"),
      input: hidden ? null : (first.after?.input as BulkFieldInput | undefined) ?? null,
      value: hidden ? null : first.after?.value ?? null,
      valueLabel: hidden ? "Hidden" : String(first.after?.valueLabel ?? ""),
      by: { id: first.userId, name: first.userName || "Someone who has left" },
      at: new Date(first.createdAt).toISOString(),
      changed,
      undo: { state: state === "none" && undone.refused ? "partial" : state, by: undos[0]?.userName ?? null, at: undos[0] ? new Date(undos[0].createdAt).toISOString() : null, ...undone },
      canUndo: state !== "done" && changed > 0,
      quiet: first.after?.quiet === true,
    });
  }
  return entries.sort((a, b) => (a.at < b.at ? 1 : -1));
}

/**
 * Undoes the next batch of a run: each record that still holds the value the run gave it gets its
 * earlier value back, through its normal update. A record changed since is left as it is. Call again
 * until `done`. Once every record has been looked at, the run can't be undone again.
 * For the person who ran it, and for admins.
 */
export async function undoBulkChange(user: BulkUser, module: BulkFieldModule, runId: string, batch = BULK_FIELD_BATCH): Promise<BulkUndoResult> {
  const tenantId = requireTenant(user);
  const entityType = BULK_RUN_ENTITY[module];
  const notFound = () => new BulkFieldError(404, "This bulk change wasn't found.");
  if (typeof runId !== "string" || !UUID.test(runId)) throw notFound();
  const size = Math.min(BULK_FIELD_REQUEST_MAX, Math.max(1, Math.trunc(batch) || BULK_FIELD_BATCH));

  // One undo of a run at a time: a second request in the same moment is told to wait, and the next
  // one after this finishes starts where it ended.
  return withTransaction({ id: user.id, tenantId }, async (tx) => {
    const lock = await tx.query<{ locked: boolean }>(`select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as locked`, [`bulk-field-undo:${tenantId}:${runId}`]);
    if (!lock.rows[0]?.locked) throw new BulkFieldError(409, "This change is being undone right now. Look again in a moment.");
    const lines = (await tx.query<RunRow>(
      `select a.id, a.action, a."userId", a.after, a."createdAt" > now() - make_interval(days => $4) as recent
         from "AuditLog" a where a."tenantId" = $1 and a."entityType" = $2 and a."entityId" = $3
        order by a."createdAt" asc, a.id asc`,
      [tenantId, entityType, runId, BULK_CHANGE_UNDO_DAYS],
    )).rows;
    const updates = lines.filter((line) => line.action === "BULK_UPDATE");
    if (!updates.length) throw notFound();
    if (!isAdmin(user) && updates[0].userId !== user.id) throw new BulkFieldError(403, "Only the person who made this change, or an admin, can undo it.");
    if (!updates[0].recent) throw new BulkFieldError(409, `This change is more than ${BULK_CHANGE_UNDO_DAYS} days old, so it can't be undone any more.`);
    const changed: Array<{ id: string; audit: string }> = updates.flatMap((line) => (Array.isArray(line.after?.records) ? line.after!.records : []));
    if (!changed.length) throw new BulkFieldError(409, "This change didn't change any record, so there is nothing to undo.");
    // `records` of an undo: put back, changed since or gone, which is final. `again`: couldn't be put back
    // (not this person's, a rule, a failure), which stays open. A press of Undo is one pass over what is
    // open; when everything still open was already tried in the last pass, this press tries it again.
    const undos = lines.filter((line) => line.action === "BULK_UNDO");
    const idsOf = (line: RunRow, key: "records" | "again") => (Array.isArray(line.after?.[key]) ? (line.after![key] as Array<{ id: string }>).map((record) => String(record.id)) : []);
    const settled = new Set<string>(undos.flatMap((line) => idsOf(line, "records")));
    const open = changed.filter((record) => !settled.has(record.id));
    if (!open.length) throw new BulkFieldError(409, "This change has already been undone.");
    const lastPass = Math.max(1, ...undos.map((line) => Number(line.after?.pass) || 1));
    const tried = new Set<string>(undos.filter((line) => (Number(line.after?.pass) || 1) === lastPass).flatMap((line) => idsOf(line, "again")));
    let pass = lastPass;
    let left = open.filter((record) => !tried.has(record.id));
    if (!left.length) { pass = lastPass + 1; left = open; }

    let ref: FieldRef;
    try {
      ref = await resolveField(user, module, updates[0].after?.field);
    } catch (error) {
      if (error instanceof AccessDeniedError) throw new BulkFieldError(403, "This field is gone, or you can no longer change it, so the change can't be undone by you.");
      throw error;
    }

    const now = left.slice(0, size);
    const given = new Map((await tx.query<{ id: string; entityId: string; change: { before?: unknown; after?: unknown } | null }>(
      `select a.id, a."entityId", a.diff -> $4 as change from "AuditLog" a
        where a."tenantId" = $1 and a."entityType" = $2 and a.action = 'UPDATE' and a.id = any($3::text[])`,
      [tenantId, module, now.map((record) => record.audit), ref.key],
    )).rows.map((row) => [row.id, row]));

    // A run made without automations and webhooks is undone without them, whoever undoes it.
    const quiet = updates.some((line) => line.after?.quiet === true);
    const result = { restored: 0, changedSince: 0, gone: 0 };
    const refused: Array<{ reason: BulkRefusal; name: string | null; detail?: string | null }> = [];
    const again: Array<{ id: string }> = [];
    const types = new TypeCache(user, ref);
    for (const record of now) {
      const refusedBefore = refused.length;
      // Read just before it is written, so an edit made a moment ago is seen.
      const [judged] = await judge(user, ref, [record.id], null, types);
      const line = given.get(record.audit);
      const was = line && line.entityId === record.id && line.change && typeof line.change === "object" ? { before: line.change.before ?? null, after: comparable(ref, line.change.after ?? null) } : null;
      const decision = decideUndo(ref.kind, judged.facts, was);
      const name = judged.facts.visible ? judged.name ?? nameless(module) : null;
      if (decision.outcome === "changed_since") result.changedSince += 1;
      else if (decision.outcome === "gone") result.gone += 1;
      else if (decision.outcome === "refused") refused.push({ reason: decision.reason, name });
      // The normal update takes any stage id: one removed since must not come back.
      else if (ref.input === "STAGE" && !(await stageInUse(tenantId, decision.to))) refused.push({ reason: "STAGE_GONE", name });
      else {
        const failure = await writeOne(user, ref, record.id, decision.to, ref.input === "STAGE" ? "Bulk change undone" : null, quiet, true);
        if (!failure) result.restored += 1;
        else if (failure.reason === "GONE") result.gone += 1;
        else refused.push({ ...failure, name });
      }
      if (refused.length > refusedBefore) again.push({ id: record.id });
    }
    const open2 = new Set(again.map((record) => record.id));

    await writeAuditRow(user as never, {
      action: "BULK_UNDO",
      entityType,
      entityId: runId,
      after: { name: String(updates[0].after?.name ?? ref.label), ...(quiet ? { quiet: true } : {}), field: ref.key, fieldLabel: ref.label, ...result, refused: refused.length, pass, records: now.filter((record) => !open2.has(record.id)).map((record) => ({ id: record.id })), again },
    }, tx);
    const remaining = left.length - now.length;
    return { ...result, refused: groupRefusals(refused), remaining, done: remaining === 0 };
  });
}
