import { randomUUID } from "crypto";
import { checkRecordValues, describeFieldRuleErrors, fieldRuleKind, FieldRuleError, leftBehindChoices, optionFitsParent, ruleFieldsFromRows, type FieldRuleMode, type LeftBehindChoice, type NewOption, type NewOptions } from "@/lib/field-rules";
import { addsNewValues, cleanOption, isListed, matchOptionValue, matchOptionValues, type FieldOption } from "@/lib/option-match";
import { execute, query, type Queryable } from "@/lib/db/query";
import { DEFAULT_PHONE_COUNTRY, phoneForStorage, type CountryCode } from "@/lib/phone";
import { getTenantTimeZone, isWallClockText, typedDateMoment } from "@/lib/server/date-format";
import { readTypedDate, typedDateHint } from "@/lib/typed-date";
import { fieldRuleColumnsSql } from "@/lib/server/field-rule-columns";
import { getTenantPhoneCountry } from "@/lib/server/phone";

// Custom field values (voice bot plan wave A). Custom fields could be defined for a record type,
// and the forms showed them, but no value was ever stored: every save dropped them. Values live
// in "CustomFieldValue", one row per record and field, typed by the field's type. Used for
// activities now; written so leads and opportunities can use the same functions.

export type CustomFieldObject = "ACTIVITY" | "LEAD" | "OPPORTUNITY" | "APPLICATION";

const OBJECT_NAMES: Record<CustomFieldObject, string> = { ACTIVITY: "activity", LEAD: "lead", OPPORTUNITY: "opportunity", APPLICATION: "application" };

// `ruleConfig` and `dependency` are the field's validation rules and what it depends on (MH-18;
// lib/field-rules.ts reads them): null for every field of a workspace that has set none up.
type FieldDefinitionRow = { id: string; key: string; label: string; type: string; options: unknown; entityTypeId: string | null; isRequired: boolean; order: number; addNewValues?: boolean; ruleConfig?: unknown; dependency?: unknown };
export type CustomFieldDefinition = FieldDefinitionRow;

// The custom fields of a record type; with `entityTypeId` (an activity or opportunity type, or an application's programme), the
// fields for every type plus that type's own ones.
export async function listCustomFieldDefinitions(tenantId: string, object: CustomFieldObject, entityTypeId?: string | null, client?: Queryable) {
  return query<FieldDefinitionRow>(
    `select fd.id, fd.key, fd.label, fd.type, fd.options, fd."entityTypeId", fd."isRequired", fd."order", fd."addNewValues", ${fieldRuleColumnsSql("fd")}
       from "FieldDefinition" fd
       join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
      where fd."tenantId" = $1 and od.name = $2 and fd."isCustom" = true and fd."deletedAt" is null and fd."isActive" = true
        and (fd."entityTypeId" is null or fd."entityTypeId" = $3)
      order by fd."order" asc, fd."createdAt" asc`,
    [tenantId, OBJECT_NAMES[object], entityTypeId ?? null],
    client,
  );
}

type StoredValue = { valueString: string | null; valueNumber: number | null; valueBoolean: boolean | null; valueDate: string | null; valueJson: unknown };

const EMPTY: StoredValue = { valueString: null, valueNumber: null, valueBoolean: null, valueDate: null, valueJson: null };

/**
 * A Date or Date and time field was given a text the reader of typed dates refuses (lib/typed-date.ts).
 * Its message is the old code, for the callers that know that; `hint` says what to write. A save and
 * its previews refuse the write with that hint beside the field, as for a value that breaks a rule.
 */
export class DateNotReadError extends Error {
  readonly hint = typedDateHint();
  constructor() {
    super("CUSTOM_FIELD_VALUE_INVALID");
    this.name = "DateNotReadError";
  }
}

// The column a value goes in, by field type. Returns null for an empty value (the row is removed).
// A Phone field is stored as E.164 like the lead's own phone; a value that is not a phone number
// throws PhoneValidationError.
// A dropdown / multi-select value is stored as the option's own spelling when exactly one option matches
// it ignoring capitals and extra spaces ("mba" -> "MBA"); anything else is stored as given (16 Dec 2026).
function optionSpelling(definition: FieldDefinitionRow, value: unknown): unknown {
  const type = String(definition.type).toUpperCase();
  const options = Array.isArray(definition.options) ? (definition.options as FieldOption[]) : [];
  if (!options.length) return value;
  if (type === "DROPDOWN" || type === "SELECT") return typeof value === "string" ? matchOptionValue(options, value) ?? value : value;
  if (type === "MULTI_SELECT" || type === "MULTISELECT") return Array.isArray(value) ? matchOptionValues(options, value) : typeof value === "string" ? matchOptionValue(options, value) ?? value : value;
  return value;
}

// A value that is about to become an option of its own is stored as the option will be written: without the spaces around
// it, and as an earlier record of the same batch wrote it. Several choices in one text ("Goa, Pune") are several options.
function newOptionSpelling(definition: FieldDefinitionRow, value: unknown, noted: NewOptions): unknown {
  const options = Array.isArray(definition.options) ? (definition.options as FieldOption[]) : [];
  const one = (item: unknown) => (typeof item !== "string" || isListed(options, item) ? item : matchOptionValue(noted.filter((option) => option.fieldId === definition.id).map((option) => option.value), item) ?? cleanOption(item));
  const several = String(definition.type).toUpperCase().startsWith("MULTI") && typeof value === "string" && !isListed(options, value) ? value.split(/[;,]/).map(cleanOption).filter(Boolean).map((part) => matchOptionValue(options, part) ?? part) : value;
  return Array.isArray(several) ? [...new Set(several.map(one))] : one(several);
}

export function toStoredValue(type: string, value: unknown, options: { phoneCountry?: CountryCode; timeZone?: string } = {}): StoredValue | null {
  if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) return null;
  switch (String(type).toUpperCase()) {
    case "NUMBER":
    case "CURRENCY":
    case "PERCENT":
    case "DECIMAL": {
      const number = Number(value);
      if (!Number.isFinite(number)) throw new Error("CUSTOM_FIELD_VALUE_INVALID");
      return { ...EMPTY, valueNumber: number };
    }
    case "BOOLEAN":
    case "CHECKBOX":
      return { ...EMPTY, valueBoolean: value === true || value === "true" || value === 1 || value === "1" };
    case "DATE":
    case "DATETIME": {
      // Read by the one reader of typed dates: 05/01/2027 is 5 January, as the CRM shows it; `new Date(text)`
      // read it as 1 May (audit Jan 2027, INT-17). What it doesn't read is refused, never guessed.
      // A time without a zone (an import, the API, an automation's step) is the workspace's time. A
      // Date field is a day: a time sent with it is dropped, or an evening became the next day.
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) throw new DateNotReadError();
        return { ...EMPTY, valueDate: value.toISOString() };
      }
      const read = readTypedDate(value);
      if (!read) throw new DateNotReadError();
      const dayOnly = String(type).toUpperCase() === "DATE" && read.offsetMinutes === null;
      const date = typedDateMoment(dayOnly ? { ...read, hour: null } : read, options.timeZone ?? "UTC");
      return { ...EMPTY, valueDate: date.toISOString() };
    }
    case "MULTI_SELECT":
      return { ...EMPTY, valueJson: JSON.stringify(Array.isArray(value) ? value.map(String) : [String(value)]) };
    case "PHONE":
      return { ...EMPTY, valueString: phoneForStorage(value, options.phoneCountry ?? DEFAULT_PHONE_COUNTRY) };
    default:
      return { ...EMPTY, valueString: String(value).slice(0, 10000) };
  }
}

function fromStoredValue(row: StoredValue) {
  if (row.valueNumber !== null) return Number(row.valueNumber);
  if (row.valueBoolean !== null) return row.valueBoolean;
  if (row.valueDate !== null) return new Date(row.valueDate).toISOString();
  if (row.valueJson !== null) return row.valueJson;
  return row.valueString;
}

/**
 * A value as a save would store it and a read would give it back (a dropdown's own spelling, a date
 * as a full time, a phone as E.164); null for an empty one. Throws as a save does for a value of the
 * wrong kind. For telling "already has this value" without writing (the bulk field update preview).
 */
export function customValueAsStored(definition: { type: string; options: unknown }, value: unknown, options: { phoneCountry?: CountryCode; timeZone?: string } = {}): unknown {
  const stored = toStoredValue(definition.type, optionSpelling(definition as FieldDefinitionRow, value), options);
  if (!stored) return null;
  // A multi-select is written as JSON text and read back as the list.
  return typeof stored.valueJson === "string" ? JSON.parse(stored.valueJson) : fromStoredValue(stored);
}

type Pending = { definition: FieldDefinitionRow; stored: StoredValue | null };

// The values of a write that are custom fields of the record, each in the column it is stored in.
// A value of the wrong kind throws, or with `skipInvalid` is left out. A date that can't be read is
// noted in `unread` (field key -> what to write) instead: the write is then refused with that message.
function pendingWrites(definitions: FieldDefinitionRow[], values: Record<string, unknown>, options: { phoneCountry?: CountryCode; timeZone?: string; skipInvalid?: boolean; newOptions?: NewOptions }, unread: Record<string, string>): Pending[] {
  const pending: Pending[] = [];
  for (const definition of definitions) {
    if (!(definition.key in values)) continue;
    try {
      const spelled = optionSpelling(definition, values[definition.key]), value = options.newOptions && addsNewValues(definition) ? newOptionSpelling(definition, spelled, options.newOptions) : spelled;
      pending.push({ definition, stored: toStoredValue(definition.type, value, { phoneCountry: options.phoneCountry, timeZone: options.timeZone }) });
    } catch (error) {
      if (options.skipInvalid) continue;
      if (error instanceof DateNotReadError) { unread[definition.key] = error.hint; continue; }
      throw error;
    }
  }
  return pending;
}

// Whether a write has anything the rules look at: a field with a rule or a dependency, or, for a
// writer held to answer 32 (imports, the API, bulk changes), a parent dropdown of another field.
// False for every write of a workspace without rules, so nothing more is read for it.
function heldToRules(definitions: FieldDefinitionRow[], pending: Pending[], mode: FieldRuleMode | undefined): boolean {
  if (mode?.enforce === false || !pending.length) return false;
  if (pending.some(({ definition }) => definition.ruleConfig || definition.dependency)) return true;
  if (!mode?.refuseLeftBehindChoices) return false;
  const writing = new Set(pending.map(({ definition }) => definition.id));
  return definitions.some((definition) => {
    const parentId = (definition.dependency as { parentId?: unknown } | null | undefined)?.parentId;
    return typeof parentId === "string" && writing.has(parentId);
  });
}

const needsTimeZone = (pending: Pending[]) => pending.some(({ definition }) => !!definition.ruleConfig && fieldRuleKind(definition.type) === "date");

// The fields as the checks read them, worked out once for a list of definitions: a preview judges
// thousands of rows against the same list (a save reads its own list each time).
const ruleFieldsCache = new WeakMap<FieldDefinitionRow[], ReturnType<typeof ruleFieldsFromRows<FieldDefinitionRow>>>();
function ruleFieldsOf(definitions: FieldDefinitionRow[]) {
  let fields = ruleFieldsCache.get(definitions);
  if (!fields) ruleFieldsCache.set(definitions, (fields = ruleFieldsFromRows(definitions)));
  return fields;
}

/** Why a write of custom values is refused: the message per field key, and which of them are parents changed without their dependent dropdown. */
export type CustomFieldRefusal = { errors: Record<string, string>; leftBehind: LeftBehindChoice[] };

// The one judgement of a write against the workspace's rules, given the record's stored values.
// The save below and the previews (checkCustomFieldWrite) both end here, so they can't disagree.
function refusalOf(
  definitions: FieldDefinitionRow[],
  pending: Pending[],
  values: Record<string, unknown>,
  current: Record<string, unknown>,
  mode: FieldRuleMode | undefined,
  context: { now: Date; timeZone?: string },
): CustomFieldRefusal | null {
  const fields = ruleFieldsOf(definitions);
  const next = Object.fromEntries(pending.map(({ definition, stored }) => [definition.key, stored ? fromStoredValue(stored) : null]));
  // From outside, a dropdown that takes new values takes them under a new parent value too: what one lead added must not
  // refuse the next one.
  const parentValue = (key: string) => (key in next ? next[key] : current[key]);
  const checked = mode?.newOptions ? fields.map((field) => (field.dependsOn && addsNewValues(field) && cleanOption(parentValue(field.dependsOn.parentKey)) ? { ...field, dependsOn: null } : field)) : fields;
  const errors = checkRecordValues({ fields: checked, next, current, raw: values, hiddenKeys: mode?.hiddenKeys, parentsFromWriteOnly: mode?.parentsFromWriteOnly, now: context.now, timeZone: context.timeZone });
  const leftBehind: LeftBehindChoice[] = [];
  if (mode?.refuseLeftBehindChoices) {
    for (const item of leftBehindChoices({ fields, next, current, hiddenKeys: mode.hiddenKeys })) {
      if (errors[item.parentKey]) continue;
      errors[item.parentKey] = item.message;
      leftBehind.push(item);
    }
  }
  return Object.keys(errors).length ? { errors, leftBehind } : null;
}

// What this write brings that a dropdown which takes new values by itself doesn't have yet, or not under this value of
// the dropdown it depends on. `current`: the record's stored values, for a parent value that isn't part of the write.
function newOptionsIn(definitions: FieldDefinitionRow[], pending: Pending[], current: Record<string, unknown>): NewOption[] {
  const found: NewOption[] = [], fields = new Map(ruleFieldsOf(definitions).map((field) => [field.id, field]));
  for (const { definition, stored: kept } of pending) {
    if (!kept || !addsNewValues(definition)) continue;
    const options = definition.options as FieldOption[] | null, dependency = fields.get(definition.id)?.dependsOn ?? null;
    const values: unknown[] = typeof kept.valueJson === "string" ? JSON.parse(kept.valueJson) : [kept.valueString];
    for (const value of values) {
      if (typeof value !== "string" || !cleanOption(value)) continue;
      const listed = isListed(options, value);
      if (listed && !dependency) continue;
      let parentValue: string | null = null;
      if (dependency) {
        const parent = pending.find((item) => item.definition.id === dependency.parentId);
        const at = parent ? (parent.stored ? fromStoredValue(parent.stored) : null) : current[dependency.parentKey];
        parentValue = cleanOption(at) || null;
        if (listed && (!parentValue || optionFitsParent(dependency, value, parentValue))) continue;
      }
      found.push({ fieldId: definition.id, value, parentValue });
    }
  }
  return found;
}

// Saves the values given (by field key) for one record. Keys that aren't a custom field of this
// record (and type) are ignored; an empty value removes the stored one. Returns the keys saved.
//
// This is the one place the workspace's validation rules and dependent dropdowns are enforced
// (MH-18): every write of a custom value by a person or an outside system comes through here. A
// value that breaks a rule throws FieldRuleError before anything is written (with `skipInvalid`,
// that value alone is left out). Only values this write changes are checked (checkRecordValues).
// An import, an API call or a bulk change that changes a parent dropdown without its dependent
// dropdown is refused too when the stored choice wouldn't belong any more (owner's answer 32).
// The CRM's own writers pass `rules: { enforce: false }`. Nothing is read or checked for a
// workspace without rules.
export async function saveCustomFieldValues(
  tenantId: string,
  object: CustomFieldObject,
  recordId: string,
  entityTypeId: string | null | undefined,
  values: Record<string, unknown> | null | undefined,
  client?: Queryable,
  // A public form skips a value of the wrong kind instead of refusing the whole submission.
  options: { skipInvalid?: boolean; rules?: FieldRuleMode } = {},
) {
  if (!values || typeof values !== "object") return [];
  const definitions = await listCustomFieldDefinitions(tenantId, object, entityTypeId, client);
  const needsCountry = definitions.some((definition) => String(definition.type).toUpperCase() === "PHONE" && definition.key in values);
  const phoneCountry = needsCountry ? await getTenantPhoneCountry(tenantId, client) : undefined;
  const needsZone = definitions.some((definition) => String(definition.type).toUpperCase() === "DATETIME" && isWallClockText(values[definition.key]));
  const timeZone = needsZone ? await getTenantTimeZone(tenantId, client) : undefined;
  const saved: string[] = [];
  const unread: Record<string, string> = {};
  let pending = pendingWrites(definitions, values, { phoneCountry, timeZone, skipInvalid: options.skipInvalid, newOptions: options.rules?.newOptions }, unread);
  // A date nobody can read is told to the person beside its field, with what to write, before anything is written.
  if (Object.keys(unread).length) throw new FieldRuleError(unread, describeFieldRuleErrors(definitions, unread));
  const refusal = await brokenRules(tenantId, object, recordId, definitions, pending, values, options.rules, client);
  if (refusal) {
    if (!options.skipInvalid) throw new FieldRuleError(refusal.errors, describeFieldRuleErrors(definitions, refusal.errors), refusal.leftBehind.map((item) => item.parentKey));
    pending = pending.filter(({ definition }) => !(definition.key in refusal.errors));
  }
  for (const { definition, stored } of pending) {
    if (!stored) {
      await execute(`delete from "CustomFieldValue" where "tenantId" = $1 and "recordId" = $2 and "fieldDefinitionId" = $3`, [tenantId, recordId, definition.id], client);
    } else {
      await execute(
        `insert into "CustomFieldValue" as v (id, "tenantId", "objectType", "fieldDefinitionId", "recordId", "valueString", "valueNumber", "valueBoolean", "valueDate", "valueJson", "createdAt", "updatedAt")
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), now())
         on conflict ("tenantId", "recordId", "fieldDefinitionId") do update
           set "valueString" = excluded."valueString", "valueNumber" = excluded."valueNumber", "valueBoolean" = excluded."valueBoolean",
               "valueDate" = excluded."valueDate", "valueJson" = excluded."valueJson", "objectType" = excluded."objectType",
               -- Undoing a merge asks whether a value was changed; the same value saved again isn't a change.
               "updatedAt" = case when (v."valueString", v."valueNumber", v."valueBoolean", v."valueDate", v."valueJson"::text)
                 is distinct from (excluded."valueString", excluded."valueNumber", excluded."valueBoolean", excluded."valueDate", excluded."valueJson"::text) then now() else v."updatedAt" end`,
        [randomUUID(), tenantId, object, definition.id, recordId, stored.valueString, stored.valueNumber, stored.valueBoolean, stored.valueDate, stored.valueJson],
        client,
      );
    }
    saved.push(definition.key);
  }
  // Only written down here: they become options once the record is committed (lib/server/new-options.ts).
  const adding = options.rules?.newOptions ? pending.filter(({ definition }) => addsNewValues(definition)) : [];
  if (adding.length) {
    const stored = adding.some(({ definition }) => definition.dependency) ? (await loadCustomFieldValues(tenantId, object, [recordId], client)).get(recordId) ?? {} : {};
    options.rules!.newOptions!.push(...newOptionsIn(definitions, pending, stored));
  }
  return saved;
}

// Why this write is refused (see refusalOf); null when it isn't. The record's stored values and the
// workspace's time zone are read only when something being written is held to a rule.
async function brokenRules(
  tenantId: string,
  object: CustomFieldObject,
  recordId: string,
  definitions: FieldDefinitionRow[],
  pending: Pending[],
  values: Record<string, unknown>,
  mode: FieldRuleMode | undefined,
  client?: Queryable,
): Promise<CustomFieldRefusal | null> {
  if (!heldToRules(definitions, pending, mode)) return null;
  const current = (await loadCustomFieldValues(tenantId, object, [recordId], client)).get(recordId) ?? {};
  return refusalOf(definitions, pending, values, current, mode, { now: new Date(), timeZone: needsTimeZone(pending) ? await getTenantTimeZone(tenantId, client) : undefined });
}

/**
 * What saveCustomFieldValues would do with `values` on a record that holds `current`, without
 * reading or writing anything: whether it would be refused and why (the same judgement, refusalOf),
 * and the record's values afterwards. Throws as the save does for a value of the wrong kind. For
 * previews that look at many records (the import preview): they load the stored values in
 * batches and the workspace's phone country and time zone once (customFieldCheckContext).
 */
export function checkCustomFieldWrite(input: {
  definitions: CustomFieldDefinition[];
  values: Record<string, unknown> | null | undefined;
  current: Record<string, unknown>;
  mode?: FieldRuleMode;
  phoneCountry?: CountryCode;
  timeZone?: string;
  now?: Date;
}): { refusal: CustomFieldRefusal | null; after: Record<string, unknown>; newOptions?: NewOption[] } {
  const values = input.values && typeof input.values === "object" ? input.values : {};
  const unread: Record<string, string> = {};
  const pending = pendingWrites(input.definitions, values, { phoneCountry: input.phoneCountry, timeZone: input.timeZone, newOptions: input.mode?.newOptions }, unread);
  if (Object.keys(unread).length) return { refusal: { errors: unread, leftBehind: [] }, after: input.current };
  const refusal = heldToRules(input.definitions, pending, input.mode)
    ? refusalOf(input.definitions, pending, values, input.current, input.mode, { now: input.now ?? new Date(), timeZone: input.timeZone })
    : null;
  if (refusal) return { refusal, after: input.current };
  const after = { ...input.current };
  for (const { definition, stored } of pending) {
    if (!stored) delete after[definition.key];
    else after[definition.key] = typeof stored.valueJson === "string" ? JSON.parse(stored.valueJson) : fromStoredValue(stored);
  }
  return { refusal: null, after, ...(input.mode?.newOptions ? { newOptions: newOptionsIn(input.definitions, pending, input.current) } : {}) };
}

/** What checkCustomFieldWrite needs from the workspace for these fields, each read only when a field calls for it. */
export async function customFieldCheckContext(tenantId: string, definitions: CustomFieldDefinition[], client?: Queryable): Promise<{ phoneCountry?: CountryCode; timeZone?: string }> {
  const phone = definitions.some((definition) => String(definition.type).toUpperCase() === "PHONE");
  const dated = definitions.some((definition) => String(definition.type).toUpperCase() === "DATETIME" || (!!definition.ruleConfig && fieldRuleKind(definition.type) === "date"));
  return {
    phoneCountry: phone ? await getTenantPhoneCountry(tenantId, client) : undefined,
    timeZone: dated ? await getTenantTimeZone(tenantId, client) : undefined,
  };
}

// The stored values of several records, as { recordId: { fieldKey: value } }, and each field's
// label by key (for showing them).
export async function loadCustomFieldValues(tenantId: string, object: CustomFieldObject, recordIds: string[], client?: Queryable) {
  const result = new Map<string, Record<string, unknown>>();
  const labels: Record<string, string> = {};
  if (!recordIds.length) return Object.assign(result, { labels });
  const rows = await query<StoredValue & { recordId: string; key: string; label: string }>(
    `select v."recordId", fd.key, fd.label, v."valueString", v."valueNumber", v."valueBoolean", v."valueDate", v."valueJson"
       from "CustomFieldValue" v
       join "FieldDefinition" fd on fd.id = v."fieldDefinitionId" and fd."tenantId" = v."tenantId"
      where v."tenantId" = $1 and v."objectType" = $2 and v."recordId" = any($3::text[]) and fd."deletedAt" is null`,
    [tenantId, object, recordIds],
    client,
  );
  for (const row of rows) {
    const values = result.get(row.recordId) ?? {};
    values[row.key] = fromStoredValue(row);
    labels[row.key] = row.label;
    result.set(row.recordId, values);
  }
  return Object.assign(result, { labels });
}

// Custom field values sent with a record: `customFields` (API) or `data` (the record form), by key.
export function customFieldInputOf(payload: Record<string, unknown> | null | undefined) {
  const value = payload?.customFields ?? payload?.data;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

// { recordId: { customFields, customFieldLabels } } for records about to be returned. Records
// without values get empty objects, so the shape is always the same.
export async function customFieldsByRecord(tenantId: string | null | undefined, object: CustomFieldObject, recordIds: string[], client?: Queryable) {
  const result = new Map<string, { customFields: Record<string, unknown>; customFieldLabels: Record<string, string> }>();
  if (!tenantId || !recordIds.length) return result;
  const values = await loadCustomFieldValues(tenantId, object, recordIds, client);
  for (const id of recordIds) {
    const customFields = values.get(id) ?? {};
    result.set(id, { customFields, customFieldLabels: Object.fromEntries(Object.keys(customFields).map((key) => [key, values.labels[key] ?? key])) });
  }
  return result;
}

// List filters on custom fields (`customFields.<key>`): each compiles to the record's stored
// value, looked up per row, so every operator works the same as on a built-in field ("is empty"
// matches records with no value). `table` is the unaliased table the list queries ("Lead",
// "Opportunity"). Only fields named in the filters are looked up; ids are the database's own.
export async function customFieldFilterColumns(
  tenantId: string | null | undefined,
  object: CustomFieldObject,
  table: '"Lead"' | '"Opportunity"' | '"Application"' | 'a',
  filters: unknown,
): Promise<Map<string, { column: string; kind: "text" | "number" | "date" | "select" | "boolean"; expression: string }>> {
  const columns = new Map<string, { column: string; kind: "text" | "number" | "date" | "select" | "boolean"; expression: string }>();
  const wanted = new Set<string>();
  const collect = (node: unknown) => {
    if (Array.isArray(node)) { node.forEach(collect); return; }
    if (!node || typeof node !== "object") return;
    const field = (node as any).field;
    if (typeof field === "string" && field.startsWith("customFields.")) wanted.add(field.slice("customFields.".length));
    if (Array.isArray((node as any).conditions)) (node as any).conditions.forEach(collect);
  };
  collect(filters);
  if (!tenantId || !wanted.size) return columns;
  const definitions = await query<{ id: string; key: string; type: string }>(
    `select fd.id, fd.key, fd.type from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
      where fd."tenantId" = $1 and od.name = $2 and fd."isCustom" = true and fd."deletedAt" is null and fd.key = any($3::text[])`,
    [tenantId, OBJECT_NAMES[object], [...wanted]],
  );
  for (const definition of definitions) {
    if (!/^[A-Za-z0-9_-]+$/.test(definition.id)) continue;
    const type = String(definition.type).toUpperCase();
    const [valueColumn, kind]: [string, "text" | "number" | "date" | "select" | "boolean"] =
      ["NUMBER", "CURRENCY", "PERCENT", "DECIMAL"].includes(type) ? ['v."valueNumber"', "number"]
      : ["DATE", "DATETIME"].includes(type) ? ['v."valueDate"', "date"]
      : ["BOOLEAN", "CHECKBOX"].includes(type) ? ['v."valueBoolean"', "boolean"]
      : ["MULTI_SELECT", "MULTISELECT"].includes(type) ? ['v."valueJson"::text', "text"]
      : ["DROPDOWN", "SELECT"].includes(type) ? ['v."valueString"', "select"]
      : ['v."valueString"', "text"];
    columns.set(`customFields.${definition.key}`, {
      column: `customFields.${definition.key}`,
      kind,
      expression: `(select ${valueColumn} from "CustomFieldValue" v where v."tenantId" = ${table}."tenantId" and v."recordId" = ${table}.id and v."fieldDefinitionId" = '${definition.id}')`,
    });
  }
  return columns;
}
