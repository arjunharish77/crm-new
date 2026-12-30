import { newId } from "@/lib/portals/blocks";
import { CHOICE_TYPES, FIELD_KEY, FIELD_TYPES, type FieldType, type FormCondition, type PortalField, type PortalForm, type PortalStep, type SimpleField } from "@/lib/portals/forms";
import type { MapTarget } from "@/lib/portals/packs";

// Changes to a form as plain functions, like lib/portals/edit.ts for blocks.

export type Options = NonNullable<PortalField["options"]>;
export type FieldPlace = { field: PortalField; stepId: string; /** The repeating group it is in. */ groupId: string | null; index: number };

export function findField(form: PortalForm, id: string): FieldPlace | null {
    for (const step of form.steps) for (const [index, field] of step.fields.entries()) {
        if (field.id === id) return { field, stepId: step.id, groupId: null, index };
        if (field.type === "repeat") { const inner = field.fields.findIndex((part) => part.id === id); if (inner >= 0) return { field: field.fields[inner], stepId: step.id, groupId: field.id, index: inner }; }
    }
    return null;
}
const mapFields = (form: PortalForm, change: (fields: PortalField[], step: PortalStep) => PortalField[]): PortalForm => ({ ...form, steps: form.steps.map((step) => { const fields = change(step.fields, step); return fields === step.fields ? step : { ...step, fields }; }) });
const bare = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, part]) => part !== undefined)) as T;

export function changeField(form: PortalForm, id: string, change: Partial<PortalField>): PortalForm {
    const before = findField(form, id)?.field;
    if (!before) return form;
    const made = mapFields(form, (fields) => fields.map((field) => field.id === id ? bare({ ...field, ...change }) as PortalField
        : field.type === "repeat" && field.fields.some((part) => part.id === id) ? { ...field, fields: field.fields.map((part) => part.id === id ? bare({ ...part, ...change }) as SimpleField : part) } : field));
    return change.key && change.key !== before.key ? renameInRules(made, before.key, change.key) : made;
}
/** Conditions go on pointing at the same question when its short name changes. */
function renameInRules(form: PortalForm, from: string, to: string): PortalForm {
    const fix = (condition: FormCondition | undefined) => condition && condition.rules.some((rule) => rule.field === from) ? { ...condition, rules: condition.rules.map((rule) => rule.field === from ? { ...rule, field: to } : rule) } : condition;
    const one = <T extends { showIf?: FormCondition }>(entry: T): T => { const showIf = fix(entry.showIf); return showIf === entry.showIf ? entry : { ...entry, showIf }; };
    return { ...form, steps: form.steps.map((step) => ({ ...one(step), fields: step.fields.map((field) => { const next = one(field); return next.type === "repeat" ? { ...next, fields: next.fields.map(one) } : next; }) })) };
}
export const removeField = (form: PortalForm, id: string): PortalForm => mapFields(form, (fields) => fields.filter((field) => field.id !== id).map((field) => field.type === "repeat" && field.fields.length > 1 && field.fields.some((part) => part.id === id) ? { ...field, fields: field.fields.filter((part) => part.id !== id) } : field));

/** Puts a question at a place of a step, or of a repeating group. */
export function insertField(form: PortalForm, field: PortalField, to: { stepId: string; groupId?: string | null; index: number }): PortalForm {
    const put = <T,>(list: T[], entry: T) => [...list.slice(0, to.index), entry, ...list.slice(to.index)];
    return mapFields(form, (fields, step) => step.id !== to.stepId ? fields : to.groupId ? fields.map((entry) => entry.id === to.groupId && entry.type === "repeat" && field.type !== "repeat" ? { ...entry, fields: put(entry.fields, field) } : entry) : put(fields, field));
}
export function moveField(form: PortalForm, id: string, to: { stepId: string; index: number }): PortalForm {
    const from = findField(form, id);
    if (!from || from.groupId) return form;
    return insertField(removeField(form, id), from.field, to);
}
/** One place up or down, into the next step at the end of one. */
export function stepField(form: PortalForm, id: string, step: -1 | 1): PortalForm {
    const from = findField(form, id);
    if (!from) return form;
    if (from.groupId) return mapFields(form, (fields) => fields.map((field) => { if (field.id !== from.groupId || field.type !== "repeat") return field; const to = from.index + step; if (to < 0 || to >= field.fields.length) return field; const list = [...field.fields], [entry] = list.splice(from.index, 1); list.splice(to, 0, entry); return { ...field, fields: list }; }));
    const at = form.steps.findIndex((entry) => entry.id === from.stepId), to = from.index + step;
    if (to >= 0 && to < form.steps[at].fields.length) return moveField(form, id, { stepId: from.stepId, index: to });
    const next = form.steps[at + step];
    return next ? moveField(form, id, { stepId: next.id, index: step > 0 ? 0 : next.fields.length }) : form;
}

/** A free short name made from the words of a question. */
export function keyFor(words: string, taken: Iterable<string>): string {
    const parts = words.normalize("NFKD").replace(/[^A-Za-z0-9 ]+/g, " ").trim().split(/\s+/).filter(Boolean).slice(0, 5);
    const made = parts.map((part, at) => at ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase() : part.toLowerCase()).join("").replace(/^[^a-z]+/, "").slice(0, 50), base = FIELD_KEY.test(made) ? made : "question", used = new Set(taken);
    if (!used.has(base)) return base;
    for (let at = 2; ; at += 1) if (!used.has(`${base}${at}`)) return `${base}${at}`;
}
export const keysOf = (form: PortalForm) => form.steps.flatMap((step) => step.fields.map((field) => field.key));

/** What a new question with choices starts with. */
export const FIRST_OPTIONS: Options = [{ value: "first", label: "First choice" }, { value: "second", label: "Second choice" }];
/** The choices to add pasted ones to: none, while the list still is the one a new question starts with. */
export const keptOptions = (options: Options): Options => JSON.stringify(options) === JSON.stringify(FIRST_OPTIONS) ? [] : options;
export function newField(type: FieldType, taken: Iterable<string>): PortalField {
    const label = type === "heading" || type === "paragraph" ? FIELD_TYPES[type] : type === "consent" ? "I agree" : `New question: ${FIELD_TYPES[type].toLowerCase()}`, simple = { id: newId(), key: keyFor(FIELD_TYPES[type], taken), label, required: type === "consent", width: "full" as const };
    if (type === "repeat") return { ...simple, type, minItems: 0, maxItems: 5, fields: [{ ...simple, id: newId(), key: "name", label: "Name", type: "text", required: true }] };
    return { ...simple, type, ...(CHOICE_TYPES.has(type) ? { options: FIRST_OPTIONS } : {}), ...(type === "file" ? { accept: ["pdf", "jpg", "png"], maxFiles: 1 } : {}) };
}
export const newStep = (title: string): PortalStep => ({ id: newId(), title, fields: [] });
export function newForm(purpose: PortalForm["purpose"], name: string): PortalForm {
    const field = (key: string, type: SimpleField["type"], label: string, mapTo: string, required = false): SimpleField => ({ id: newId(), key, type, label, mapTo, required, width: "half" });
    return {
        id: newId(), name, purpose, submitLabel: purpose === "ENQUIRY" ? "Send" : "Submit", successTitle: "Thank you", successText: "We have received it and will be in touch.",
        steps: [{ id: newId(), title: purpose === "ENQUIRY" ? "Your question" : "About you", fields: [field("firstName", "text", "First name", "lead.firstName", true), field("lastName", "text", "Last name", "lead.lastName"), field("email", "email", "Email", "lead.email", true), field("phone", "phone", "Phone number", "lead.phone")] }],
    };
}
/** Another copy of a form, its questions with ids of their own. */
export function copyForm(form: PortalForm): PortalForm {
    const ids = new Map(form.steps.map((step) => [step.id, newId()]));
    return {
        ...form, id: newId(), name: `${form.name} (copy)`.slice(0, 120),
        steps: form.steps.map((step) => ({ ...step, id: ids.get(step.id)!, ...(step.opens?.steps ? { opens: { ...step.opens, steps: step.opens.steps.map((id) => ids.get(id) ?? id) } } : {}), fields: step.fields.map((field) => field.type === "repeat" ? { ...field, id: newId(), fields: field.fields.map((part) => ({ ...part, id: newId() })) } : { ...field, id: newId() }) })),
    };
}

const valueFor = (label: string) => label.normalize("NFKC").trim().slice(0, 120);
/** Choices pasted as lines, or copied from a column of a sheet: "Label", or "stored value | Label". */
export function readChoices(text: string, before: Options = []): Options {
    const out = [...before], used = new Set(out.map((option) => option.value.toLowerCase()));
    for (const line of text.split(/\r?\n/)) {
        const [first, ...rest] = line.split(/\t|\|/).map((part) => part.trim()), label = (rest.join(" ").trim() || first || "").slice(0, 200), value = valueFor(first || label);
        if (!label || !value || used.has(value.toLowerCase()) || out.length >= 300) continue;
        used.add(value.toLowerCase()); out.push({ value, label });
    }
    return out;
}

/** The places in the CRM an answer of this question can go to. */
export function targetsFor(targets: MapTarget[], type: FieldType, purpose: PortalForm["purpose"]): MapTarget[] {
    if (["file", "repeat", "heading", "paragraph", "consent"].includes(type)) return [];
    return targets.filter((target) => (purpose === "SUBMISSION" || target.key.startsWith("lead.")) && (target.types ? target.types.includes(type) : !["programme", "intake"].includes(type)));
}
