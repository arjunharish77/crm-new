import { fieldPermissionMap, isFieldHidden, type FieldAccess, type FieldPermissionModule, type FieldPermissionUser } from "@/lib/field-permission-map";
import { allFields, type Answers, type FormCondition, type PortalField, type PortalForm } from "./forms";

// Staff on somebody's part of a portal: a sign-in link, looking at it as that person (VIEW), and filling in one
// submission for them (FILL). The rules, without a database. Pure, client-safe.

export const SIGN_IN_LINK_HOURS = 24;
/** From the CRM to the portal's own address: opened at once, so it doesn't have to live long. */
export const HANDOVER_SECONDS = 120;
export type StaffMode = "VIEW" | "FILL";
export const STAFF_MINUTES: Record<StaffMode, number> = { VIEW: 30, FILL: 60 };
/** Pages every portal has by itself. The token stands behind the #, which no server, log or preview ever gets. */
export const SIGN_IN_LINK_PATH = "sign-in-link", STAFF_PATH = "staff-view";
export const staffLink = (origin: string, path: typeof SIGN_IN_LINK_PATH | typeof STAFF_PATH, token: string) => `${origin}/${path}#${token}`;
export const ACCESS_TOKEN = /^[A-Za-z0-9_-]{43}$/;

const API = "/api/portal/";
/** Looking: these can be read, and nothing else. A new address is closed until it is written down here. */
const VIEW_READS = [/^assets\/[^/]+$/, /^(?:favicon|robots|sitemap|signout|me|programmes|messages|submissions)$/, /^submissions\/[^/]+(?:\/.*)?$/, /^pay\/(?:fees|charges)$/, /^pay\/receipts\/[^/]+$/];
const FILL_READS = [/^assets\/[^/]+$/, /^(?:favicon|robots|sitemap|signout|me|programmes|submissions)$/, /^pay\/(?:fees|charges)$/];
/** The staff session itself: another one instead of it, and its end. */
const OWN = /^staff\/(?:open|end)$/;
/**
 * Whether a staff session may make this request. Every route of a portal asks here before it does anything
 * (siteContext). Looking changes nothing at all; filling in reaches its own submission only, and never pays, withdraws,
 * books, writes messages or changes who somebody is.
 */
export function staffMay(session: { mode: StaffMode; submissionId: string | null }, method: string, path: string): boolean {
  // Compared as it is routed: a letter written as %xx or a doubled slash isn't one of ours.
  if (!path.startsWith(API) || /%|\/\/|\\/.test(path)) return false;
  const to = path.slice(API.length).replace(/\/$/, ""), reading = method === "GET" || method === "HEAD";
  if (OWN.test(to)) return method === "POST";
  if (session.mode === "VIEW") return reading && VIEW_READS.some((pattern) => pattern.test(to));
  const [area, id, part, one, ...rest] = to.split("/");
  if (area === "submissions" && id !== undefined) {
    if (!session.submissionId || id !== session.submissionId || rest.length) return false;
    if (reading) return part === undefined || (part === "files" && !!one);
    if (part === undefined) return method === "PATCH";
    if (part === "send") return method === "POST" && one === undefined;
    return part === "files" && (one === undefined ? method === "POST" : method === "DELETE");
  }
  return reading && FILL_READS.some((pattern) => pattern.test(to));
}

// ---- What is hidden from, or can't be changed by, one staff member --------------------------------------------------
const MODULES: Record<string, FieldPermissionModule> = { lead: "leads", application: "applications", opportunity: "opportunities" };
/** What somebody's permission template says about the CRM field a question goes to. */
export function accessOf(user: FieldPermissionUser, mapTo: string | undefined, opportunityTypeId?: string | null): FieldAccess {
  const [, record, , key] = /^(lead|application|opportunity)\.(custom\.)?(.+)$/.exec(mapTo ?? "") ?? [];
  if (!record) return "editable";
  const area = MODULES[record], field = record === "lead" && (key === "firstName" || key === "lastName") ? "name" : key;
  if (isFieldHidden(user, area, field)) return "hidden";
  return fieldPermissionMap(user, area, area === "opportunities" ? opportunityTypeId : null)[field] === "readonly" ? "readonly" : "editable";
}
const partsOf = (field: PortalField) => [field, ...(field.type === "repeat" ? field.fields : [])];
const worst = (all: FieldAccess[]): FieldAccess => (all.includes("hidden") ? "hidden" : all.includes("readonly") ? "readonly" : "editable");
export const hidesAQuestion = (user: FieldPermissionUser, forms: PortalForm[]) => forms.some((form) => allFields(form).some((field) => partsOf(field).some((part) => accessOf(user, part.mapTo) === "hidden")));

export type Locks = { /** Not shown, and not changeable. */ hidden: Set<string>; /** Shown, not changeable. */ readonly: Set<string>; /** Ticks that only the person can give. */ theirs: Set<string> };
export const NO_LOCKS: Locks = { hidden: new Set(), readonly: new Set(), theirs: new Set() };
export const lockedKeys = (locks: Locks) => new Set([...locks.hidden, ...locks.readonly, ...locks.theirs]);
/**
 * What a staff member can't fill in on a form. `masked`: answers the CRM doesn't show them for another reason (a phone
 * number in a text). A question that only shows after a hidden answer would give that answer away, so it is hidden too.
 */
export function locksFor(user: FieldPermissionUser, form: PortalForm, options: { opportunityTypeId?: string | null; masked?: Iterable<string>; ticksAreTheirs: boolean }): Locks {
  const hidden = new Set(options.masked ?? []), readonly = new Set<string>(), theirs = new Set<string>();
  for (const field of allFields(form)) {
    const access = worst(partsOf(field).map((part) => accessOf(user, part.mapTo, options.opportunityTypeId)));
    if (access === "hidden") hidden.add(field.key);
    else if (access === "readonly") readonly.add(field.key);
    else if (options.ticksAreTheirs && field.type === "consent") theirs.add(field.key);
  }
  const tells = (condition: FormCondition | undefined) => !!condition?.rules.some((rule) => hidden.has(rule.field));
  for (let before = -1; before !== hidden.size;) {
    before = hidden.size;
    for (const step of form.steps) for (const field of step.fields) if (tells(step.showIf) || tells(field.showIf)) hidden.add(field.key);
  }
  for (const key of hidden) { readonly.delete(key); theirs.delete(key); }
  return { hidden, readonly, theirs };
}
/** The form as a staff member is held to it: what they can't answer holds up no step, and nothing says that it is missing. */
export const formWithout = (form: PortalForm, keys: ReadonlySet<string>): PortalForm => (keys.size ? { ...form, steps: form.steps.map((step) => ({ ...step, fields: step.fields.filter((field) => !keys.has(field.key)) })) } : form);
export const withoutHidden = <T>(values: Record<string, T>, locks: Locks): Record<string, T> => Object.fromEntries(Object.entries(values).filter(([key]) => !locks.hidden.has(key)));

const HIDDEN_HERE = "Some questions here are hidden from you. What they hold stays as it is.";
/** The form as the staff member may see it: hidden questions gone, the ones they can't change as plain text. */
export function formForStaff(form: PortalForm, answers: Answers, locks: Locks, textOf: (field: PortalField, value: unknown) => string | null): PortalForm {
  const line = (id: string, label: string): PortalField => ({ id, key: `_${id}`, label: label.slice(0, 300), type: "paragraph", required: false, width: "full" });
  // A step that only shows after a hidden answer isn't there: that it shows would give the answer away.
  return { ...form, steps: form.steps.filter((step) => !step.showIf?.rules.some((rule) => locks.hidden.has(rule.field))).map((step) => {
    const fields = step.fields.flatMap((field): PortalField[] => {
      if (locks.hidden.has(field.key)) return [];
      const said = locks.readonly.has(field.key) ? `${field.label}: ${textOf(field, answers[field.key]) ?? "not answered"} (you can't change this)` : locks.theirs.has(field.key) ? `${field.label} (${answers[field.key] === true ? "ticked" : "the person ticks this themselves"})` : null;
      return [said ? { ...line(`${field.id}-s`.slice(-64), said), ...(field.showIf ? { showIf: field.showIf } : {}) } : field];
    });
    return { ...step, fields: step.fields.some((field) => locks.hidden.has(field.key)) ? [...fields, line(`${step.id}-s`.slice(-64), HIDDEN_HERE)] : fields };
  }) };
}

/** The mark of who filled in which answer: staff's stay until somebody else changes that answer. */
export type StaffAnswers = Record<string, { id: string; name: string; at: string }>;
export function marksAfter(marks: StaffAnswers, before: Answers, after: Answers, by: { id: string; name: string } | null, at: string): { marks: StaffAnswers; changed: string[] } {
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null));
  if (!changed.length) return { marks, changed };
  const next = { ...marks };
  for (const key of changed) if (by) next[key] = { id: by.id, name: by.name, at }; else delete next[key];
  return { marks: next, changed };
}
