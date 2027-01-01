import { LEFT_OUT } from "@/lib/capture/left-out";
import { canFilterByOwnerTeam, OWNER_TEAM_FIELD, type TeamFilterViewer } from "@/lib/owner-team-filter";
import { normalizeFilterGroups, type FilterColumnEntry } from "@/lib/query-filters";
import { canUseModule } from "@/lib/module-access";
import { fieldPermissionMap, type FieldPermissionModule, type FieldPermissionUser } from "@/lib/field-permission-map";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { isFieldHidden } from "@/lib/server/record-privacy";

/**
 * A list's own columns, its custom fields and the owner's-team filter. The team filter narrows the
 * person's own record access and never widens it. For someone who may not use it, it matches
 * nothing: ignoring it would show more records than the link or saved view says.
 */
export function listFilterColumns(user: TeamFilterViewer, table: '"Lead"' | '"Opportunity"', columns: Map<string, FilterColumnEntry>, customColumns?: Map<string, FilterColumnEntry>) {
  const team: FilterColumnEntry = canFilterByOwnerTeam(user)
    ? { column: OWNER_TEAM_FIELD, kind: "select", expression: `(select owner."teamId"::text from "User" owner where owner.id = ${table}."ownerId")` }
    : { column: OWNER_TEAM_FIELD, kind: "select", subquery: { table, matchColumn: "id", recordType: "", enabled: () => false } };
  // Whether a follow-up is planned is told by the record's tasks: not to somebody whose role has no Tasks.
  const nextTask = columns.get("nextTaskState");
  if (nextTask && !canUseModule(user as Parameters<typeof canUseModule>[0], "tasks", "read")) columns = new Map([...columns, ["nextTaskState", { ...nextTask, hidden: true }]]);
  return withoutHiddenContacts(user as FieldPermissionUser, hideFilterColumns(user as FieldPermissionUser, table === '"Lead"' ? "leads" : "opportunities", new Map([...columns, [OWNER_TEAM_FIELD, team] as const, ...(customColumns ?? [])])));
}

const NAME_FIELDS = new Set(["name", "leadName", "company", "title"]);

/** Conditions on a record type's custom fields, with what is hidden from this person taken out. */
export const customFilterColumns = (user: FieldPermissionUser, module: FieldPermissionModule, columns: Map<string, FilterColumnEntry>) => withoutHiddenContacts(user, hideFilterColumns(user, module, columns));

/**
 * A phone number or email address typed into a name, a title or a custom field is shown as
 * "[number hidden]" to someone who may not see contacts. A filter on such a field is compared without it
 * too, or "name starts with 98" would give it away piece by piece (26 Dec 2026).
 */
function withoutHiddenContacts(user: FieldPermissionUser, columns: Map<string, FilterColumnEntry>): Map<string, FilterColumnEntry> {
  const phone = isFieldHidden(user, "leads", "phone");
  if (!phone && !isFieldHidden(user, "leads", "email")) return columns;
  return new Map([...columns].map(([field, entry]): [string, FilterColumnEntry] => {
    const custom = field.startsWith(CUSTOM_FIELD_PREFIX);
    if (entry.hidden || entry.subquery || !(custom || NAME_FIELDS.has(field))) return [field, entry];
    const column = entry.expression ?? `"${entry.column}"`;
    if (entry.kind === "text") return [field, { ...entry, expression: searchableName(user, column) }];
    // A number field holding a phone number: "greater than" would find it by halving.
    if (entry.kind === "number" && phone) return [field, { ...entry, expression: `(select shown.value from (select ${column} as value) shown where abs(shown.value) < 1000000000)` }];
    return [field, entry];
  }));
}

/** A name, title or similar as this person may search it: without the numbers and addresses hidden from them. */
export function searchableName(user: FieldPermissionUser, column: string) {
  return searchableText(user, column);
}

// Fields picked from a list. Views an admin shares may filter by them ("Source is Google") for people
// who don't see the field itself.
const PICK_LIST_FIELDS = new Set(["source", "outcome"]);

// Dates that tell something about another field are hidden with it.
const SAYS_ABOUT: Record<string, string> = { stageSince: "stageId", closedAt: "stageId" };

/**
 * Marks the columns whose value is hidden from this person. Text, numbers and dates only: with those, a
 * filter such as "phone contains 98" would give the value away piece by piece.
 */
export function hideFilterColumns<T extends FilterColumnEntry>(user: FieldPermissionUser, module: FieldPermissionModule, columns: Map<string, T>): Map<string, T> {
  const anyRules = (user.permissionTemplates?.length ?? 0) > 0 || Object.keys(fieldPermissionMap(user, module)).length > 0;
  if (!anyRules) return columns;
  // A custom field is filtered as "customFields.<key>"; its rule is saved under the key alone.
  const ruleKey = (field: string) => (field.startsWith(CUSTOM_FIELD_PREFIX) ? field.slice(CUSTOM_FIELD_PREFIX.length) : field);
  return new Map([...columns].map(([field, entry]) => [
    field,
    ["text", "number", "date"].includes(entry.kind) && !PICK_LIST_FIELDS.has(field) && [ruleKey(field), SAYS_ABOUT[field]].some((key) => key && isFieldHidden(user, module, key)) ? { ...entry, hidden: true } : entry,
  ]));
}

const CUSTOM_FIELD_PREFIX = "customFields.";
// Stands for a condition this person may not test; no list has a field of this name.
const BLOCKED_CONDITION = "\u0000blocked";
const VALUE_FREE_OPERATORS = ["is_empty", "is_not_empty"];

/**
 * Filters on text people and the CRM wrote (an activity's notes, a task's title), under the rules of the
 * search box: a condition with digits in it matches nothing for someone who may not see phone numbers
 * (the list's total would confirm a number piece by piece), and the text is compared without the email
 * addresses and the lead's own name that are hidden from them. `fields`: the free-text fields, each with
 * the column of its record's lead where a hidden name is taken out of it.
 */
export function freeTextFilters<T extends FilterColumnEntry>(
  user: FieldPermissionUser,
  columns: Map<string, T>,
  groups: unknown,
  fields: Record<string, { leadId?: string }>,
): { columns: Map<string, FilterColumnEntry>; groups: any[] } {
  const normalized = normalizeFilterGroups(groups) as any[];
  const anyRules = (user.permissionTemplates?.length ?? 0) > 0 || Object.keys(fieldPermissionMap(user, "leads")).length > 0;
  if (!anyRules) return { columns, groups: normalized };
  const shown = new Map<string, FilterColumnEntry>(columns);
  for (const [field, { leadId }] of Object.entries(fields)) {
    const entry = columns.get(field);
    if (!entry || entry.hidden || entry.subquery) continue;
    const column = entry.expression ?? `"${entry.column}"`;
    const text = searchableText(user, column, leadId);
    if (text !== column) shown.set(field, { ...entry, expression: text });
  }
  shown.set(BLOCKED_CONDITION, { column: "id", kind: "text", hidden: true });
  const hasNumber = (value: unknown): boolean => (Array.isArray(value) ? value.some(hasNumber) : (typeof value === "string" || typeof value === "number") && mayBeHiddenNumber(user, String(value)));
  const blocked = (condition: any) =>
    condition && typeof condition.field === "string" && Object.hasOwn(fields, condition.field) && !VALUE_FREE_OPERATORS.includes(condition.operator ?? "") && hasNumber(condition.value)
      ? { ...condition, field: BLOCKED_CONDITION }
      : condition;
  return {
    columns: shown,
    groups: normalized.map((group) => (group && Array.isArray(group.conditions) ? { ...group, conditions: group.conditions.map(blocked) } : blocked(group))),
  };
}

/** The search conditions this person may use, joined by `or`; with none left, nothing matches. */
export function searchClause(conditions: Array<string | false | null | undefined>) {
  const used = conditions.filter((condition): condition is string => !!condition);
  return used.length ? `(${used.join(" or ")})` : "false";
}

/**
 * A search for digits in free text finds a number that text hides, so such text isn't searched for them.
 * Digits of other scripts and an "@" count at once: they are only typed to find a number or an address.
 */
export function mayBeHiddenNumber(user: FieldPermissionUser, term: string) {
  if (isFieldHidden(user, "leads", "phone") && (/\d{4}/.test(term.replace(/[\s().+-]/g, "")) || /(?![0-9])\p{Nd}/u.test(term))) return true;
  return isFieldHidden(user, "leads", "email") && /[@＠]/.test(term);
}

// Ten digits or more with short gaps between them, in the scripts numbers are typed in here. Looser than
// what is shown as hidden: a number somebody wrote in an odd way can't be found by its pieces either.
const DIGIT = "0-9०-९০-৯੦-੯૦-૯୦-୯௦-௯౦-౯೦-೯൦-൯٠-٩۰-۹０-９";
const NUMBER_SQL = `[${DIGIT}]([^[:alpha:]${DIGIT}]{0,5}[${DIGIT}]){9,}`;
const EMAIL_SQL = "[[:alnum:]_.+-]+(([@＠]|[[:space:]]{0,1}[[(]at[])][[:space:]]{0,1})[[:alnum:]_-]+([.][[:alnum:]_-]+)*|[[:space:]]{0,1}[@＠][[:space:]]{0,1}[[:alnum:]_-]+([.][[:alnum:]_-]+)+)";

/**
 * A free-text column as this person may search it: without the phone numbers and email addresses in it,
 * and without its own lead's name (`leadId` is that column), where those are hidden. Otherwise a search
 * would confirm whose number, address or name it is, three digits at a time (26 Dec 2026). No question mark
 * in the patterns: the filter builder (query-filters.ts, pushClause) puts values there.
 */
export function searchableText(user: FieldPermissionUser, column: string, leadId?: string) {
  let text = column;
  // The name first: with a number in it, it wouldn't be found once that number is taken out.
  if (leadId && isFieldHidden(user, "leads", "name")) text = `replace(${text}, coalesce((select btrim(named.name) from "Lead" named where named.id = ${leadId}), ''), ' ')`;
  // What a lead was sent with and couldn't keep is on its timeline, each on a line of its own (lib/capture/left-out.ts).
  for (const [field, start] of Object.entries(LEFT_OUT)) if (isFieldHidden(user, "leads", field)) text = `regexp_replace(${text}, '${start.replaceAll("'", "''")}[^\\n]*', ' ', 'g')`;
  if (isFieldHidden(user, "leads", "email")) text = `regexp_replace(${text}, '${EMAIL_SQL}', ' ', 'gi')`;
  if (isFieldHidden(user, "leads", "phone")) text = `regexp_replace(${text}, '${NUMBER_SQL}', ' ', 'g')`;
  return text;
}

/** The workspace's time zone when a condition is about a date, so a day in a list is the same day as in its reports. */
export async function filterTimeZone(tenantId: string | null, filters: unknown, columns: Map<string, FilterColumnEntry>): Promise<string | undefined> {
  if (!tenantId) return undefined;
  const conditions = normalizeFilterGroups(filters).flatMap((group: any) => (Array.isArray(group?.conditions) ? group.conditions : [group]));
  return conditions.some((condition: any) => columns.get(condition?.field)?.kind === "date") ? getTenantTimeZone(tenantId) : undefined;
}
