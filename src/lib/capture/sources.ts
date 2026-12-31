import { z } from "zod";
import { FIELD_RULES, isEmptyValue, LEAD_CAPTURE_FIELDS, OPPORTUNITY_CAPTURE_FIELDS } from "@/lib/capture/rules";
import { ANSWERS } from "@/lib/capture/settings";
import { storable } from "@/lib/capture/values";

// Lead sources (docs/crm/LEAD_SOURCES_PLAN.md): a Meta form, a Google lead form or an agency, and what becomes of what it
// sends. Client-safe: the source's window, the agency's page, the server and the tests use the same functions.

export const SOURCE_KINDS = ["META", "GOOGLE_ADS", "AGENCY"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
export const SOURCE_KIND_LABELS: Record<SourceKind, string> = { META: "Facebook and Instagram", GOOGLE_ADS: "Google Ads", AGENCY: "Agency" };

/** What an agency may see of the leads it brought. */
export const AGENCY_SHOWS = ["STATUS", "CONTACTED", "STAGE", "ENROLLED"] as const;
export type AgencyShow = (typeof AGENCY_SHOWS)[number];
export const AGENCY_SHOW_LABELS: Record<AgencyShow, string> = { STATUS: "Status of the lead", CONTACTED: "Whether somebody has been in touch", STAGE: "Stage of the opportunity", ENROLLED: "Whether it was won" };

const id = z.string().trim().min(1).max(100);
const target = z.string().trim().min(1).max(120);
const rules = z.record(z.string().min(1).max(110), z.enum(FIELD_RULES)).refine((value) => Object.keys(value).length <= 500, "Too many fields");
export const sourceSettings = z.object({
  /** The lead's Source field. Empty: the name of the source. */
  leadSource: z.string().trim().max(120).default(""),
  makes: z.enum(["LEAD", "BOTH"]).default("LEAD"),
  typeId: id.nullable().default(null),
  /** Where a new opportunity starts. */
  stageId: id.nullable().default(null),
  title: z.string().trim().max(200).default(""),
  mapping: z.array(z.object({ from: z.string().trim().min(1).max(200), to: target }).strict()).max(200, "At most 200 fields can be matched").default([]),
  /** The same value for every lead of this source. */
  fixed: z.array(z.object({ to: target, value: z.string().trim().min(1).max(500) }).strict()).max(30, "At most 30 fixed values").default([]),
  own: z.object({ lead: rules.default({}), opportunity: rules.default({}) }).strict().default({ lead: {}, opportunity: {} }),
  assign: z.object({ to: z.enum(["RULES", "TEAM", "PERSON"]), id: id.nullable().default(null) }).strict().default({ to: "RULES", id: null }),
  answer: z.enum(ANSWERS).nullable().default(null),
  /** META: the page, and the forms of it. No forms: every form of the page. */
  page: z.object({ id: z.string().trim().regex(/^\d{1,30}$/), name: z.string().trim().max(200).default("") }).strict().nullable().default(null),
  forms: z.array(z.object({ id: z.string().trim().regex(/^\d{1,30}$/), name: z.string().trim().max(200).default("") }).strict()).max(50).default([]),
  shows: z.array(z.enum(AGENCY_SHOWS)).max(AGENCY_SHOWS.length).default(["STATUS"]),
  /** A fixed price for each new lead, instead of what an ad account says. */
  pricePerLead: z.number().min(0).max(10_000_000).nullable().default(null),
  /** Which ad account the spend is read from, and which of its campaigns are for this source. No campaigns: all of them. */
  spend: z.object({ connectionId: id, accountId: z.string().trim().regex(/^[0-9-]{1,30}$/), campaigns: z.array(z.string().trim().min(1).max(40)).max(200).default([]) }).strict().nullable().default(null),
}).strict();
export type SourceSettings = z.infer<typeof sourceSettings>;
export const FIRST_SOURCE: SourceSettings = sourceSettings.parse({});
export function readSourceSettings(stored: unknown): SourceSettings {
  const parsed = sourceSettings.safeParse(stored ?? {});
  return parsed.success ? parsed.data : FIRST_SOURCE;
}

// ---- Matching ---------------------------------------------------------------------------------------------------

export const LEAVE_OUT = "leave-out";
const OPPORTUNITY = "opportunity:";
export type TargetField = { key: string; label: string; group: "Lead" | "Opportunity" | "Other" };
type Custom = { key: string; label: string };
/** Where a sender's field can go. `leadFields` and `opportunityFields` as on the capture settings page: "custom:<key>" for custom ones. */
export function targetFields(leadFields: Custom[], opportunityFields: Custom[] | null): TargetField[] {
  return [
    ...leadFields.filter((field) => field.key !== "ownerId").flatMap((field): TargetField[] => (field.key === "name"
      ? [{ ...field, group: "Lead" }, { key: "firstName", label: "First name", group: "Lead" }, { key: "lastName", label: "Last name", group: "Lead" }] : [{ ...field, group: "Lead" }])),
    ...(opportunityFields ?? []).filter((field) => field.key !== "stageId").map((field): TargetField => ({ key: OPPORTUNITY + field.key, label: field.label, group: "Opportunity" })),
    { key: "note", label: "Note on the timeline", group: "Other" }, { key: "campaign", label: "Campaign", group: "Other" }, { key: "externalId", label: "The sender's own number", group: "Other" },
  ];
}

/** "Mobile No." and "mobile_no" are the same name. */
export const plainName = (name: string) => name.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const USUAL: Record<string, string[]> = {
  name: ["name", "full name", "student name", "candidate name", "applicant name", "lead name", "contact name", "your name"],
  firstName: ["first name", "firstname", "given name"], lastName: ["last name", "lastname", "surname", "family name"],
  email: ["email", "e mail", "email id", "email address", "mail id", "user email", "work email", "student email"],
  phone: ["phone", "phone number", "phone no", "mobile", "mobile no", "mobile number", "contact no", "contact number", "whatsapp number", "user phone", "work phone", "telephone", "phonenumber", "student mobile"],
  company: ["company", "company name", "organisation", "organization"],
  note: ["note", "notes", "remarks", "comment", "comments", "message"],
  campaign: ["campaign", "campaign name", "utm campaign"],
  externalId: ["external id", "lead id", "leadid", "reference", "reference id", "reference no"],
};
// An agency's "Status" is what it thinks of the person and its "Source" where it got them from: not the CRM's own.
const NEVER_GUESSED = new Set(["status", "source", "ownerId"]);
/** What a field most likely is, by its name. Null when nothing fits: the admin is then asked. */
export function guessTarget(name: string, fields: TargetField[]): string | null {
  const plain = plainName(name);
  if (!plain) return null;
  const known = (key: string) => fields.some((field) => field.key === key);
  for (const [key, names] of Object.entries(USUAL)) if (names.includes(plain) && known(key)) return key;
  const alike = fields.filter((field) => !NEVER_GUESSED.has(field.key) && [field.label, field.key.replace(/^(opportunity:)?(custom:)?/, "")].some((own) => plainName(own) === plain));
  // "Course" can be a field of the lead and of the opportunity: only the admin knows which.
  return alike.length === 1 ? alike[0].key : null;
}
/** The target of each of a sender's fields: what the admin chose, else the guess. */
export function matchFields(names: string[], settings: Pick<SourceSettings, "mapping">, fields: TargetField[]): Array<{ from: string; to: string | null; guessed: boolean }> {
  const chosen = new Map(settings.mapping.map((item) => [plainName(item.from) || item.from, item.to]));
  const taken = new Set(names.flatMap((name) => chosen.get(plainName(name) || name) ?? []));
  return names.map((from) => {
    const own = chosen.get(plainName(from) || from);
    if (own) return { from, to: own === LEAVE_OUT ? LEAVE_OUT : fields.some((field) => field.key === own) ? own : null, guessed: false };
    const guess = guessTarget(from, fields);
    if (!guess || taken.has(guess)) return { from, to: null, guessed: false };
    taken.add(guess);
    return { from, to: guess, guessed: true };
  });
}

const MOST_FIELDS = 200;
const text = (value: unknown): string => (typeof value === "string" ? storable(value).trim() : typeof value === "number" || typeof value === "boolean" ? String(value) : "");
/** One flat list of names and values from whatever a system posts: values inside values become "a.b", a list of words one text. */
export function flatFields(payload: unknown): Record<string, string> {
  const found: Record<string, string> = {};
  const put = (name: string, value: string) => { const key = storable(storable(name).slice(0, 200)); if (key) found[key] = storable(value.slice(0, 5000)); };
  const walk = (value: unknown, name: string, depth: number) => {
    if (Object.keys(found).length >= MOST_FIELDS || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      if (value.every((item) => typeof item !== "object" || item === null)) { const joined = value.map(text).filter(Boolean).join(", "); if (name && joined) put(name, joined); }
      else if (depth < 3) value.slice(0, 50).forEach((item, at) => {
        // [{ "name": "City", "value": "Pune" }], as many form tools send them.
        const pair = item && typeof item === "object" ? (item as Record<string, unknown>) : {}, own = text(pair.name) || text(pair.label) || text(pair.title);
        if (own && ("value" in pair || "values" in pair)) walk(pair.value ?? pair.values, own.slice(0, 200), 3); else walk(item, `${name}.${at + 1}`, depth + 1);
      });
      return;
    }
    if (typeof value === "object") { if (depth < 3) for (const [key, inner] of Object.entries(value)) walk(inner, name ? `${name}.${key}` : key, depth + 1); return; }
    if (name && text(value)) put(name, text(value));
  };
  walk(payload, "", 0);
  return found;
}

export type MatchedLead = { lead: Record<string, unknown>; opportunity: Record<string, unknown>; note: string | null; campaign: string | null; externalId: string | null; /** Names that went nowhere. */ unmatched: string[] };
/** What was sent, as a lead and an opportunity. Fixed values come first and win. */
export function applyMatching(values: Record<string, string>, settings: SourceSettings, fields: TargetField[]): MatchedLead {
  const lead: Record<string, unknown> = {}, opportunity: Record<string, unknown> = {}, notes: string[] = [], names: { firstName?: string; lastName?: string } = {};
  let campaign: string | null = null, externalId: string | null = null;
  const put = (to: string, value: string, from: string | null) => {
    if (isEmptyValue(value)) return;
    if (to === "note") { notes.push(from ? `${from}: ${value}` : value); return; }
    if (to === "campaign") { campaign ??= value.slice(0, 200); return; }
    if (to === "externalId") { externalId ??= value.slice(0, 200); return; }
    if (to === "firstName" || to === "lastName") { names[to] ??= value; return; }
    const isOpportunity = to.startsWith(OPPORTUNITY), record = isOpportunity ? opportunity : lead, key = isOpportunity ? to.slice(OPPORTUNITY.length) : to;
    if (key.startsWith("custom:")) { const custom = (record.customFields ??= {}) as Record<string, unknown>; custom[key.slice(7)] ??= value; } else record[key] ??= value;
  };
  for (const { to, value } of settings.fixed) if (fields.some((field) => field.key === to)) put(to, value, null);
  const matched = matchFields(Object.keys(values), settings, fields);
  for (const { from, to } of matched) if (to && to !== LEAVE_OUT) put(to, values[from], from);
  const whole = [names.firstName, names.lastName].filter(Boolean).join(" ");
  if (whole) lead.name ??= whole;
  return { lead, opportunity, note: notes.length ? notes.join("\n").slice(0, 2000) : null, campaign, externalId, unmatched: matched.filter((item) => !item.to).map((item) => item.from) };
}

/** The rows of a file as values by column. The first row that has two filled cells or more, or the only one, is the heading. `lines`: where each row stands in the file, when empty ones were left out. */
export function rowsOfTable(table: unknown[][], lines?: number[]): { columns: string[]; rows: Array<{ number: number; values: Record<string, string> }> } {
  const cells = table.map((row) => (Array.isArray(row) ? row : []).map((cell) => (cell instanceof Date ? cell.toISOString().slice(0, 10) : text(cell))));
  const at = Math.max(0, cells.findIndex((row) => row.filter(Boolean).length > 1)), heading = cells[at] ?? [];
  const seen = new Map<string, number>();
  const columns = heading.map((name, index) => {
    const own = (name || `Column ${index + 1}`).slice(0, 190), times = (seen.get(own.toLowerCase()) ?? 0) + 1;
    seen.set(own.toLowerCase(), times);
    return times > 1 ? `${own} (${times})` : own;
  });
  const rows = cells.slice(at + 1).map((row, index) => ({ number: lines?.[at + index + 1] ?? at + index + 2, values: Object.fromEntries(row.flatMap((value, column) => (value && columns[column] ? [[columns[column], value.slice(0, 5000)]] : []))) }));
  return { columns: columns.filter((_, index) => heading[index] || rows.some((row) => row.values[columns[index]])), rows: rows.filter((row) => Object.keys(row.values).length) };
}

export const LEAD_TARGETS = LEAD_CAPTURE_FIELDS;
export const OPPORTUNITY_TARGETS = OPPORTUNITY_CAPTURE_FIELDS;
export const MOST_ROWS = 10_000;
/** How many rows go to the server at a time, and how much of them: the server takes 4 MB. */
export const ROWS_AT_ONCE = 500;
const BYTES_AT_ONCE = 2_500_000;
/** Where the part that starts at `from` ends: always at least one row further. */
export function endOfPart(rows: unknown[], from: number): number {
  const encoder = new TextEncoder();
  let size = 0, end = from;
  while (end < rows.length && end - from < ROWS_AT_ONCE) {
    size += encoder.encode(JSON.stringify(rows[end])).length + 1;
    if (size > BYTES_AT_ONCE && end > from) break;
    end += 1;
  }
  return end;
}
