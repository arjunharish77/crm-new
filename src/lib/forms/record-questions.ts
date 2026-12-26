// Which record and field a question of a form belongs to, and the value the record holds for it. Shared by
// the Forms panel in the browser (record-answers.ts) and the signed-in form fill on the server
// (lib/server/form-fills.ts), so both work out the same questions for the same record. No browser-only
// imports: "@/lib/date-format" is one, so the wording of dates is passed in.
import type { FieldAccess } from "@/lib/field-permission-map";
import type { RuleField } from "@/lib/field-rules";
import { formFieldKind, OPPORTUNITY_TYPE_MAPPING, type FormFieldLike, type FormLayout } from "@/lib/forms/form-schema";
import { matchOptionValue, matchOptionValues, type FieldOption } from "@/lib/option-match";

export type RecordModule = "lead" | "opportunity" | "activity";
export type FormPlacement = "LEAD_DETAIL" | "OPPORTUNITY_DETAIL" | "ACTIVITY_DETAIL" | "LEAD_CREATE" | "OPPORTUNITY_CREATE";
export type FormRecordContext = { leadId?: string | null; opportunityId?: string | null; activityId?: string | null };

/** A custom field of a record type, as GET /api/custom-fields lists it. */
export type RecordFieldDefinition = RuleField & { entityTypeId?: string | null; isActive?: boolean; isRequired?: boolean };

/** A record the form is filled in on, as this person sees it. */
export type LinkedRecord = {
  id: string;
  /** The record as the server gave it: standard fields at the top level, custom ones under `customFields`; hidden ones left out. */
  values: Record<string, unknown>;
  /** The custom fields of its record type. */
  fields: RecordFieldDefinition[];
  /** This person's field permissions for it (fieldPermissionMap). */
  access: Record<string, FieldAccess>;
  /** False when this person can see the record but not edit it. */
  canEdit?: boolean;
};
/** The records on the page. `null`: there is one, but this person can't open it. Absent: there is none. */
export type LinkedRecords = Partial<Record<RecordModule, LinkedRecord | null>>;

type Values = Record<string, unknown>;
/** A stored date as a date box ("2027-01-31") and a date-and-time box hold it, in the workspace's time zone. */
export type DateWords = { day(value: unknown): string; minute(value: unknown): string };

// What each record's own edit takes at the top level (updateLeadForTenant, updateOpportunityForTenant,
// updateActivityForTenant). Every other key is a custom field or isn't a field at all.
export const STANDARD_FIELDS: Record<RecordModule, readonly string[]> = {
  lead: ["name", "email", "phone", "company", "source", "status", "ownerId", "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp"],
  opportunity: ["title", "amount", "expectedCloseDate", "priority", "stageId", "opportunityTypeId"],
  activity: ["outcome", "notes", "dueAt", "completedAt", "typeId", "slaStatus", "slaTarget"],
};
export const RECORD_MODULES: RecordModule[] = ["lead", "opportunity", "activity"];

export const blank = (value: unknown) => value === undefined || value === null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);
export const loose = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

export function linkedModules(context: FormRecordContext): RecordModule[] {
  const ids: Record<RecordModule, unknown> = { lead: context.leadId, opportunity: context.opportunityId, activity: context.activityId };
  return RECORD_MODULES.filter((module) => !!ids[module]);
}

// The record and the name of the field a question is saved to: the mapping's own ("lead.course"), else
// the record the question was made for, else the page's record. A question without a mapping goes by its label.
export function targetOf(field: FormFieldLike, placement: FormPlacement): { module: RecordModule | "task"; key: string } {
  const mapping = typeof field.mapping === "string" ? field.mapping.trim() : "";
  const parts = mapping ? mapping.split(".") : [String(field.label ?? "")];
  const key = parts[parts.length - 1];
  const named = (parts.length > 1 ? parts[0] : String(field.sourceModule ?? "")).toLowerCase();
  if (named === "task" || (RECORD_MODULES as string[]).includes(named)) return { module: named as RecordModule | "task", key };
  return { module: placement === "OPPORTUNITY_DETAIL" ? "opportunity" : placement === "ACTIVITY_DETAIL" ? "activity" : "lead", key };
}

/** The records of the page that this form's questions belong to: the ones the panel has to load. */
export function formLinkedModules(fields: FormFieldLike[], placement: FormPlacement, context: FormRecordContext): RecordModule[] {
  const asked = new Set<string>(fields.map((field) => targetOf(field, placement).module));
  return linkedModules(context).filter((module) => asked.has(module));
}

export type NewRecordModule = "opportunity" | "activity" | "task";
const NEW_RECORDS: NewRecordModule[] = ["opportunity", "activity", "task"];

/** What a form on a lead's page asks about that the lead's page has no record of: an opportunity, an activity, a task. */
export function newRecordsAsked(fields: FormFieldLike[]): NewRecordModule[] {
  const asked = new Set<string>(fields.map((field) => targetOf(field, "LEAD_DETAIL").module));
  return NEW_RECORDS.filter((module) => asked.has(module));
}

/** "a", "a and b", "a, b and c". */
export const inWords = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}` : items[0] ?? "");

const typeIdOf = (module: RecordModule | "task", record: LinkedRecord) =>
  module === "opportunity" ? record.values.opportunityTypeId : module === "activity" ? record.values.typeId : null;

// The custom fields this very record has: active, and of every type or of its own.
export const fieldsOf = (module: RecordModule | "task", record: LinkedRecord) =>
  record.fields.filter((field) => field.isActive !== false && (!field.entityTypeId || field.entityTypeId === typeIdOf(module, record)));

export const customValuesOf = (record: LinkedRecord): Values => (record.values.customFields && typeof record.values.customFields === "object" ? (record.values.customFields as Values) : {});

// A stored value the way this question's box holds it.
export function asAnswer(field: FormFieldLike, value: unknown, dates: DateWords): unknown {
  if (blank(value)) return undefined;
  const kind = formFieldKind(field);
  if (kind === "boolean") return value === true || value === "true";
  if (kind === "multi") return matchOptionValues(field.options as FieldOption[] | undefined, Array.isArray(value) ? value : [value]);
  if (kind === "date") return (wantsTime(field) ? dates.minute(value) : dates.day(value)) || undefined;
  if (kind === "select" || kind === "radio") return matchOptionValue(field.options as FieldOption[] | undefined, value) ?? String(value);
  if (Array.isArray(value)) return value.map(String).join(", ");
  return typeof value === "object" ? undefined : String(value);
}

/** A date question that also asks the time (drawn as such on a record's page). */
export const wantsTime = (field: FormFieldLike) => String(field.type ?? "").toUpperCase() === "DATETIME";

/** The field of this record a question is saved to; null when the record has none by that name. */
export function fieldFor(name: string, module: RecordModule, record: LinkedRecord): string | null {
  // Exact first; a question goes by its label when it has no mapping, so capitals don't matter.
  const standard = STANDARD_FIELDS[module];
  if (standard.includes(name)) return name;
  const custom = fieldsOf(module, record).map((definition) => definition.key);
  return custom.find((key) => key === name) ?? standard.find((key) => loose(key) === loose(name)) ?? custom.find((key) => loose(key) === loose(name)) ?? null;
}

/**
 * The values the page's records hold for the questions about them, by question id, as this person may see
 * them. `unknown`: the questions whose answer no record keeps (no such field, or the record wasn't read).
 */
export function answersOnRecords(input: { fields: FormFieldLike[]; placement: FormPlacement; context: FormRecordContext; records: LinkedRecords; dates: DateWords }): { answers: Values; unknown: Set<string> } {
  const linked = new Set<string>(linkedModules(input.context));
  const answers: Values = {};
  const unknown = new Set<string>();
  for (const field of input.fields) {
    const { module, key: name } = targetOf(field, input.placement);
    if (!linked.has(module)) continue;
    const record = input.records[module as RecordModule];
    const key = record && formFieldKind(field) !== "file" ? fieldFor(name, module as RecordModule, record) : null;
    if (!record || key === null) { unknown.add(field.id); continue; }
    if (record.access[key] === "hidden") continue;
    const value = asAnswer(field, STANDARD_FIELDS[module as RecordModule].includes(key) ? record.values[key] : customValuesOf(record)[key], input.dates);
    if (value !== undefined) answers[field.id] = value;
  }
  return { answers, unknown };
}

/** The questions that decide whether a question is shown: by its own condition, its section's, its tab's, and theirs in turn. */
export function conditionSources(layout: FormLayout, id: string): Set<string> {
  const fields = layout.fields;
  const tabs = layout.tabs?.length ? layout.tabs : [{ id: "tab_1" }];
  const sections = layout.sections?.length ? layout.sections : [{ id: "section_1", tabId: tabs[0].id }];
  const found = new Set<string>();
  const waiting = [id];
  while (waiting.length) {
    const next = waiting.pop();
    const field = fields.find((item) => item.id === next);
    if (!field) continue;
    const tabId = field.tabId || tabs[0].id;
    const section = field.sectionId ? sections.find((item) => item.id === field.sectionId) : sections.find((item) => item.tabId === tabId);
    const tab = tabs.find((item) => item.id === tabId);
    const type = field.sourceModule === "opportunity" && field.opportunityTypeId ? fields.find((item) => item.mapping === OPPORTUNITY_TYPE_MAPPING)?.id : undefined;
    for (const source of [field.logic?.fieldId, section?.logic?.fieldId, tab?.logic?.fieldId, type]) {
      if (!source || found.has(source)) continue;
      found.add(source);
      waiting.push(source);
    }
  }
  return found;
}

/**
 * What a signed-in fill on an existing record knows about that record, worked out by
 * lib/server/form-fills.ts from the record as the person may see it. Never from the request, and a
 * public submission has none.
 */
export type FormAnswersOnRecord = {
  /** The questions about existing records: those records' own edits save them (owner, 26 Dec 2026). */
  questions: ReadonlySet<string>;
  /** The records' values for them, by question id. */
  answers: Record<string, unknown>;
  /** Questions that are shown or not by an answer no record keeps, so it isn't known here: never compulsory. */
  undecided: ReadonlySet<string>;
};
export const formAnswersNotAbout = <T>(onRecord: FormAnswersOnRecord, byQuestion: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(byQuestion).filter(([id]) => !onRecord.questions.has(id)));
