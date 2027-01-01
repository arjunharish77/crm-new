import type { CountryCode } from "@/lib/phone";
import { executeAsSystem, jsonbParam, query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { appBaseUrlString } from "@/lib/app-url";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { duplicateFieldSql, duplicateRuleKey } from "@/lib/lead-identity";
import { canUseModule } from "@/lib/module-access";
import { phoneForImport, PhoneValidationError } from "@/lib/phone";
import { checkCustomFieldWrite, customFieldCheckContext, listCustomFieldDefinitions, type CustomFieldDefinition } from "@/lib/repositories/custom-field-values-postgres";
import { resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";
import { getActingUserById } from "@/lib/server/acting-user";
import { previewImportForTenant, queueImportForTenant } from "@/lib/server/crm";
import { fieldRuleModeFor } from "@/lib/server/field-rules";
import { findDuplicatesForImport } from "@/lib/server/import-duplicates";
import type { McpCaller } from "@/lib/server/mcp/access";
import { isAdmin } from "@/lib/server/mcp/drafts";
import { isSecretKey } from "@/lib/server/mcp/hide";
import { hideContactsStrictly } from "@/lib/server/mcp/hide-text";
import { readLeadStatuses } from "@/lib/server/mcp/reference";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { emailAddress } from "@/lib/email-address";
import { hideContactsInText, isFieldHidden } from "@/lib/server/record-privacy";
import { templateAllows } from "@/lib/template-actions";
import { ToolError } from "@/mcp/types";

// Import help for AI apps: the AI cleans a list of leads, the CRM checks it, and a person starts it. What an
// app prepares is an import that waits (PENDING_APPROVAL): nothing that works through imports ever picks
// one up in that state, and only the button in the CRM takes it out of it (approveImportJob).
//
// The rows are contact details. They go into "ImportJob"."rows", as for every import, and nowhere else:
// problems are told by row number and field, never with the value, and no error here carries one.

type User = McpCaller["user"];
export type Cell = string | number | boolean | null | string[];
export type LeadRows = { columns: string[]; rows: Array<{ values: Cell[] }> };

export const MAX_ROWS = 200;
/** Prepared imports of one person that may wait at the same time. */
export const MAX_WAITING = 5;
/** After this many days nobody is going to start it, and the people in it shouldn't be kept for nothing. */
export const WAITING_DAYS = 14;
const MAX_PROBLEMS = 100;

const LONGEST = 2_000;
const CUSTOM = "customFields.";

/** Who may prepare one: a workspace admin who may add and import leads, as on the import screen. */
export const mayImportLeads = (user: User) => isAdmin(user) && canUseModule(user as never, "leads", "write") && templateAllows(user as never, "leads", "import");

// --- The fields a list can fill ---

export type ImportField = { field: string; label: string; type: string; required?: true; help?: string; choices?: string[]; definition?: CustomFieldDefinition };

const STANDARD: ImportField[] = [
  { field: "name", label: "Name", type: "TEXT", required: true, help: "The person's full name" },
  { field: "phone", label: "Phone", type: "PHONE" },
  { field: "email", label: "Email", type: "EMAIL", help: "A lead whose email is in the CRM already is skipped" },
  { field: "company", label: "Company", type: "TEXT" },
  { field: "source", label: "Source", type: "TEXT", help: "Where the lead came from" },
  { field: "status", label: "Status", type: "LEAD_STATUS", help: "Left out: the workspace's first status" },
];
const NUMBERS = new Set(["NUMBER", "CURRENCY", "PERCENT", "DECIMAL"]);
const YES_NO = new Set(["BOOLEAN", "CHECKBOX"]);
const CHOICES = new Set(["DROPDOWN", "SELECT", "PICKLIST", "MULTI_SELECT"]);
const TEXTS = new Set(["TEXT", "TEXTAREA", "LONG_TEXT", "URL", "EMAIL", "PHONE", "DATE", "DATETIME"]);
const isImportable = (type: string) => NUMBERS.has(type) || YES_NO.has(type) || CHOICES.has(type) || TEXTS.has(type);

// What a person agreed to, or asked not to get. The import screen accepts these columns (doNotEmail and the
// like); an app may not set them, because a wrong one means messages to somebody who said no. The names are
// matched widely on purpose: a field left out for nothing ("Allowed documents") is filled in by hand later.
const REACH = "(?:call|contact|messag|e ?mail|mail|text|sms|whats ?app|phone|ring|reach|disturb|send|market|promot|spam)";
const CONSENT = new RegExp([
  "consent", "opt(?:ed|ing)? ?(?:in|out)\\b", "\\ballow(?:s|ed)?\\b", "permission", "\\bpermitted\\b", "\\b(?:agree[ds]?|authori[sz]ed) to\\b",
  "\\bdo ?not", "\\bdon ?t\\b", `\\bdon ?t ?${REACH}`, `\\b(?:no|not|never|stop|block) (?:more )?${REACH}`, "\\b(?:n ?)?d ?n ?[cd]\\b",
  "subscrib", "(?:news ?letter|e ?mail|sms|whats ?app|marketing) subscription", "gdpr", "dpdp", "\\btcpa\\b",
  `\\b(?:can|may|could|ok|okay|okey|happy|fine|willing|agree[ds]?|wants?|wish(?:es)?) ?(?:(?:to|for|if|with|that) ?)?(?:(?:we|i|you|us|be|get|receive) ?){0,2}${REACH}`,
  `\\bto be ${REACH}`, `\\breceiv(?:e|es|ing) (?:our |any |marketing )?(?:updates|news|offers|${REACH})`, "contactable", `${REACH}(?:ing|s|es|e)? (?:is |are )?(?:ok|okay|preference)`, "communication preference",
].join("|"));
/** Capitals, spaces and signs don't matter: "doNotCall", "DO-NOT-CALL" and "donotcall" read the same. */
export const isConsentName = (name: string) => {
  const text = name.normalize("NFKC");
  return [text.replace(/([a-z0-9])([A-Z])/g, "$1 $2"), text].some((form) => CONSENT.test(form.replace(/[^A-Za-z0-9]+/g, " ").toLowerCase()));
};

const choiceNames = (options: unknown) => (Array.isArray(options) ? options : [])
  .map((option) => (option && typeof option === "object" ? (option as { value?: unknown; label?: unknown }).value ?? (option as { label?: unknown }).label : option))
  .filter((option): option is string | number => typeof option === "string" || typeof option === "number").map(String);

/** The fields this person may see and fill. `leftOut`: ones they may, and an app may not. */
export async function leadImportFields(user: User) {
  const access = fieldPermissionMap(user as never, "leads", null);
  const isOpen = (key: string) => access[key] !== "hidden" && access[key] !== "readonly";
  const custom = (await listCustomFieldDefinitions(user.tenantId!, "LEAD", null)).filter((field) => isOpen(field.key) && isImportable(String(field.type).toUpperCase()));
  const isClosed = (field: CustomFieldDefinition) => [field.key, field.label].some((name) => isConsentName(name) || isSecretKey(name));
  const fields: ImportField[] = [
    ...STANDARD.filter((entry) => isOpen(entry.field)),
    ...custom.filter((field) => !isClosed(field)).map((field): ImportField => ({
      field: `${CUSTOM}${field.key}`, label: field.label, type: String(field.type).toUpperCase(),
      ...(CHOICES.has(String(field.type).toUpperCase()) ? { choices: choiceNames(field.options) } : {}), definition: field,
    })),
  ];
  return { fields, leftOut: ["Do not contact (email, call, SMS, WhatsApp)", "Owner", ...custom.filter(isClosed).map((field) => field.label)] };
}

export async function countWaiting(user: User): Promise<number> {
  const row = await queryOne<{ count: number }>(
    `select count(*)::int as count from "ImportJob" where "tenantId" = $1 and "userId" = $2 and status = 'PENDING_APPROVAL' and mapping ? 'prepared'`, [user.tenantId, user.id]);
  return Number(row?.count ?? 0);
}

export async function describeLeadImport(user: User) {
  const [{ fields, leftOut }, statuses, country, waiting] = await Promise.all([leadImportFields(user), readLeadStatuses(user), getTenantPhoneCountry(user.tenantId), countWaiting(user)]);
  return {
    fields: fields.map(({ definition: _definition, choices, ...field }) => ({
      ...field,
      ...(choices ? { choices: choices.slice(0, 200), ...(choices.length > 200 ? { moreChoices: choices.length - 200 } : {}) } : {}),
      ...(field.type === "LEAD_STATUS" ? { choices: statuses.map((status) => status.label) } : {}),
      ...(YES_NO.has(field.type) ? { choices: ["true", "false"] } : {}),
    })),
    leftOut: { fields: leftOut, why: "An AI app can't fill these. Any field whose name sounds like consent or permission is left out too, to be safe, even if it means something else. Leave such columns out and tell the person: they can fill them in the CRM." },
    // As sentences: a key called "phone" would be emptied where phones are hidden from AI apps.
    howToWrite: [
      `Phones: with the country code, such as +91 and then the number. A number without one is read as a number in ${country}.`,
      "Fields of type DATE: 2026-12-31, without a time. Fields of type DATETIME: 2026-12-31T15:30, in the workspace's time zone.",
      "Numbers: plain digits, such as 12000, -5 or 12.5, without a currency sign or commas.",
    ],
    rowsPerPart: MAX_ROWS,
    duplicates: "New leads only. A row whose email is in the CRM already, or came earlier in the list, is skipped. A row with only the phone of another lead is added as a second lead, unless a duplicate rule of the workspace refuses it: check_lead_import names both. Existing leads are never changed.",
    waiting: { now: waiting, most: MAX_WAITING },
  };
}

// --- Checking rows ---

export type Problem = { row: number; field?: string; problem: string };

const isEmpty = (cell: Cell | undefined) => cell === null || cell === undefined || (Array.isArray(cell) ? !cell.length : String(cell).trim() === "");
// A control character isn't something a person typed, and the database refuses some of them.
const plain = (cell: string) => cell.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ").trim();
const same = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase();

/** A value as the import will hold it, or what is wrong with it. The words never repeat the value. */
function readCell(field: ImportField, cell: Cell, context: { statuses: Array<{ key: string; label: string }>; country: CountryCode }): { value: Cell; international?: boolean } | { problem: string } {
  const { type } = field;
  if (Array.isArray(cell)) {
    if (type !== "MULTI_SELECT") return { problem: "Give one value, not a list" };
    const chosen = cell.map((item) => field.choices?.find((choice) => same(choice, item)));
    return chosen.every((item) => item !== undefined) ? { value: chosen as string[] } : { problem: "One of the values isn't a choice of this field" };
  }
  const text = plain(String(cell));
  if (text.length > LONGEST) return { problem: `Longer than ${LONGEST} characters` };
  if (field.field === "status") {
    const status = context.statuses.find((entry) => same(entry.key, text) || same(entry.label, text));
    return status ? { value: status.key } : { problem: "Not a lead status of this workspace" };
  }
  if (type === "PHONE") {
    try {
      const read = phoneForImport(text, context.country);
      return { value: read.phone, international: !!read.warning };
    } catch (error) {
      if (error instanceof PhoneValidationError) return { problem: "Not a complete phone number" };
      throw error;
    }
  }
  if (type === "EMAIL") { const email = emailAddress(text); return email ? { value: email } : { problem: "Not a complete email address" }; }
  if (field.field === "name") return text.length > 200 ? { problem: "Longer than 200 characters" } : /\p{L}/u.test(text) ? { value: text } : { problem: "Not a name" };
  if (NUMBERS.has(type)) return /^-?\d+(?:\.\d+)?$/.test(text) && Number.isFinite(Number(text)) ? { value: Number(text) } : { problem: "Not a number: plain digits only" };
  if (YES_NO.has(type)) return /^(?:true|false)$/i.test(text) ? { value: text.toLowerCase() === "true" } : { problem: "Give true or false" };
  if (CHOICES.has(type)) {
    const choice = field.choices?.find((entry) => same(entry, text));
    return choice === undefined ? { problem: "Not one of the choices of this field" } : { value: type === "MULTI_SELECT" ? [choice] : choice };
  }
  if (type === "DATE") return /^\d{4}-\d{2}-\d{2}$/.test(text) && isRealDate(text) ? { value: text } : { problem: "Not a date: write it as 2026-12-31, without a time" };
  if (type === "DATETIME") return isRealDate(text) ? { value: text } : { problem: "Not a date with a time: write it as 2026-12-31T15:30" };
  return { value: text };
}

function isRealDate(text: string) {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(text) ?? [];
  const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
  return Number(year) > 0 && !Number.isNaN(date.getTime()) && date.getUTCDate() === Number(day) && !Number.isNaN(new Date(text.replace(" ", "T")).getTime());
}

/** The columns as fields. A field hidden from the person reads the same as one that doesn't exist. */
function chosenFields(columns: string[], fields: ImportField[]) {
  if (new Set(columns).size !== columns.length) throw new ToolError("Each field can be a column only once.");
  const consent = columns.filter(isConsentName);
  if (consent.length) throw new ToolError(`An AI app can't set what people agreed to, or that they shouldn't be contacted (${consent.join(", ")}). Leave the column out and tell the person: they can set it in the CRM.`);
  const chosen = columns.map((column) => fields.find((field) => field.field === column));
  const unknown = columns.filter((_, index) => !chosen[index]);
  if (unknown.length) throw new ToolError(`There is no field ${unknown.map((column) => `"${column}"`).join(", ")} to import here. describe_lead_import lists them.`);
  if (!columns.includes("name")) throw new ToolError("A list of leads needs the column name.");
  return chosen as ImportField[];
}

// A failure of the database can quote the row it was working on, and it would be written to the error log.
async function withoutRows<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ToolError || error instanceof AccessDeniedError) throw error;
    throw new Error(`LEAD_IMPORT_CHECK_FAILED: ${String((error as { code?: unknown })?.code ?? (error as Error)?.name ?? "unknown").replace(/[^A-Za-z0-9_]/g, "").slice(0, 40)}`);
  }
}

type FieldRules = { definitions: CustomFieldDefinition[]; mode: ReturnType<typeof fieldRuleModeFor>; phoneCountry?: CountryCode; timeZone?: string };
async function fieldRulesFor(importer: User): Promise<FieldRules> {
  const definitions = await listCustomFieldDefinitions(importer.tenantId!, "LEAD", null);
  return { definitions, mode: fieldRuleModeFor({ ...importer, changeSource: { kind: "IMPORT" } } as never, "leads"), ...(await customFieldCheckContext(importer.tenantId!, definitions)) };
}

/** What the import would do with one row. `rule`: the duplicate rule that refuses it. `samePhone`: it would be added although its phone is already there. */
type Outcome = { result: "add" | "skip" | "fail"; reason?: string; rule?: { name: string; fields: string[] }; samePhone?: "CRM" | "LIST" };

/**
 * The workspace's leads that have the same details as these rows: by phone, and by each duplicate rule that
 * blocks. The keys are the CRM's own (lib/lead-identity.ts), the ones the database compares when a lead is saved.
 */
async function sameDetails(importer: User, rows: Array<Record<string, Cell>>) {
  const tenantId = importer.tenantId!;
  const rules = await query<{ name: string; fields: string[] }>(`select name, fields from "DuplicateRule" where "tenantId" = $1 and entity = 'Lead' and enabled and action = 'BLOCK' order by id`, [tenantId]);
  // A lead without a status gets the workspace's first one.
  const status = rules.some((rule) => rule.fields.includes("status")) ? await resolveLeadStatusForWrite(tenantId, null) : null;
  const leads = rows.map((row) => ({ ...row, status: row.status ?? status }));
  const compare = async (fields: string[]) => {
    const keys = leads.map((lead) => duplicateRuleKey(lead, fields));
    const asked = keys.filter((key) => key !== null);
    if (!asked.length) return { keys: keys.map(() => null), known: new Set<string>() };
    const columns = fields.map(duplicateFieldSql);
    const found = await query<{ key: string[] }>(
      `select distinct array[${columns.join(", ")}]::text[] as key from "Lead" t
        where t."tenantId" = $1 and t."mergedIntoId" is null and t."deletedAt" is null and ${columns.map((column, index) => `${column} = any($${index + 2}::text[])`).join(" and ")}`,
      [tenantId, ...fields.map((_, index) => [...new Set(asked.map((key) => key[index]))])]);
    return { keys: keys.map((key) => key && JSON.stringify(key)), known: new Set(found.map((row) => JSON.stringify(row.key))) };
  };
  const [phone, blocking] = await Promise.all([compare(["phone"]), Promise.all(rules.map(async (rule) => ({ rule, ...(await compare(rule.fields)) })))]);
  return { phone, blocking };
}

/** Row by row, in the list's order, as the import would go through them. Runs as the person the import runs as. */
async function outcomesOf(importer: User, rows: Array<Record<string, Cell>>, mappings: Array<{ source: string; target: string }>): Promise<Outcome[]> {
  if (!rows.length) return [];
  const [preview, duplicates, { phone, blocking }] = await Promise.all([
    previewImportForTenant(importer as never, { module: "LEAD", rows: rows as never, mappings, duplicateMode: "SKIP" }, { everyFailure: true }),
    findDuplicatesForImport(importer, "LEAD", rows),
    sameDetails(importer, rows),
  ]);
  const refused = new Map(preview.failReasons.flatMap((group) => group.examples.map((example) => [example.row, group.reason] as const)));
  const added = new Set<string>();
  const phones = new Set<string>();
  return rows.map((_, index): Outcome => {
    const { id, sameAs } = duplicates[index];
    const number = phone.keys[index];
    const isRepeat = !!number && phones.has(number);
    if (number) phones.add(number);
    const reason = refused.get(index + 1);
    if (reason !== undefined) return { result: "fail", reason };
    if (id || (sameAs && added.has(sameAs))) return { result: "skip" };
    const stop = blocking.find(({ keys, known }) => keys[index] !== null && known.has(keys[index]!));
    if (stop) return { result: "fail", rule: stop.rule };
    if (sameAs) added.add(sameAs);
    // From here on this row's lead is one of the workspace's.
    for (const { keys, known } of blocking) if (keys[index] !== null) known.add(keys[index]!);
    return { result: "add", ...(number && phone.known.has(number) ? { samePhone: "CRM" as const } : isRepeat ? { samePhone: "LIST" as const } : {}) };
  });
}

async function checkRows(user: User, input: LeadRows) {
  const [{ fields }, statuses, country] = await Promise.all([leadImportFields(user), readLeadStatuses(user), getTenantPhoneCountry(user.tenantId)]);
  const chosen = chosenFields(input.columns, fields);
  const rules = await fieldRulesFor(user);

  const problems: Problem[] = [];
  const international: number[] = [];
  const good: Array<{ row: number; values: Record<string, Cell> }> = [];
  input.rows.forEach(({ values: cells }, index) => {
    const row = index + 1;
    const before = problems.length;
    if (cells.length !== chosen.length) {
      problems.push({ row, problem: `Has ${cells.length} values for ${chosen.length} columns` });
      return;
    }
    const values: Record<string, Cell> = {};
    chosen.forEach((field, column) => {
      const cell = cells[column];
      if (isEmpty(cell)) {
        if (field.required) problems.push({ row, field: field.field, problem: "Missing" });
        return;
      }
      const read = readCell(field, cell, { statuses, country });
      if ("problem" in read) { problems.push({ row, field: field.field, problem: read.problem }); return; }
      if (read.international) international.push(row);
      values[field.field] = read.value;
    });
    if (problems.length === before) problems.push(...ruleProblems(row, values, rules));
    if (problems.length === before) good.push({ row, values });
  });

  // The CRM's own preview has the last word on what the import would do with the rows that are left.
  const mappings = input.columns.map((column) => ({ source: column, target: column }));
  const rows = good.map((entry) => entry.values);
  const outcomes = (await outcomesOf(user, rows, mappings)).map((outcome, index) => ({ ...outcome, row: good[index].row }));
  for (const { row, reason } of outcomes) if (reason !== undefined) problems.push({ row, problem: "The CRM would refuse this row" });
  const rowsWith = (test: (outcome: Outcome) => boolean) => outcomes.filter(test).map(({ row }) => row);
  const [skipped, refused] = [rowsWith(({ result }) => result === "skip"), rowsWith(({ rule }) => !!rule)];
  return {
    rows, mappings, problems: problems.sort((a, b) => a.row - b.row), international, skipped, refused,
    samePhone: { crm: rowsWith(({ samePhone }) => samePhone === "CRM"), list: rowsWith(({ samePhone }) => samePhone === "LIST") },
    counts: { rows: input.rows.length, add: rowsWith(({ result }) => result === "add").length, skip: skipped.length, refused: refused.length, problems: new Set(problems.map((entry) => entry.row)).size },
  };
}

/** The workspace's own rules for its fields, by field. The import's save makes the same judgement. */
function ruleProblems(row: number, lead: Record<string, Cell>, rules: FieldRules): Problem[] {
  const custom = Object.fromEntries(Object.entries(lead).flatMap(([field, value]) => (field.startsWith(CUSTOM) ? [[field.slice(CUSTOM.length), value]] : [])));
  if (!Object.keys(custom).length) return [];
  let refusal: ReturnType<typeof checkCustomFieldWrite>["refusal"];
  try {
    ({ refusal } = checkCustomFieldWrite({ ...rules, values: custom, current: {} }));
  } catch {
    return [{ row, problem: "One of its values is of the wrong kind" }];
  }
  const values = Object.values(custom).flat().map((value) => String(value).toLowerCase());
  return Object.entries(refusal?.errors ?? {}).map(([key, message]) => ({
    row, field: `${CUSTOM}${key}`,
    // The rule's own message helps, unless it quotes the value.
    problem: /[“”"]/.test(message) || values.some((value) => value && message.toLowerCase().includes(value)) ? "Doesn't follow this field's rules" : message.replace(/\.$/, ""),
  }));
}

const shownProblems = (problems: Problem[]) => ({ problems: problems.slice(0, MAX_PROBLEMS), ...(problems.length > MAX_PROBLEMS ? { moreProblems: problems.length - MAX_PROBLEMS } : {}) });

/** What to look at in rows that would go through. Row numbers only. */
function warnings({ international, refused, samePhone, skipped }: Awaited<ReturnType<typeof checkRows>>) {
  return {
    ...(skipped.length ? { skippedRows: skipped } : {}),
    ...(refused.length ? { refusedByDuplicateRule: { rows: refused, note: "These rows would not be imported: a duplicate rule of the workspace refuses them, because a lead or an earlier row has the same details." } } : {}),
    ...(samePhone.crm.length || samePhone.list.length ? { possibleRepeats: { inTheCrm: samePhone.crm, earlierInTheList: samePhone.list, note: "The phone of these rows is in the CRM already, or came earlier in the list. They would still be added as new leads. Tell the person, and leave out the ones that are the same person." } } : {}),
    ...(international.length ? { readAsForeignNumber: { rows: international, note: "These phones had no + and were read as numbers of another country. Check them with the person." } } : {}),
  };
}

export async function checkLeadRows(user: User, input: LeadRows) {
  const checked = await withoutRows(() => checkRows(user, input));
  const { counts, problems } = checked;
  return {
    checked: counts.rows, wouldAdd: counts.add, wouldSkip: counts.skip, wouldBeRefused: counts.refused, haveProblems: counts.problems, ...shownProblems(problems), ...warnings(checked),
    note: "Nothing was saved. Row 1 is the first row you sent. Everything is checked again when the import runs.",
  };
}

// --- Preparing one ---

export const IMPORTS_PATH = "/dashboard/settings/integrations?section=imports";

export async function prepareLeadImport(caller: McpCaller, user: User, input: LeadRows & { listName: string }) {
  const listName = plain(input.listName).replace(/[\\/]/g, "-");
  // The name of the list is shown to everyone who sees the leads.
  if (hideContactsStrictly(listName, { phone: true, email: true }) !== listName) throw new ToolError("Nothing was prepared: leave phone numbers and email addresses out of the list's name.");
  return withoutRows(async () => {
    const checked = await checkRows(user, input);
    const { rows, mappings, counts, problems, international } = checked;
    if (counts.problems) {
      const some = problems.slice(0, 10).map(({ row, field, problem }) => `row ${row}${field ? `, ${field}` : ""}: ${problem.charAt(0).toLowerCase()}${problem.slice(1)}`);
      throw new ToolError(`Nothing was prepared: ${counts.problems} of the ${counts.rows} rows ${counts.problems === 1 ? "has" : "have"} a problem (${some.join("; ")}${problems.length > 10 ? "; and more" : ""}). Correct these rows, or leave them out and tell the person which ones. check_lead_import lists every problem.`);
    }
    if (!counts.add) throw new ToolError(counts.refused ? "Nothing was prepared: none of these rows would be added. They are in the CRM already, or a duplicate rule of the workspace refuses them." : "Nothing was prepared: every one of these leads is in the CRM already.");
    const job = await withTransaction({ id: user.id, tenantId: user.tenantId, roleId: user.roleId ?? null }, async (client) => {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`mcp-import:${user.tenantId}`]);
      // An app that got no answer sends the list again. The waiting rows themselves are compared, whoever
      // prepared them, so no fingerprint of people's details has to be kept.
      const same = await client.query<{ name: string | null }>(
        `select "filePath" as name from "ImportJob" where "tenantId" = $1 and status = 'PENDING_APPROVAL' and mapping ? 'prepared' and mapping->'fields' = $2::jsonb and rows = $3::jsonb order by "createdAt" limit 1`,
        [user.tenantId, jsonbParam(mappings), jsonbParam(rows)]);
      if (same.rows.length) throw new ToolError(`Nothing new was prepared: the same list is waiting already, as "${same.rows[0].name}". Nothing more is needed. Give the person the link: ${appBaseUrlString()}${IMPORTS_PATH}`);
      const waiting = await client.query(
        `select count(*)::int as count from "ImportJob" where "tenantId" = $1 and "userId" = $2 and status = 'PENDING_APPROVAL' and mapping ? 'prepared'`, [user.tenantId, user.id]);
      if (Number(waiting.rows[0]?.count ?? 0) >= MAX_WAITING) throw new ToolError(`Nothing was prepared: ${MAX_WAITING} prepared imports are waiting already. Ask the person to start or reject them in the CRM first (${IMPORTS_PATH}).`);
      return queueImportForTenant(user as never, { module: "LEAD", rows: rows as never, mappings, duplicateMode: "SKIP", fileName: listName }, { prepared: { app: caller.appName, add: counts.add, skip: counts.skip, fail: counts.refused, foreign: international }, client });
    });
    return { id: job.id as string, rows: counts.rows, wouldAdd: counts.add, wouldSkip: counts.skip, wouldBeRefused: counts.refused, ...warnings(checked) };
  });
}

// --- In the CRM ---

/** The person a prepared import runs as, or why it can't run as them any more: days may have passed. */
async function preparerOf(tenantId: string, userId: string, targets: string[]): Promise<{ person: User; refusal?: undefined } | { refusal: AccessDeniedError }> {
  const person = await getActingUserById(userId);
  const isActive = !!person && !person.deletedAt && (!person.status || person.status === "ACTIVE") && person.tenantId === tenantId;
  if (!isActive || !mayImportLeads(person as User)) return { refusal: new AccessDeniedError("The person who prepared this import can't import leads any more. Reject it and prepare the list again.", "IMPORT_PREPARER_NOT_ALLOWED") };
  const { fields } = await leadImportFields(person as User);
  if (targets.some((target) => !fields.some((field) => field.field === target))) return { refusal: new AccessDeniedError("A field this import fills was removed, or the person who prepared it can't change it any more. Reject it and prepare the list again.", "IMPORT_FIELD_CLOSED") };
  return { person: person as User };
}

export async function assertPreparedImportMayStart(starter: { tenantId: string | null }, jobId: string) {
  const job = starter.tenantId ? await queryOne<{ userId: string; targets: string[] }>(
    `select "userId", array(select field->>'target' from jsonb_array_elements(mapping->'fields') field) as targets
       from "ImportJob" where id = $1 and "tenantId" = $2 and status = 'PENDING_APPROVAL' and mapping ? 'prepared'`, [jobId, starter.tenantId]) : null;
  const refusal = job && (await preparerOf(starter.tenantId!, job.userId, job.targets)).refusal;
  if (refusal) throw refusal;
}

const UNSEEN_REASON = "Something in a column hidden from you doesn't follow the CRM's rules";

/**
 * The rows of a waiting prepared import for the admin who decides about it, checked again now. The import
 * runs as the person who prepared it, so it is checked as them; what is shown is what the viewer may see.
 */
export async function readPreparedImport(viewer: User, jobId: string) {
  const tenantId = viewer.tenantId!;
  const job = await queryOne<{ userId: string; rows: Array<Record<string, Cell>> | null; mapping: { fields?: Array<{ source: string; target: string }>; prepared: { foreign?: number[] } } }>(
    `select "userId", rows, mapping from "ImportJob" where id = $1 and "tenantId" = $2 and status = 'PENDING_APPROVAL' and mapping ? 'prepared'`, [jobId, tenantId]);
  if (!job?.rows) return null;
  const { rows } = job;
  const mappings = job.mapping.fields ?? [];
  const [preparer, custom, statusList] = await Promise.all([preparerOf(tenantId, job.userId, mappings.map(({ target }) => target)), listCustomFieldDefinitions(tenantId, "LEAD", null), readLeadStatuses(viewer)]);
  const [outcomes, rules] = preparer.refusal ? [null, null] : await Promise.all([outcomesOf(preparer.person, rows, mappings), fieldRulesFor(preparer.person)]);
  const labels = new Map([...STANDARD.map((field) => [field.field, field.label] as const), ...custom.map((field) => [`${CUSTOM}${field.key}`, field.label] as const)]);
  const isHidden = (field: string) => isFieldHidden(viewer as never, "leads", field.replace(CUSTOM, ""));
  const shown = mappings.map(({ target }) => target).filter((target) => !isHidden(target));
  const statuses = new Map(statusList.map((status) => [status.key, status.label]));
  const hiddenLabels = [...labels].filter(([field]) => isHidden(field)).map(([, label]) => label.trim().toLowerCase()).filter(Boolean);

  // The CRM's reason names the field. Said only when it is about fields the viewer sees, and about no other.
  const reasonFor = ({ reason, rule }: Outcome, index: number) => {
    if (rule) return rule.fields.some(isHidden) ? "A duplicate rule of this workspace refuses it" : `Blocked by the duplicate rule "${rule.name}"`;
    const text = String(reason).replace(/\.$/, "");
    if (!hiddenLabels.length) return text;
    const fields = ruleProblems(index + 1, rows[index], rules!).map((entry) => entry.field);
    const isSeen = fields.length > 0 && fields.every((field) => field && !isHidden(field)) && !hiddenLabels.some((label) => text.toLowerCase().includes(label));
    return isSeen ? hideContactsInText(viewer as never, text) : UNSEEN_REASON;
  };
  const foreign = new Set(job.mapping.prepared.foreign ?? []);
  const notesFor = (index: number, { result, samePhone }: Outcome) => {
    const notes = [
      ...(foreign.has(index + 1) ? ["Read as a number from another country"] : []),
      ...(samePhone === "CRM" ? ["Its phone number is in the CRM already"] : samePhone === "LIST" ? ["Same phone number as an earlier row"] : []),
    ];
    return result !== "add" || !notes.length ? [] : isHidden("phone") ? ["Something in a column hidden from you needs a check"] : notes;
  };
  const shownText = (field: string, value: Cell | undefined) => (isEmpty(value) ? "" : typeof value === "boolean" ? (value ? "Yes" : "No") : field === "status" ? statuses.get(String(value)) ?? String(value) : [value].flat().join(", "));
  const count = (result: Outcome["result"]) => outcomes?.filter((outcome) => outcome.result === result).length ?? 0;
  return {
    columns: shown.map((field) => ({ field, label: labels.get(field) ?? "Removed field" })),
    hiddenColumns: mappings.length - shown.length,
    ...(preparer.refusal ? { cannotStart: preparer.refusal.userMessage } : {}),
    rows: rows.map((row, index) => {
      const outcome = outcomes?.[index];
      return {
        row: index + 1, isDuplicate: outcome?.result === "skip", ...(outcome?.result === "fail" ? { problem: reasonFor(outcome, index) } : {}), notes: outcome ? notesFor(index, outcome) : [],
        values: shown.map((field) => (field === "phone" || field === "email" ? shownText(field, row[field]) : hideContactsInText(viewer as never, shownText(field, row[field])))),
      };
    }),
    check: { add: count("add"), skip: count("skip"), fail: count("fail") },
  };
}

/** Closes prepared imports nobody started for two weeks, with their rows. For the MCP upkeep, which works for every workspace. */
export const closeForgottenImports = () => executeAsSystem(
  `update "ImportJob" set status = 'REJECTED', rows = null, "updatedAt" = now(), errors = jsonb_build_array(jsonb_build_object('row', 0, 'message', $2::text))
    where status = 'PENDING_APPROVAL' and mapping ? 'prepared' and "createdAt" < now() - make_interval(days => $1)`,
  [WAITING_DAYS, `Nobody started it within ${WAITING_DAYS} days, so it was closed. Nothing was imported.`]);
