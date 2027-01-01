import { fieldPermissionMap, isFieldHidden, type FieldPermissionModule, type FieldPermissionUser } from "@/lib/field-permission-map";
import { contactRules, HIDDEN_EMAIL, HIDDEN_NUMBER, replaceContacts } from "@/lib/server/contact-text";
import { LEFT_OUT } from "@/lib/capture/left-out";
import { maskFieldsForUser, NAMED_FIELDS } from "@/lib/server/field-permissions";

// Hidden fields wherever a record's details appear outside its own page: linked names in lists and
// files, the numbers and addresses calls, messages and cases carry, and text people or providers wrote
// (owner decision, 23 Dec 2026: a hidden phone must not come anywhere in the app or its requests).
// The record pages use field-permissions.ts; both read the same rules.

type User = FieldPermissionUser;

const SCOPE = { opportunities: "opportunity:", activities: "activity:", applications: "application" } as const;

export { isFieldHidden };

/** Columns of a flat row that show another record's field: { leadName: "name", leadPhone: "phone" }. */
type LinkedColumns = {
  lead?: Record<string, string>;
  opportunity?: Record<string, string>;
  activity?: Record<string, string>;
  /** The row's own columns holding the opportunity's and activity's type, where it has them. */
  opportunityType?: string;
  activityType?: string;
};

/** The hidden ones of these columns emptied, in rows read straight from the database. */
export function maskLinkedColumns<T extends Record<string, any>>(user: User, rows: T[], columns: LinkedColumns): T[] {
  const leadHidden = Object.entries(columns.lead ?? {}).filter(([, field]) => isFieldHidden(user, "leads", field)).map(([column]) => column);
  const typed = [
    ["opportunities", columns.opportunity, columns.opportunityType] as const,
    ["activities", columns.activity, columns.activityType] as const,
  ].flatMap(([module, map, typeColumn]) => Object.entries(map ?? {})
    .filter(([, field]) => isFieldHidden(user, module, field))
    .map(([column, field]) => ({ module, column, field, typeColumn })));
  // The names, companies and titles people write numbers into (maskFieldsForUser says why).
  const names = [
    ...Object.entries(columns.lead ?? {}).filter(([column, field]) => NAMED_FIELDS.leads.includes(field) && !leadHidden.includes(column)),
    ...Object.entries(columns.opportunity ?? {}).filter(([, field]) => NAMED_FIELDS.opportunities.includes(field)),
  ].map(([column]) => column);
  const rules = contactRules(user);
  const inNames = names.length > 0 && (rules.phone || rules.email);
  if (!leadHidden.length && !typed.length && !inNames) return rows;
  return rows.map((row) => {
    const next: Record<string, any> = { ...row };
    if (inNames) for (const column of names) if (typeof next[column] === "string") next[column] = replaceContacts(next[column], rules);
    const hide = (column: string) => {
      if (!(column in next)) return;
      next[column] = null;
      next[`${column}Hidden`] = true;
    };
    leadHidden.forEach(hide);
    for (const { module, column, field, typeColumn } of typed) {
      if (isFieldHidden(user, module, field, typeColumn ? row[typeColumn] ?? null : undefined)) hide(column);
    }
    return next as T;
  });
}

/** A linked lead / opportunity / activity as an object ({ id, name, email … }) with its hidden fields emptied. */
export function maskLinkedLead<T extends Record<string, any> | null | undefined>(user: User, lead: T): T {
  return lead ? maskFieldsForUser(user, "leads", lead) as T : lead;
}
export function maskLinkedOpportunity<T extends Record<string, any> | null | undefined>(user: User, opportunity: T): T {
  return opportunity ? maskFieldsForUser(user, "opportunities", opportunity, opportunity.opportunityTypeId ?? null) as T : opportunity;
}
export function maskLinkedActivity<T extends Record<string, any> | null | undefined>(user: User, activity: T): T {
  if (!activity) return activity;
  const masked: Record<string, any> = maskFieldsForUser(user, "activities", activity, activity.typeId ?? null);
  if (typeof masked.notes === "string") masked.notes = hideContactsInText(user, masked.notes);
  return masked as T;
}

// --- Numbers and addresses inside text ---

export { HIDDEN_EMAIL, HIDDEN_NUMBER };
/** The linked lead's name inside a task or a notification. */
export const HIDDEN_NAME = "[name hidden]";
const SENT_TEXTS = [{ field: "name", start: LEFT_OUT.name, marker: HIDDEN_NAME }, { field: "company", start: LEFT_OUT.company, marker: "[company hidden]" }, { field: "source", start: LEFT_OUT.source, marker: "[source hidden]" }];

/** Text someone or something wrote (notes, messages, call summaries, provider errors), without the numbers and addresses this person may not see. */
export function hideContactsInText<T extends string | null | undefined>(user: User, text: T): T {
  const rules = contactRules(user), shown = text && hideSentTexts(user, text);
  if (!shown || (!rules.phone && !rules.email)) return shown as T;
  return replaceContacts(shown, rules) as T;
}

/** A name, company or source that came too long is on the lead's timeline in full: not for people from whom that field is hidden. */
function hideSentTexts(user: User, text: string): string {
  if (!SENT_TEXTS.some(({ start }) => text.includes(start))) return text;
  const hidden = SENT_TEXTS.filter(({ field }) => isFieldHidden(user, "leads", field));
  return text.split("\n").map((line) => { const sent = hidden.find(({ start }) => line.startsWith(start)); return sent ? sent.start + sent.marker : line; }).join("\n");
}
/** And back again, when somebody who doesn't see it saves the text it is in. */
function restoreSentTexts(user: User, stored: string, edited: string): string {
  if (hideSentTexts(user, stored) === stored) return edited;
  const lines = stored.split("\n").filter((line) => hideSentTexts(user, line) !== line);
  return edited.split("\n").map((line) => lines.find((old) => hideSentTexts(user, old) === line) ?? line).join("\n");
}

/** The same for text about one lead (a task's title), without that lead's own name where names are hidden. */
export function hideLeadInText<T extends string | null | undefined>(user: User, text: T, leadName: string | null | undefined): T {
  const name = leadName?.trim();
  // The name first: with a number in it, it wouldn't be found once that number is taken out.
  const unnamed = text && name && isFieldHidden(user, "leads", "name") ? text.replaceAll(name, HIDDEN_NAME) as T : text;
  return hideContactsInText(user, unnamed);
}

/** The same for every piece of text inside a value (a provider's payload, a form's answers, a task's saved title). */
export function hideContactsInValue<T>(user: User, value: T, leadName?: string | null): T {
  const rules = contactRules(user);
  const named = !!leadName?.trim() && isFieldHidden(user, "leads", "name");
  if (!rules.phone && !rules.email && !named) return value;
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") return hideLeadInText(user, item, named ? leadName : null);
    if (typeof item === "number" && rules.phone && /^\d{10,15}$/.test(String(item))) return HIDDEN_NUMBER;
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === "object" && !(item instanceof Date)) return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]));
    return item;
  };
  return walk(value) as T;
}

/**
 * Text saved by someone who saw "[number hidden]" in it: the markers become the stored values again, in
 * the order they were written. A line that was removed takes its values with it when the other lines
 * are unchanged.
 *
 * A value goes back only where it stays hidden from the person saving. Something typed right against
 * a marker ("[number hidden]x") would make the stored number read as part of a word, and the reply to
 * the save would show it. Such text is saved as it was typed, marker and all.
 */
export function restoreContactsInText(user: User, stored: string | null | undefined, edited: string): string {
  const rules = contactRules(user);
  if (stored) edited = restoreSentTexts(user, stored, edited);
  if (!stored || (!rules.phone && !rules.email) || !(edited.includes(HIDDEN_NUMBER) || edited.includes(HIDDEN_EMAIL))) return edited;
  const restored = withStoredContacts(stored, edited, rules);
  // What they sent, with any number or address they typed themselves hidden as well.
  return replaceContacts(restored, rules) === replaceContacts(edited, rules) ? restored : edited;
}

function withStoredContacts(stored: string, edited: string, rules: { phone: boolean; email: boolean }): string {
  const lines = stored.split("\n").map((line) => {
    const values: Array<{ value: string; marker: string }> = [];
    return { line, shown: replaceContacts(line, rules, (value, marker) => values.push({ value, marker })), values };
  }).filter((item) => item.values.length);
  const result = edited.split("\n").map((line) => {
    const index = lines.findIndex((item) => item.shown === line);
    return index < 0 ? { line, done: false } : { line: lines.splice(index, 1)[0].line, done: true };
  });
  const of = (marker: string) => lines.flatMap((item) => item.values.filter((found) => found.marker === marker).map((found) => found.value));
  const left = { number: of(HIDDEN_NUMBER), email: of(HIDDEN_EMAIL) };
  return result.map(({ line, done }) => (done ? line : line
    .replaceAll(HIDDEN_NUMBER, () => left.number.shift() ?? HIDDEN_NUMBER)
    .replaceAll(HIDDEN_EMAIL, () => left.email.shift() ?? HIDDEN_EMAIL))).join("\n");
}

// --- Rows that carry a customer's own details ---

/** Whether this person may not see a lead's phone or email, and so any address a message was sent to. */
export function hiddenContactFields(user: User) {
  return { ...contactRules(user), name: isFieldHidden(user, "leads", "name") };
}

/** A phone number or email address on its own (a message's recipient, a blocked address), or null when it is hidden. */
export function visibleAddress(user: User, address: string | null | undefined): string | null {
  if (!address) return address ?? null;
  const rules = contactRules(user);
  return (address.includes("@") ? rules.email : rules.phone) ? null : address;
}

/**
 * Form answers without the hidden fields, whatever each form calls them. A submission also keeps its
 * answers sorted by the record they went to (`_modules`: lead, opportunity, activity, task); both copies
 * follow each record's own field rules. `fieldOf`: the lead field a question fills, by the answer's key.
 */
export function maskFormAnswers(user: User, data: Record<string, unknown>, fieldOf: (key: string) => string | null | undefined): Record<string, unknown> {
  if (!(Object.keys(FORM_MODULES) as Array<keyof typeof FORM_MODULES>).some((name) => hiddenFieldsOf(user, FORM_MODULES[name].module).length)) return data;
  const rules = fieldPermissionMap(user, "leads");
  const modules = data._modules && typeof data._modules === "object" && !Array.isArray(data._modules) ? data._modules as Record<string, unknown> : null;
  const hiddenIn = (name: keyof typeof FORM_MODULES) => new Set(hiddenFieldsOf(user, FORM_MODULES[name].module, formRecordType(name, modules?.[name])));
  const hidden = { lead: hiddenIn("lead"), opportunity: hiddenIn("opportunity"), activity: hiddenIn("activity") };
  return Object.fromEntries(Object.entries(data).map(([key, value]) => {
    if (key === "_modules" && modules) return [key, maskFormModules(user, modules, hidden)];
    // "opportunity.amount", "activity.customFields.<key>": an answer saved under the field it fills.
    const typed = /^(opportunity|activity)\.(?:customFields\.)?(.+)$/.exec(key);
    if (typed) return [key, hidden[typed[1] as "opportunity" | "activity"].has(typed[2]) ? null : hideContactsInValue(user, value)];
    const field = fieldOf(key) ?? key;
    return [key, rules[field] === "hidden" || rules[key] === "hidden" ? null : hideContactsInValue(user, value)];
  }));
}

const FORM_MODULES = {
  lead: { module: "leads", type: null },
  opportunity: { module: "opportunities", type: "opportunityTypeId" },
  activity: { module: "activities", type: "typeId" },
} as const;

// The record's type decides which opportunity and activity fields are hidden; unknown, any type's rule counts.
function formRecordType(name: keyof typeof FORM_MODULES, answers: unknown): string | null | undefined {
  const column = FORM_MODULES[name].type;
  if (!column) return null;
  const id = answers && typeof answers === "object" ? (answers as Record<string, unknown>)[column] : null;
  return typeof id === "string" && id ? id : undefined;
}

function maskFormModules(user: User, modules: Record<string, unknown>, hidden: Record<keyof typeof FORM_MODULES, Set<string>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(modules).map(([name, answers]) => {
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) return [name, answers];
    const fields = Object.hasOwn(hidden, name) ? hidden[name as keyof typeof FORM_MODULES] : new Set<string>();
    return [name, Object.fromEntries(Object.entries(answers).map(([field, value]) => {
      // Answers to custom fields are kept by key under "customFields", or as one value whose field isn't known.
      if (field === "customFields" && fields.size) {
        if (!value || typeof value !== "object" || Array.isArray(value)) return [field, null];
        return [field, Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, fields.has(key) ? null : hideContactsInValue(user, inner)]))];
      }
      return [field, fields.has(field) ? null : hideContactsInValue(user, value)];
    }))];
  }));
}

/** A case's requester and text: the requester is a lead's name, email and phone, whoever typed them. */
export function maskCaseForUser<T extends Record<string, any> | null | undefined>(user: User, row: T): T {
  if (!row) return row;
  const next: Record<string, any> = { ...maskLinkedColumns(user, [row], { lead: { requesterName: "name", requesterEmail: "email", requesterPhone: "phone" } })[0] };
  for (const key of ["subject", "description", "resolutionNotes", "body"]) if (typeof next[key] === "string") next[key] = hideContactsInText(user, next[key]);
  if (Array.isArray(next.comments)) next.comments = next.comments.map((comment: any) => ({ ...comment, body: hideContactsInText(user, comment.body) }));
  // Why the case was given to somebody is typed by a person too.
  if (Array.isArray(next.assignmentLog)) next.assignmentLog = next.assignmentLog.map((entry: any) => ({ ...entry, reason: hideContactsInText(user, entry.reason) }));
  return next as T;
}

// --- Saved changes (the audit log) ---

const MODULE_OF_ENTITY: Record<string, FieldPermissionModule> = { LEAD: "leads", OPPORTUNITY: "opportunities", ACTIVITY: "activities", APPLICATION: "applications" };
// Records about the workspace's own people and set-up: their emails and phones aren't a customer's.
const STAFF_ENTITIES = /^(USER|PARTNER|ROLE|PERMISSION_TEMPLATE|TEAM|TENANT|SECURITY|SENDER|DOMAIN|AGENT|IMPERSONATION|SALES_GROUP|PAYOUT|INVOICE|COMMISSION|INTEGRATION|BRANDING)/;
const CONTACT_COLUMNS: Record<string, string> = { leadName: "name", leadEmail: "email", leadPhone: "phone", applicantName: "name", requesterName: "name", requesterEmail: "email", requesterPhone: "phone" };
const NUMBER_COLUMNS = ["fromNumber", "toNumber", "phoneNumber", "contactPhone", "phoneDigits"];
const PEOPLE_KEYS = new Set(["user", "owner", "creator", "author", "createdByUser", "updatedByUser"]);

/** One saved change's `before`, `after`, `diff` or `metadata`, without what this person may not see. `leadName`: the lead the record is about. */
export function maskHistoryValue(user: User, entityType: string, value: any, typeId?: string | null, leadName?: string | null): any {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const entity = String(entityType ?? "").toUpperCase();
  const historyModule = MODULE_OF_ENTITY[entity];
  const copy: Record<string, any> = { ...value };
  if (historyModule) {
    for (const field of hiddenFieldsOf(user, historyModule, typeId)) {
      delete copy[field];
      delete copy[`customFields.${field}`];
      if (historyModule === "leads" && field === "phone") { delete copy.phoneCountryCode; delete copy.phoneNational; }
    }
    if (copy.customFields && typeof copy.customFields === "object" && !Array.isArray(copy.customFields)) {
      const hidden = new Set(hiddenFieldsOf(user, historyModule, typeId));
      copy.customFields = Object.fromEntries(Object.entries(copy.customFields).filter(([key]) => !hidden.has(key)));
    }
  }
  for (const [column, field] of Object.entries(CONTACT_COLUMNS)) if (column in copy && isFieldHidden(user, "leads", field)) delete copy[column];
  if (isFieldHidden(user, "leads", "phone")) for (const column of NUMBER_COLUMNS) delete copy[column];
  if (copy.lead) copy.lead = maskLinkedLead(user, copy.lead);
  if (copy.opportunity) copy.opportunity = maskLinkedOpportunity(user, copy.opportunity);
  if (STAFF_ENTITIES.test(entity)) return copy;
  return Object.fromEntries(Object.entries(copy).map(([key, inner]) => [key, PEOPLE_KEYS.has(key) ? inner : hideContactsInValue(user, inner, leadName)]));
}

/** The hidden fields of a record: for its type, or for any type when that isn't known. */
export function hiddenFieldsOf(user: User, module: FieldPermissionModule, typeId?: string | null): string[] {
  const fields = new Set(Object.keys(fieldPermissionMap(user, module, typeId)));
  if (module !== "leads" && typeId === undefined) {
    for (const template of Array.isArray(user.permissionTemplates) ? user.permissionTemplates : []) {
      for (const [scope, rules] of Object.entries(template?.permissions?.fieldPermissions ?? {})) {
        if (scope.startsWith(SCOPE[module])) Object.keys((rules ?? {}) as object).forEach((field) => fields.add(field));
      }
    }
  }
  return [...fields].filter((field) => isFieldHidden(user, module, field, typeId));
}
