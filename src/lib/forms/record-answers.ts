// A form filled in on a record that already exists (the Forms panel on a lead's, an opportunity's or an
// activity's page, and "Create opportunity" opened from a lead; owner, 26 Dec 2026). No React and no
// requests here: this file works out
//
//   - which record and field each question belongs to, and whether this person may change it;
//   - what the form opens with: the record's own values, custom fields included, and a kept draft
//     laid over them;
//   - the choices of a dropdown that depends on another field of the record, as the record's edit
//     window offers them (stored parent value included);
//   - what to send: one edit per record (PATCH /api/leads/<id> ...) with only the answers that
//     changed, standard fields at the top level and custom ones under `customFields`, as those edits
//     expect them, and for answers of a record that doesn't exist yet the form fill (POST /api/form-fills);
//   - which answers can't be saved, and why, so that the panel never says "saved" for them.
//
// The server judges every edit again (field permissions, field rules, dependent dropdowns); the
// check here only puts the message beside the question before anything is sent.
import { formatWorkspaceDateInput, formatWorkspaceDateTimeInput, getDisplaySettings, workspaceDateInputToIso, workspaceDateTimeInputToIso } from "@/lib/date-format";
import { checkRecordValues, childrenToClear, fieldRuleKind, isDropdownType, optionFitsParent, type RuleField } from "@/lib/field-rules";
import { formFieldKind, formFieldOptions, formVisibility, OPPORTUNITY_TYPE_MAPPING, type FormFieldLike, type FormLayout } from "@/lib/forms/form-schema";
import {
  asAnswer, blank, customValuesOf, fieldFor, fieldsOf, inWords, linkedModules, loose, RECORD_MODULES, STANDARD_FIELDS, targetOf, wantsTime,
  type DateWords, type FormPlacement, type FormRecordContext, type LinkedRecord, type LinkedRecords, type NewRecordModule, type RecordFieldDefinition, type RecordModule,
} from "@/lib/forms/record-questions";

export { formLinkedModules, linkedModules, wantsTime, type FormPlacement, type FormRecordContext, type LinkedRecord, type LinkedRecords, type RecordFieldDefinition, type RecordModule } from "@/lib/forms/record-questions";

type Values = Record<string, unknown>;
type Shown = { has(id: string): boolean };

const DATES: DateWords = { day: (value) => formatWorkspaceDateInput(value as string), minute: (value) => formatWorkspaceDateTimeInput(value as string) };
const NEVER_EMPTY: Record<RecordModule, readonly string[]> = {
  lead: ["name", "status"],
  opportunity: ["title", "priority", "stageId", "opportunityTypeId"],
  activity: ["typeId"],
};
const A_NEW: Record<string, string> = { lead: "a lead", opportunity: "an opportunity", activity: "an activity", task: "a task" };

const has = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

/** Two answers to one question that mean the same (an unticked box and no answer do; the order of ticked choices doesn't matter). */
function sameAnswer(a: unknown, b: unknown): boolean {
  const empty = (value: unknown) => blank(value) || value === false;
  if (empty(a) || empty(b)) return empty(a) && empty(b);
  if (Array.isArray(a) || Array.isArray(b)) {
    const list = (value: unknown) => JSON.stringify((Array.isArray(value) ? value : [value]).map(String).sort());
    return list(a) === list(b);
  }
  return String(a) === String(b);
}

// The phone box rewrites an older number without its country code as soon as it opens: not a change.
function sameNumber(value: unknown, stored: unknown) {
  if (blank(value) || blank(stored)) return false;
  const digits = (text: unknown) => String(text).replace(/\D/g, "").replace(/^0+/, "");
  const [now, was] = [digits(value), digits(stored)];
  return now === was || (was.length >= 7 && !String(stored).trim().startsWith("+") && now.endsWith(was));
}

type Question = {
  field: FormFieldLike;
  id: string;
  label: string;
  module: RecordModule | "task";
  /** The page has a record of this kind: the answer belongs to it. */
  linked: boolean;
  record: LinkedRecord | null;
  /** The field it is saved to; null when the record has no such field. */
  key: string | null;
  definition: RecordFieldDefinition | null;
  /** The record's value as the form shows it; undefined when empty (or not this person's to see). */
  stored: unknown;
  /** The person can't change the answer here. */
  locked: boolean;
  /** Why an answer isn't saved, in words, or undefined when it is. */
  problem?: string;
};

// An answer the way the record's own edit takes it (the record window sends the same).
function asSent(field: FormFieldLike, value: unknown, cleaned: unknown): unknown {
  if (blank(value)) return formFieldKind(field) === "boolean" ? false : null;
  if (formFieldKind(field) === "date" && typeof value === "string") return (wantsTime(field) ? workspaceDateTimeInputToIso(value) : workspaceDateInputToIso(value.slice(0, 10))) ?? value;
  return cleaned ?? value;
}

export type RecordEdit = {
  module: RecordModule;
  id: string;
  /** The body of the record's own edit. */
  body: Values;
  /** Each value sent, with the question it came from (none for a dependent choice cleared along with its parent). */
  sent: Array<{ fieldId: string | null; label: string; key: string; custom: boolean; value: unknown; was: unknown }>;
};
export type NotSaved = { fieldId: string; label: string; reason: string };
export type RecordFormPlan = {
  /** Question id -> message. When there are any, nothing is to be sent. */
  errors: Record<string, string>;
  /** One per record, to be sent one after another. */
  edits: RecordEdit[];
  /** The answers that make new records (POST /api/form-fills), or null. */
  fill: Values | null;
  /** Answers given that are not in any of these. */
  notSaved: NotSaved[];
};

export type RecordForm = ReturnType<typeof formOnRecord>;

/**
 * The tick "Also create the opportunity" of a form on a lead's page (owner, 26 Dec 2026; off by default):
 * the kinds of record the form adds beside its edit of the lead. False: ticked, but this person can't add one.
 */
export type AlsoCreate = Partial<Record<NewRecordModule, boolean>>;

/**
 * A form as it is filled in on the page's records. `values` everywhere are the form's answers by question
 * id, `shown` the ids of the questions shown for them (formVisibility).
 */
export function formOnRecord(input: { layout: FormLayout; placement: FormPlacement; context: FormRecordContext; records: LinkedRecords; alsoCreate?: AlsoCreate }) {
  const { layout, placement, records } = input;
  const alsoCreate = input.alsoCreate ?? {};
  const linkedHere = new Set<string>(linkedModules(input.context));
  const making = placement === "LEAD_CREATE" || placement === "OPPORTUNITY_CREATE";
  const formFields = (Array.isArray(layout.fields) ? layout.fields : []).filter((field) => field && typeof field.id === "string");

  const questions: Question[] = formFields.map((field) => {
    const { module, key: name } = targetOf(field, placement);
    const label = typeof field.label === "string" && field.label.trim() ? field.label.trim() : "A question";
    const linked = linkedHere.has(module);
    const record = linked ? records[module as RecordModule] ?? null : null;
    const question: Question = { field, id: field.id, label, module, linked, record, key: null, definition: null, stored: undefined, locked: false };
    if (!linked) return question;
    if (!record) return { ...question, locked: true, problem: `You can't open the ${module} this is about, so it can't be filled in here.` };
    if (formFieldKind(field) === "file") return { ...question, locked: true, problem: "Files can't be added from a form here." };
    const standard = STANDARD_FIELDS[module as RecordModule];
    const definitions = fieldsOf(module, record);
    const key = fieldFor(name, module as RecordModule, record);
    if (key === null) {
      const otherType = record.fields.some((definition) => definition.key === name && definition.isActive !== false);
      const problem = !field.mapping ? `Not saved: this question isn't connected to a field of the ${module}.`
        : otherType ? `Not saved: this type of ${module} doesn't have this field.`
        : "Not saved: the field this question was connected to no longer exists.";
      return { ...question, problem };
    }
    const definition = standard.includes(key) ? null : definitions.find((item) => item.key === key) ?? null;
    const access = record.access[key];
    if (access === "hidden") return { ...question, key, definition, locked: true, problem: "You don't have access to this field, so it can't be filled in here." };
    const stored = asAnswer(field, definition ? customValuesOf(record)[key] : record.values[key], DATES);
    if (record.canEdit === false) return { ...question, key, definition, stored, locked: true, problem: `You can't change this ${module}.` };
    if (access === "readonly") return { ...question, key, definition, stored, locked: true, problem: "You can see this field but not change it." };
    // The type of an existing opportunity can't be changed from a form (the box says so).
    if (field.mapping === OPPORTUNITY_TYPE_MAPPING) return { ...question, key, definition, stored, locked: true };
    return { ...question, key, definition, stored };
  });
  const byId = new Map(questions.map((question) => [question.id, question]));

  const sameAs = (question: Question, value: unknown, other: unknown) => sameAnswer(value, other) || (formFieldKind(question.field) === "phone" && sameNumber(value, other));
  const changed = (question: Question, values: Values) => !question.locked && !sameAs(question, values[question.id], question.stored);

  // ---- what the form opens with

  // A question's preset. On a record that exists it isn't suggested for a field that is empty: saving another
  // answer would put it on the record. Only a question nobody sees fills an empty custom field with it.
  const presetOf = (question: Question) =>
    !question.linked || (!question.locked && !!question.definition && formFieldKind(question.field) === "hidden") ? question.field.defaultValue : undefined;

  /** The record's values; a preset for the answers of a record that doesn't exist yet. */
  function opening(): Values {
    const values: Values = {};
    for (const question of questions) {
      const value = question.stored !== undefined ? question.stored : presetOf(question);
      if (!blank(value)) values[question.id] = value;
    }
    return values;
  }

  // ---- dropdowns that depend on another field of the record

  // The values of one record as they will be once these answers are saved: the stored ones, and over
  // them the answers of the questions shown (an answer that isn't shown isn't sent).
  function valuesAfter(module: string, values: Values, shown: Shown): Values {
    const record = records[module as RecordModule];
    if (!record) return {};
    const after: Values = { ...customValuesOf(record) };
    for (const question of questions) {
      if (question.module !== module || !question.definition || !question.key || !shown.has(question.id) || !changed(question, values)) continue;
      after[question.key] = blank(values[question.id]) ? null : values[question.id];
    }
    return after;
  }

  // The dependency a question's choices follow; null for an ordinary question, and when the parent is
  // hidden from this person or gone: then every choice is on offer, as in the record's edit window
  // (the server doesn't check such a pair either).
  function dependencyOf(question: Question | undefined) {
    const dependency = question?.definition && isDropdownType(question.definition.type) ? question.definition.dependsOn : null;
    if (!dependency || !question?.record) return null;
    if (question.record.access[dependency.parentKey] === "hidden" || !fieldsOf(question.module, question.record).some((field) => field.key === dependency.parentKey)) return null;
    return dependency;
  }

  const questionFor = (module: string, key: string, shown: Shown) => questions.find((question) => question.module === module && question.key === key && question.definition && shown.has(question.id));
  const shownFor = (values: Values) => formVisibility(layout, values).fieldIds;
  const labelOf = (module: string, key: string, fallback: string, shown: Shown) => questionFor(module, key, shown)?.label ?? fallback;

  /** The choices to offer for a dependent question, and a line of help when its parent has no value; null for any other question. */
  function offered(id: string, values: Values, shown: Shown): { options: Array<{ value: string; label: string }>; help?: string } | null {
    const question = byId.get(id);
    const dependency = dependencyOf(question);
    if (!question || !dependency) return null;
    const all = formFieldOptions(question.field);
    const parentValue = valuesAfter(question.module, values, shown)[dependency.parentKey];
    const options = all.filter((option) => optionFitsParent(dependency, option.value, parentValue));
    if (!blank(parentValue) || options.length === all.length) return { options };
    const parent = questionFor(question.module, dependency.parentKey, shown);
    return { options, help: parent && !parent.locked ? `Choose ${parent.label} first to see its choices.` : `${dependency.parentLabel} is empty on this ${question.module}, so only the choices that don't depend on it are offered.` };
  }

  /** Dependent questions with nothing to choose for the parent's value, with the line that says so: they are not required. */
  function notNeeded(values: Values, shown: Shown): Record<string, string> {
    const lines: Record<string, string> = {};
    // A chain is skipped one step at a time: once per question is always enough.
    for (let round = 0; round <= questions.length; round++) {
      const before = Object.keys(lines).length;
      for (const question of questions) {
        const dependency = dependencyOf(question);
        if (!dependency || question.locked || has(lines, question.id) || !shown.has(question.id) || !formFieldOptions(question.field).length) continue;
        if (offered(question.id, values, shown)?.options.length) continue;
        const parentValue = valuesAfter(question.module, values, shown)[dependency.parentKey];
        const parent = questionFor(question.module, dependency.parentKey, shown);
        if (!blank(parentValue)) lines[question.id] = `Not needed: there are no choices for “${String(parentValue)}”.`;
        else if (!parent || parent.locked) lines[question.id] = `Not needed: ${dependency.parentLabel} is empty on this ${question.module}.`;
        else if (has(lines, parent.id)) lines[question.id] = `Not needed: “${parent.label}” isn't needed either.`;
      }
      if (Object.keys(lines).length === before) break;
    }
    return lines;
  }

  /**
   * The answers without the dependent choices that don't fit, and which questions were emptied (`causeId`
   * is the parent's question, empty when the form doesn't show it). Only a pair the person has touched is looked at: a pair that already doesn't
   * fit on the record stays until somebody changes it. With `reopened` (a kept draft laid over the
   * record), a drafted choice that doesn't fit the record any more goes back to the record's own.
   */
  function settle(values: Values, reopened = false): { values: Values; cleared: Array<{ fieldId: string; causeId: string }> } {
    const cleared: Array<{ fieldId: string; causeId: string }> = [];
    let current = values;
    for (let round = 0; round <= questions.length; round++) {
      const shown = shownFor(current);
      const misfit = questions.find((question) => {
        const dependency = dependencyOf(question);
        const own = current[question.id];
        if (!dependency || question.locked || blank(own) || Array.isArray(own)) return false;
        const after = valuesAfter(question.module, current, shown)[dependency.parentKey];
        const parentChanged = !sameAnswer(after, customValuesOf(question.record!)[dependency.parentKey]);
        return (parentChanged || changed(question, current)) && !optionFitsParent(dependency, own, after);
      });
      if (!misfit) break;
      const dependency = dependencyOf(misfit)!;
      const parentChanged = !sameAnswer(valuesAfter(misfit.module, current, shown)[dependency.parentKey], customValuesOf(misfit.record!)[dependency.parentKey]);
      const next = { ...current };
      if (reopened && !parentChanged && misfit.stored !== undefined) next[misfit.id] = misfit.stored;
      else delete next[misfit.id];
      current = next;
      cleared.push({ fieldId: misfit.id, causeId: questionFor(misfit.module, dependency.parentKey, shown)?.id ?? "" });
    }
    return { values: current, cleared };
  }

  // The choices stored on the record that no longer fit once these answers are saved and that this form
  // doesn't send itself: they are emptied in the same edit, as the one-field edit on the record's page does.
  function clearedAlong(module: RecordModule, values: Values, shown: Shown): Array<{ definition: RuleField; parentKey: string }> {
    const record = records[module];
    if (!record) return [];
    const definitions = fieldsOf(module, record);
    const locked = Object.keys(record.access).filter((key) => record.access[key] === "hidden" || record.access[key] === "readonly");
    const after = valuesAfter(module, values, shown);
    const stored = customValuesOf(record);
    const found = new Map<string, { definition: RuleField; parentKey: string }>();
    for (const parent of definitions) {
      if (sameAnswer(after[parent.key], stored[parent.key]) || record.access[parent.key] === "hidden") continue;
      for (const child of childrenToClear(definitions, after, parent.key, after[parent.key], locked)) {
        if (!found.has(child.key)) found.set(child.key, { definition: child, parentKey: parent.key });
      }
    }
    return [...found.values()];
  }

  // ---- what can't be saved

  const isAnswered = (question: Question, values: Values, shown: Shown) => shown.has(question.id) && !blank(values[question.id]) && values[question.id] !== false;

  // Whether the page's records are being edited (else the form only makes new ones, POST /api/form-fills).
  // On a record's page a form does one or the other: answers for a record that doesn't exist are not
  // added to an edit, unless the form's setting says so (`alsoCreate`). In a Create window it does both.
  function editsRecords(values: Values, shown: Shown) {
    return questions.some((question) => question.linked && shown.has(question.id) && ((question.key !== null && !question.definition) || !!question.field.required || changed(question, values)));
  }
  const pageRecord = placement === "OPPORTUNITY_DETAIL" ? "opportunity" : placement === "ACTIVITY_DETAIL" ? "activity" : "lead";
  const isMade = (question: Question) => making || alsoCreate[question.module as NewRecordModule] === true;
  const notMade = (question: Question) => (alsoCreate[question.module as NewRecordModule] === false
    ? `Not saved: you don't have permission to add ${A_NEW[question.module]}.`
    : `Not saved here: this form updates the ${pageRecord} and doesn't add ${A_NEW[question.module]}.`);

  /** What saving these answers adds to the lead beside its edit ("an opportunity and a task"); empty when nothing. */
  function adds(values: Values, shown: Shown): string {
    const found = new Set(questions.filter((question) => !question.linked && alsoCreate[question.module as NewRecordModule] === true && isAnswered(question, values, shown)).map((question) => question.module));
    return inWords(Object.keys(A_NEW).filter((module) => found.has(module as Question["module"])).map((module) => A_NEW[module]));
  }

  /** The questions about a record this form doesn't make here: never compulsory, and not checked. */
  function notAsked(values: Values, shown: Shown): Set<string> {
    return new Set(!making && editsRecords(values, shown) ? questions.filter((question) => !question.linked && !isMade(question)).map((question) => question.id) : []);
  }

  /** Question id -> why its answer isn't saved, for the line under the question. */
  function notes(values: Values, shown: Shown): Record<string, string> {
    const lines: Record<string, string> = {};
    const editing = !making && editsRecords(values, shown);
    for (const question of questions) {
      if (question.problem) lines[question.id] = question.problem;
      else if (!question.linked && editing && !isMade(question)) lines[question.id] = notMade(question);
    }
    // A dependent choice of the record that this form doesn't ask and that will go with the change.
    for (const name of RECORD_MODULES) {
      for (const { definition, parentKey } of clearedAlong(name, values, shown)) {
        const parent = questionFor(name, parentKey, shown);
        if (parent) lines[parent.id] = `Saving this clears ${definition.label} on the ${name}, which doesn't belong to this choice.`;
      }
    }
    return lines;
  }

  // ---- what to send

  // Ticked choices that this form doesn't list but the record already holds: kept, not refused.
  function onlyStoredExtras(question: Question, value: unknown) {
    if (formFieldKind(question.field) !== "multi" || !Array.isArray(value)) return false;
    const known = new Set([...formFieldOptions(question.field).map((option) => option.value), ...(Array.isArray(question.stored) ? question.stored.map(String) : [])]);
    return value.every((item) => known.has(String(item)));
  }

  /**
   * `check` is the form's own check of these answers (checkFormValues). An answer that
   * is still the record's own value is not held to the form's limits: nobody entered it here.
   */
  function plan(values: Values, shown: Shown, check: { values: Values; fieldErrors: Record<string, string> }, now = new Date()): RecordFormPlan {
    const errors: Record<string, string> = {};
    const skipped = notAsked(values, shown);
    for (const [id, message] of Object.entries(check.fieldErrors)) {
      if (skipped.has(id)) continue;
      const question = byId.get(id);
      if (question?.linked && !blank(question.stored) && (!changed(question, values) || onlyStoredExtras(question, values[id]))) continue;
      errors[id] = message;
    }
    const edits: RecordEdit[] = [];
    const notSaved: NotSaved[] = [];
    const tell = (question: Question, reason: string) => notSaved.push({ fieldId: question.id, label: question.label, reason });
    const answered = (question: Question) => isAnswered(question, values, shown);

    for (const name of RECORD_MODULES) {
      const record = records[name];
      if (!record) continue;
      const edit: RecordEdit = { module: name, id: record.id, body: {}, sent: [] };
      const custom: Values = {};
      const asked = new Map<string, Question>();
      for (const question of questions) {
        if (question.module !== name || question.key === null || !shown.has(question.id) || !changed(question, values)) continue;
        const value = asSent(question.field, values[question.id], check.values[question.id]);
        const emptied = value === null;
        if (emptied && (NEVER_EMPTY[name].includes(question.key) && !question.definition || question.definition?.isRequired)) {
          errors[question.id] ??= `${question.label} can't be empty.`;
        } else if (!emptied && question.definition) {
          const kind = fieldRuleKind(question.definition.type);
          if (kind === "number" && !Number.isFinite(Number(value))) errors[question.id] ??= "Enter a number.";
          if (kind === "date" && Number.isNaN(Date.parse(String(value)))) errors[question.id] ??= "Enter a date.";
        }
        // Two questions for one field: the later one counts.
        edit.sent = edit.sent.filter((item) => item.key !== question.key);
        edit.sent.push({ fieldId: question.id, label: question.label, key: question.key, custom: !!question.definition, value, was: question.definition ? customValuesOf(record)[question.key] : record.values[question.key] });
        asked.set(question.key, question);
        if (question.definition) custom[question.key] = value;
        else edit.body[question.key] = value;
      }
      for (const { definition } of clearedAlong(name, values, shown)) {
        if (has(custom, definition.key)) continue;
        custom[definition.key] = null;
        edit.sent.push({ fieldId: null, label: definition.label, key: definition.key, custom: true, value: null, was: customValuesOf(record)[definition.key] });
      }
      if (Object.keys(custom).length) {
        edit.body.customFields = custom;
        // The rules of the record's own edit, with the questions' own words in the messages.
        const inFormWords = fieldsOf(name, record).map((field) => ({
          ...field,
          label: asked.get(field.key)?.label ?? field.label,
          dependsOn: field.dependsOn ? { ...field.dependsOn, parentLabel: labelOf(name, field.dependsOn.parentKey, field.dependsOn.parentLabel, shown) } : null,
        }));
        const broken = name === "activity" ? {} : checkRecordValues({
          fields: inFormWords, next: custom, current: customValuesOf(record), now, timeZone: getDisplaySettings().timezone,
          hiddenKeys: Object.keys(record.access).filter((key) => record.access[key] === "hidden"),
        });
        for (const [key, message] of Object.entries(broken)) {
          const question = asked.get(key);
          if (question) errors[question.id] ??= message;
        }
      }
      if (edit.sent.length) edits.push(edit);
    }

    // Answers for something this page's records don't have. A read-only field's preset is one too.
    for (const question of questions) {
      if (question.linked && question.problem && (question.locked
        ? shown.has(question.id) && !!question.record && question.record.access[question.key ?? ""] === "readonly" && blank(question.stored) && formFieldKind(question.field) === "hidden" && !blank(question.field.defaultValue)
        : answered(question))) tell(question, question.problem);
    }

    // Answers of records that don't exist yet.
    const editing = !making && editsRecords(values, shown);
    const makes = (question: Question) => !question.linked && (!editing || isMade(question));
    for (const question of questions) if (!question.linked && !makes(question) && answered(question)) tell(question, notMade(question));
    const others = questions.filter((question) => makes(question) && answered(question));
    let fill: Values | null = null;
    if (others.length) {
      // The server is given only these answers. It works out which questions are shown with them and with what
      // the records hold (after the edits above); an answer to a question that depends on something no record
      // keeps would be dropped there without a word.
      const given = Object.fromEntries(questions.filter((question) => makes(question) && shown.has(question.id) && values[question.id] !== undefined).map((question) => [question.id, values[question.id]]));
      const onRecords = Object.fromEntries(questions.filter((question) => question.linked && question.key !== null && question.module !== "activity")
        .map((question) => [question.id, shown.has(question.id) && !question.locked ? check.values[question.id] ?? values[question.id] : question.stored]));
      const stillShown = formVisibility(layout, { ...onRecords, ...given }).fieldIds;
      const sent = others.filter((question) => stillShown.has(question.id));
      for (const question of others) if (!stillShown.has(question.id)) tell(question, "Not saved: this question depends on an answer that no record keeps.");
      if (sent.length) {
        fill = {};
        for (const question of questions) {
          if (!has(given, question.id) || !stillShown.has(question.id)) continue;
          fill[String(question.field.mapping || question.field.label || question.id)] = given[question.id];
          fill[question.id] = given[question.id];
        }
      }
    }
    return { errors, edits, fill, notSaved };
  }

  // ---- the draft kept on this device: only what the person changed, laid over the record as it is now

  // Beside each answer, what the record held when it was given (`was`).
  function draftOf(values: Values): string | null {
    const start = opening();
    const answers: Values = {};
    const was: Values = {};
    for (const question of questions) {
      if (question.locked || sameAs(question, values[question.id], start[question.id])) continue;
      answers[question.id] = values[question.id] ?? null;
      if (question.linked) was[question.id] = question.stored ?? null;
    }
    return Object.keys(answers).length ? JSON.stringify({ version: 2, answers, was }) : null;
  }

  /**
   * The form with a kept draft over the record's present values. A drafted answer is left out when the record's
   * own value has changed since: somebody else's newer value isn't replaced by an older answer. `note`
   * says so in words, for the person to see.
   */
  function withDraft(saved: string | null): { values: Values; note: string | null } {
    const start = opening();
    let draft: any = null;
    try { draft = saved ? JSON.parse(saved) : null; } catch { draft = null; }
    if (!draft || typeof draft !== "object") return { values: start, note: null };
    const answers = draft.version === 2 && draft.answers && typeof draft.answers === "object" ? draft.answers : null;
    const was = draft.was && typeof draft.was === "object" ? draft.was : {};
    const kept = new Map<string, unknown>();
    const leftOut = new Set<string>();
    for (const question of questions) {
      if (question.locked) continue;
      if (!answers) {
        // A draft from before 26 Dec 2026 held every answer, the record's old values included: only what the
        // record has no value for is taken from it.
        if (blank(start[question.id]) && !blank(draft[question.id])) kept.set(question.id, draft[question.id]);
        continue;
      }
      if (!has(answers, question.id)) continue;
      if (question.linked) {
        if (sameAs(question, answers[question.id], question.stored)) continue;
        if (has(was, question.id) ? !sameAs(question, was[question.id], question.stored) : !blank(question.stored)) { leftOut.add(question.id); continue; }
      }
      kept.set(question.id, answers[question.id]);
    }
    for (;;) {
      const values = { ...start };
      for (const [id, answer] of kept) {
        if (blank(answer)) delete values[id];
        else values[id] = answer;
      }
      const settled = settle(values, true);
      // A drafted University that would empty somebody's newer Course is left out with it.
      const parents = settled.cleared.filter((item) => leftOut.has(item.fieldId) && kept.has(item.causeId)).map((item) => item.causeId);
      if (parents.length) {
        for (const id of parents) { kept.delete(id); leftOut.add(id); }
        continue;
      }
      const emptied = new Set<string>();
      for (const { fieldId } of settled.cleared) (kept.has(fieldId) ? leftOut : emptied).add(fieldId);
      const names = (ids: Set<string>) => {
        const labels = questions.filter((question) => ids.has(question.id)).map((question) => `“${question.label}”`);
        return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}` : labels[0];
      };
      const lines = [
        leftOut.size ? `The record has changed since this draft was kept, so your ${leftOut.size > 1 ? "answers" : "answer"} to ${names(leftOut)} ${leftOut.size > 1 ? "were" : "was"} left out.` : null,
        emptied.size ? `${names(emptied)} ${emptied.size > 1 ? "were" : "was"} emptied: the present choice doesn't belong to your other answers.` : null,
      ].filter(Boolean);
      return { values: settled.values, note: lines.length ? lines.join(" ") : null };
    }
  }

  // ---- after an edit went through and the window stays open (something else was refused)

  /**
   * The answers with the record as the edit answered it, for the questions about that record: what was saved,
   * and for a question the person left alone the record's present value, which may be a colleague's newer
   * one. Otherwise the old value would look like this person's change and go over it with the next save.
   */
  function afterEdit(values: Values, edit: RecordEdit, answer: unknown): Values {
    const newer = formOnRecord({ ...input, records: withAnswer(records, edit, answer) }).stored;
    const missing = new Set(answersNotStored(edit, answer).map((item) => item.fieldId));
    const next = { ...values };
    for (const question of questions) {
      if (!question.linked || question.module !== edit.module) continue;
      const now = newer(question.id);
      // Not stored, or not sent because it isn't shown and the record's value is still the same: the person's answer stays.
      if (edit.sent.some((item) => item.fieldId === question.id) ? missing.has(question.id) : changed(question, values) && sameAs(question, now, question.stored)) continue;
      if (now === undefined) delete next[question.id];
      else next[question.id] = now;
    }
    return next;
  }

  return {
    /** Whether a question's answer belongs to a record that exists. */
    has: (id: string) => !!byId.get(id)?.linked,
    /** The questions this person can't change here; shown with the record's value and never sent. */
    locked: new Set(questions.filter((question) => question.locked).map((question) => question.id)) as ReadonlySet<string>,
    /** The record's own value for a question, as its box holds it. */
    stored: (id: string) => byId.get(id)?.stored,
    opening, withDraft, draftOf, afterEdit, offered, notNeeded, notAsked, settle, notes, adds, plan,
    /** The question a field of a record belongs to, for a refusal the server gave by field. */
    questionOf: (edit: RecordEdit, key: string) => edit.sent.find((item) => item.key === key)?.fieldId ?? null,
    /** The record's own choices that aren't among those offered, with the words to show after them: a saved choice is always shown. */
    unlisted(id: string, values: Values, shown: Shown): Array<{ value: string; note: string }> {
      const question = byId.get(id);
      const kind = question ? formFieldKind(question.field) : null;
      if (!question?.linked || !question.key || blank(values[id]) || (kind !== "select" && kind !== "radio" && kind !== "multi")) return [];
      const all = formFieldOptions(question.field);
      const options = offered(id, values, shown)?.options ?? all;
      const held = (Array.isArray(values[id]) ? (values[id] as unknown[]) : [values[id]]).map(String);
      return held.filter((value) => !options.some((option) => option.value === value)).map((value) => {
        const dependency = dependencyOf(question);
        return { value, note: dependency && all.some((option) => option.value === value) ? `(not offered for this ${labelOf(question.module, dependency.parentKey, dependency.parentLabel, shown)})` : "(not in the list)" };
      });
    },
  };
}

/** The records with one of them as its edit answered it. */
export function withAnswer(records: LinkedRecords, edit: RecordEdit, answer: unknown): LinkedRecords {
  const record = records[edit.module];
  return record && answer && typeof answer === "object" ? { ...records, [edit.module]: { ...record, values: { ...record.values, ...answer } } } : records;
}

// A value sent and a value stored that are the same thing written differently ("mba" and "MBA", a day and
// its full time, a phone number with and without spaces).
function sameStored(sent: unknown, stored: unknown): boolean {
  if (sameAnswer(sent, stored)) return true;
  if (blank(sent) || blank(stored) || typeof sent === "boolean" || typeof stored === "boolean") return false;
  if (Array.isArray(sent) || Array.isArray(stored)) {
    const list = (value: unknown) => JSON.stringify((Array.isArray(value) ? value : [value]).map(loose).sort());
    return list(sent) === list(stored);
  }
  if (loose(sent) === loose(stored)) return true;
  if (Number.isFinite(Number(sent)) && Number(sent) === Number(stored)) return true;
  const day = /^\d{4}-\d{2}-\d{2}/;
  if (day.test(String(sent)) && day.test(String(stored))) return Date.parse(String(sent)) === Date.parse(String(stored));
  const digits = (value: unknown) => (/^[+\d\s().-]+$/.test(String(value)) ? String(value).replace(/\D/g, "").replace(/^0+/, "") : "");
  if (typeof sent === "number" || typeof stored === "number") return false;
  const [a, b] = [digits(sent), digits(stored)];
  return a.length >= 7 && b.length >= 7 && (a.endsWith(b) || b.endsWith(a));
}

/**
 * The answers of an edit that the record doesn't hold although the edit went through, from the record as
 * the edit answered it. The server leaves out what it doesn't know or what this person may not change
 * (a field deleted, or a permission changed, since the form was opened) without refusing the rest.
 */
export function answersNotStored(edit: RecordEdit, answer: unknown): NotSaved[] {
  const record = (answer && typeof answer === "object" ? answer : {}) as Values;
  const custom = (record.customFields && typeof record.customFields === "object" ? record.customFields : {}) as Values;
  return edit.sent.flatMap((item) => {
    const stored = item.custom ? custom[item.key] : record[item.key];
    if (sameStored(item.value, stored)) return [];
    // Something else than before: the server's own spelling of what was sent.
    if (!blank(stored) && JSON.stringify(stored) !== JSON.stringify(item.was ?? null)) return [];
    return [{ fieldId: item.fieldId ?? "", label: item.label, reason: "Not saved: this field was removed or changed since the form was opened, or you can't change it." }];
  });
}

export type RecordSave = {
  /** The edits that went through, each with the record as the server answered it. */
  done: Array<{ edit: RecordEdit; record: unknown }>;
  /** The new records were made. */
  filled: boolean;
  warnings: string[];
  notSaved: NotSaved[];
  /** At least one answer is on a record now. */
  savedSomething: boolean;
  /** The request that was refused; what follows it wasn't sent. */
  failure: { error: any; edit: RecordEdit | null } | null;
};

/** Sends a plan: each record's edit, one after another, then the new records. Stops at the first refusal. */
export async function sendRecordPlan(plan: RecordFormPlan, send: { edit(edit: RecordEdit): Promise<unknown>; fill(answers: Values): Promise<{ warnings?: string[] } | null | undefined | void> }): Promise<RecordSave> {
  const save: RecordSave = { done: [], filled: false, warnings: [], notSaved: [...plan.notSaved], savedSomething: false, failure: null };
  for (const edit of plan.edits) {
    try {
      const record = await send.edit(edit);
      const missing = answersNotStored(edit, record);
      save.done.push({ edit, record });
      save.notSaved.push(...missing);
      if (missing.length < edit.sent.length) save.savedSomething = true;
    } catch (error) {
      return { ...save, failure: { error, edit } };
    }
  }
  if (plan.fill) {
    try {
      const result = await send.fill(plan.fill);
      save.filled = true;
      save.savedSomething = true;
      if (Array.isArray(result?.warnings)) save.warnings = result.warnings;
    } catch (error) {
      return { ...save, failure: { error, edit: null } };
    }
  }
  return save;
}

/** What to tell about a refused request: the message for each question, and one for the whole form. */
export function describeFailure(save: RecordSave): { fieldErrors: Record<string, string>; message: string } {
  const { error, edit } = save.failure ?? { error: null, edit: null };
  const given = error?.body?.fieldErrors && typeof error.body.fieldErrors === "object" ? (error.body.fieldErrors as Record<string, unknown>) : {};
  const fieldErrors: Record<string, string> = {};
  let loose = Object.keys(given).length === 0;
  for (const [key, message] of Object.entries(given)) {
    // An edit answers by field, a form fill by question.
    const id = edit ? edit.sent.find((item) => item.custom && item.key === key)?.fieldId : key;
    if (id) fieldErrors[id] = String(message);
    else loose = true;
  }
  const already = save.done.map(({ edit: saved }) => `The ${saved.module}'s answers were saved.`);
  const message = [...already, loose ? error?.message || "The answers couldn't be saved. Try again." : already.length ? "The rest wasn't: see the message beside each question." : "Nothing was saved: see the message beside each question."].join(" ");
  return { fieldErrors, message };
}
