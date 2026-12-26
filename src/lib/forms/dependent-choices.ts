// Dependent dropdowns on a published form (owner's answer 31, 25 Dec 2026).
//
// A custom dropdown of a lead or opportunity can depend on another dropdown of the same record
// (lib/field-rules.ts): pick a University and Course lists only that university's courses. The
// CRM's own forms filter the child's choices and clear it when the parent changes; these functions
// do the same for a form an applicant fills in, with the answers the form holds and nothing else.
//
// What the browser is given (`formDependentChoices`, worked out on the server when the form is
// loaded) never holds more than the form already shows: only questions of this form, only the
// options those questions list, and only the parent values the parent question lists (or presets).
// A tie to a parent value that is not on the form is not sent; the option then reads as belonging to
// none of the values on this form. No label of a CRM field is sent: the words shown come from the
// form's own questions.
//
// The server still judges every submission by itself (formAnswerRuleErrors), so a forged pair is
// refused whatever the browser showed, and so is a dependent choice sent without its parent's
// answer (`formChoicesMissingParent`, owner's answer of 26 Dec 2026). The form a person fills in
// inside the CRM (the Forms panel on a record) uses the same functions through the same hook
// (components/forms/use-dependent-choices.ts). No server imports: this file runs in the browser too.
import { isDropdownType, parentsOfOption, type RuleField } from "@/lib/field-rules";
import { formFieldTarget } from "@/lib/forms/form-answers";
import { formFieldKind, formFieldOptions, formVisibility, type FormFieldLike, type FormLayout } from "@/lib/forms/form-schema";

export type FormDependency = {
  /** The questions of this form that hold the parent's answer (usually one; one per opportunity type when the form asks it per type). */
  parentFieldIds: string[];
  /** The parent values this form shows: the options of those questions and their preset values. */
  parentValues: string[];
  /** Child option -> the parent values (of those above) it belongs to. An option that is missing is offered always; an empty list belongs to no value this form shows. */
  optionParents: Record<string, string[]>;
};

/** Child question id -> what its choices depend on. */
export type FormDependentChoices = Record<string, FormDependency>;

const blank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
const loose = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

// The kinds of question whose answer is one choice from a list.
const isChoiceKind = (field: FormFieldLike) => { const kind = formFieldKind(field); return kind === "select" || kind === "radio"; };
// A question the person filling in the form can't answer themselves.
const isFixedKind = (field: FormFieldLike) => { const kind = formFieldKind(field); return kind === "hidden" || kind === "readonly" || kind === "file"; };

type Target = ReturnType<typeof formFieldTarget>;

// The questions of this form that hold the answer a dependent question is judged against: saved
// to the same record, to the field it depends on. A child asked for one opportunity type goes with
// the parent asked for that type or for every type.
function parentQuestionsOf(child: FormFieldLike, fields: FormFieldLike[], targets: Map<string, Target>, parentKey: string) {
  const target = targets.get(child.id);
  if (!target) return [];
  return fields.filter((field) => {
    const other = targets.get(field.id);
    if (field.id === child.id || !other || other.module !== target.module || other.key !== parentKey) return false;
    return !field.opportunityTypeId || !child.opportunityTypeId || field.opportunityTypeId === child.opportunityTypeId;
  });
}

/**
 * What a published form's browser needs to filter its dependent dropdowns. `definitions` are the
 * custom fields (with their rules) of each record the form saves to, by record name ("lead",
 * "opportunity"). Only a child question and a parent question that are both on the form count.
 */
export function formDependentChoices(formFields: FormFieldLike[], definitions: Record<string, RuleField[]>): FormDependentChoices {
  const fields = (Array.isArray(formFields) ? formFields : []).filter((field) => field && typeof field.id === "string");
  const targets = new Map(fields.map((field) => [field.id, formFieldTarget(field as Parameters<typeof formFieldTarget>[0])]));
  const choices: FormDependentChoices = {};
  for (const child of fields) {
    const target = targets.get(child.id);
    if (!target || !isChoiceKind(child)) continue;
    const definition = (definitions[target.module] ?? []).find((field) => field.key === target.key);
    const dependency = definition && isDropdownType(definition.type) ? definition.dependsOn : null;
    if (!dependency) continue;
    const parents = parentQuestionsOf(child, fields, targets, dependency.parentKey);
    if (!parents.length) continue;
    const parentValues: string[] = [];
    const show = (value: unknown) => {
      if ((typeof value !== "string" && typeof value !== "number") || String(value).trim() === "") return;
      if (!parentValues.some((known) => loose(known) === loose(value))) parentValues.push(String(value));
    };
    for (const parent of parents) {
      for (const option of formFieldOptions(parent)) show(option.value);
      show(parent.defaultValue);
    }
    const optionParents: Record<string, string[]> = {};
    for (const option of formFieldOptions(child)) {
      const ties = parentsOfOption(dependency, option.value);
      if (!ties.length) continue;
      optionParents[option.value] = parentValues.filter((known) => ties.some((tie) => loose(tie) === loose(known)));
    }
    if (!Object.keys(optionParents).length) continue;
    choices[child.id] = { parentFieldIds: parents.map((parent) => parent.id), parentValues, optionParents };
  }
  return choices;
}

type Shown = { has(id: string): boolean };

/**
 * The answers of a submission that are a dependent choice sent without its parent's answer, as
 * question id -> message (owner's answer of 26 Dec 2026). The browser never offers such a choice
 * (formChoicesFor), so only a submission sent past it gets here. Refused when all of this holds:
 *
 *   - the answer is a choice tied to certain values of the parent (one that is always offered is fine);
 *   - the parent's question is on this form and shown for these answers (`shown`: not hidden by a
 *     condition), and is one a person answers (not a hidden or read-only question);
 *   - no question of this form gave the parent an answer.
 *
 * A form without the parent's question, or with it hidden, is judged as before: against nothing.
 * `valuesById` are the checked answers by question id (unanswered questions are absent);
 * `definitions` as for formDependentChoices.
 */
export function formChoicesMissingParent(
  formFields: FormFieldLike[],
  definitions: Record<string, RuleField[]>,
  shown: Shown,
  valuesById: Record<string, unknown>,
): Record<string, string> {
  const fields = (Array.isArray(formFields) ? formFields : []).filter((field) => field && typeof field.id === "string");
  const targets = new Map(fields.map((field) => [field.id, formFieldTarget(field as Parameters<typeof formFieldTarget>[0])]));
  const answered = (field: FormFieldLike) => Object.prototype.hasOwnProperty.call(valuesById ?? {}, field.id) && !blank(valuesById[field.id]);
  const errors: Record<string, string> = {};
  for (const child of fields) {
    const target = targets.get(child.id);
    if (!target || !answered(child)) continue;
    const answer = valuesById[child.id];
    if (typeof answer !== "string" && typeof answer !== "number") continue;
    const definition = (definitions[target.module] ?? []).find((field) => field.key === target.key);
    const dependency = definition && isDropdownType(definition.type) ? definition.dependsOn : null;
    if (!dependency || !parentsOfOption(dependency, answer).length) continue;
    const parents = parentQuestionsOf(child, fields, targets, dependency.parentKey);
    if (parents.some(answered)) continue; // a pair: judged as a pair
    const parent = parents.find((field) => shown.has(field.id));
    if (!parent || isFixedKind(parent)) continue;
    const parentName = typeof parent.label === "string" && parent.label.trim() ? parent.label.trim() : "the question it depends on";
    errors[child.id] = `Choose ${parentName} first: “${String(answer)}” is only offered for some of its choices.`;
  }
  return errors;
}

/** The parent question that counts for this child right now: the first one that is shown. */
export function formParentQuestion(dependency: FormDependency | undefined | null, fields: FormFieldLike[], shown: Shown): FormFieldLike | null {
  if (!dependency) return null;
  for (const id of dependency.parentFieldIds) {
    if (!shown.has(id)) continue;
    const field = fields.find((item) => item.id === id);
    if (field) return field;
  }
  return null;
}

/**
 * The options to offer for a question with the form's answers as they are, and a line of help when
 * the parent must be chosen first. Every option is offered when the question depends on nothing,
 * when its parent question is not shown, when the parent can't be answered by the person and is
 * empty, or when the parent holds a value this form doesn't list (the server judges that one).
 */
export function formChoicesFor(
  field: FormFieldLike,
  choices: FormDependentChoices | null | undefined,
  fields: FormFieldLike[],
  shown: Shown,
  values: Record<string, unknown>,
): { options: Array<{ value: string; label: string }>; help?: string } {
  const all = formFieldOptions(field);
  const dependency = choices?.[field.id];
  const parent = formParentQuestion(dependency, fields, shown);
  if (!dependency || !parent) return { options: all };
  const parentValue = values?.[parent.id];
  const parentName = typeof parent.label === "string" && parent.label.trim() ? parent.label.trim() : "the question above";
  if (blank(parentValue)) {
    if (isFixedKind(parent)) return { options: all };
    const options = all.filter((option) => !Object.prototype.hasOwnProperty.call(dependency.optionParents, option.value));
    return { options, help: options.length < all.length ? `Choose ${parentName} first to see its choices.` : undefined };
  }
  if (Array.isArray(parentValue) || !dependency.parentValues.some((known) => loose(known) === loose(parentValue))) return { options: all };
  const options = all.filter((option) => {
    if (!Object.prototype.hasOwnProperty.call(dependency.optionParents, option.value)) return true;
    return dependency.optionParents[option.value].some((tie) => loose(tie) === loose(parentValue));
  });
  return { options, help: options.length === 0 && all.length > 0 ? `There are no choices for this ${parentName}.` : undefined };
}

/**
 * The form's answers with every dependent choice that no longer belongs to its parent's answer
 * taken out, and which questions were emptied (`causeId` is the parent question). Run after every
 * change of an answer and when saved or pre-filled answers are loaded, so the form never holds a
 * pair the server would refuse. An answer that is not one of the question's options at all is left
 * for the form's own check ("Choose one of the options.").
 */
export function settleDependentAnswers(
  layout: FormLayout,
  choices: FormDependentChoices | null | undefined,
  values: Record<string, unknown>,
): { values: Record<string, unknown>; cleared: Array<{ fieldId: string; causeId: string }> } {
  const ids = choices ? Object.keys(choices) : [];
  const cleared: Array<{ fieldId: string; causeId: string }> = [];
  if (!ids.length) return { values, cleared };
  const fields = Array.isArray(layout.fields) ? layout.fields : [];
  let current = values;
  // Emptying one answer can change what is shown and what the next one depends on: once per
  // dependent question is always enough, as each round empties at least one of them or stops.
  for (let round = 0; round <= ids.length; round++) {
    const shown = formVisibility(layout, current).fieldIds;
    let changed = false;
    for (const id of ids) {
      const field = fields.find((item) => item.id === id);
      const value = current[id];
      if (!field || blank(value) || Array.isArray(value)) continue;
      const answer = String(value);
      if (!formFieldOptions(field).some((option) => option.value === answer)) continue;
      if (formChoicesFor(field, choices, fields, shown, current).options.some((option) => option.value === answer)) continue;
      const parent = formParentQuestion(choices![id], fields, shown);
      const next = { ...current };
      delete next[id];
      current = next;
      cleared.push({ fieldId: id, causeId: parent?.id ?? id });
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return { values: current, cleared };
}

/**
 * The dependent questions that have nothing to choose for the answers as they are, as question id ->
 * the line to show under the question (owner, 26 Dec 2026). Such a question is skipped for this
 * submission: not required, in the browser and on the server alike (both call this with the same
 * `choices`, and pass the ids to checkFormValues as `notNeeded`). An answer sent for it anyway is
 * still refused as a pair that doesn't fit.
 *
 * A question is skipped when it is shown, lists options, its parent question is answered with a
 * value this form lists, and none of its options belongs to that answer or is always offered. And
 * one step further down a chain: a question whose parent is skipped, and so can't be answered, is
 * skipped too when it has no choice that is always offered. A question with at least one choice to
 * offer is never skipped.
 */
export function formQuestionsNotNeeded(
  layout: FormLayout,
  choices: FormDependentChoices | null | undefined,
  values: Record<string, unknown>,
  shownNow?: Shown,
): Record<string, string> {
  const ids = choices ? Object.keys(choices) : [];
  const notNeeded: Record<string, string> = {};
  if (!ids.length) return notNeeded;
  const fields = Array.isArray(layout.fields) ? layout.fields : [];
  const answers = values ?? {};
  const shown = shownNow ?? formVisibility(layout, answers).fieldIds;
  // Once per dependent question is always enough: each round skips at least one more, or stops.
  for (let round = 0; round <= ids.length; round++) {
    let more = false;
    for (const id of ids) {
      if (Object.prototype.hasOwnProperty.call(notNeeded, id) || !shown.has(id)) continue;
      const field = fields.find((item) => item.id === id);
      const parent = formParentQuestion(choices![id], fields, shown);
      if (!field || !parent || !formFieldOptions(field).length) continue;
      if (formChoicesFor(field, choices, fields, shown, answers).options.length) continue;
      const parentValue = answers[parent.id];
      if (!blank(parentValue)) {
        const chosen = formFieldOptions(parent).find((option) => option.value === String(parentValue))?.label ?? String(parentValue);
        notNeeded[id] = `Not needed: there are no choices for “${chosen}”.`;
      } else if (Object.prototype.hasOwnProperty.call(notNeeded, parent.id)) {
        const parentName = typeof parent.label === "string" && parent.label.trim() ? parent.label.trim() : "The question it depends on";
        notNeeded[id] = `Not needed: “${parentName}” isn't needed either.`;
      } else continue;
      more = true;
    }
    if (!more) break;
  }
  return notNeeded;
}

/**
 * For the form builder: the parent values this form lists for which a dependent question has
 * nothing to choose. People who choose one of them are not asked the question (formQuestionsNotNeeded).
 * `dependency` is the question's entry in formDependentChoices.
 */
export function formParentValuesWithoutChoices(field: FormFieldLike, dependency: FormDependency | undefined | null): string[] {
  if (!dependency) return [];
  const options = formFieldOptions(field);
  if (!options.length || options.some((option) => !Object.prototype.hasOwnProperty.call(dependency.optionParents, option.value))) return [];
  return dependency.parentValues.filter((value) => !options.some((option) => dependency.optionParents[option.value].some((tie) => loose(tie) === loose(value))));
}

/** "Applicants who choose Amity won't be asked this question." */
export function formNoChoicesWarning(parentValues: string[]): string | null {
  const names = parentValues.map((value) => `“${value}”`);
  if (!names.length) return null;
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}` : names[0];
  return `Applicants who choose ${list} won't be asked this question: none of its choices belongs to ${names.length > 1 ? "those answers" : "that answer"}.`;
}

/** "Course was cleared because University changed." */
export function formClearedNotice(childLabel: unknown, parentLabel: unknown) {
  const child = typeof childLabel === "string" && childLabel.trim() ? childLabel.trim() : "Your answer";
  const parent = typeof parentLabel === "string" && parentLabel.trim() ? parentLabel.trim() : "an earlier answer";
  return `${child} was cleared because ${parent} changed.`;
}
