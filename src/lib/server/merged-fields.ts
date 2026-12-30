import { query } from "@/lib/db/query";
import { STANDARD_TEMPLATE_FIELDS } from "@/lib/communication-templates/fields";
import type { TemplateVariable } from "@/lib/communication-templates/variables";
import type { FieldPermissionUser } from "@/lib/field-permission-map";
import { canUseModule } from "@/lib/module-access";
import { historyWithoutClosedNumbers, withoutClosedNumbers } from "@/lib/server/closed-numbers";
import { hiddenFieldsOf } from "@/lib/server/record-privacy";

// Hidden fields inside emails and SMS (owner, 27 Dec 2026): the one place that decides whether a person may
// read a sent message's words. A message made from a template, an automation or a campaign is filled with
// field values, so its text can show a field that is hidden from the reader. WhatsApp chats have their own
// rule per blank (src/lib/server/whatsapp/shown-message.ts); the sources are named the same way here.
//
// - Sending: the outbox row keeps which fields were merged into the subject and text, never their values:
//   payload.mergedFields = ["lead.source", "owner.name", "opportunity.amount"]. An empty list: none were.
// - Reading: the whole text is held back when one of those fields is hidden from the reader. A phone number,
//   an email address and the lead's name are taken out of text by pattern instead (record-privacy.ts), so
//   they never hold a message back.
// - A message without the list (sent before it was kept): its template says which fields it could show. A
//   person's own typed message is readable. Any other message is held back from whoever has a hidden field.
//
// The decision is one SQL condition, because lists, searches, filters, files and reports all need it. It
// has no question mark: the filter builder (query-filters.ts, pushClause) puts values there.

export const MERGED_FIELDS_KEY = "mergedFields";
/** What is shown instead of a message's subject and text. */
export const TEXT_LEFT_OUT = "The text is left out: it may show a field that is hidden from you.";

type User = FieldPermissionUser;
type RecordType = string | null | undefined;

// --- Sending: which fields a text shows ---

const TOKEN = /\{\{\s*([A-Za-z0-9_.-]+)\s*(?:\|[^{}]*)?\}\}/g;
const PLAIN_LEAD_TOKENS: Record<string, string> = {
  name: "lead.name", leadName: "lead.name", email: "lead.email", phone: "lead.phone",
  company: "lead.company", source: "lead.source", status: "lead.status", score: "lead.score",
};
const APPLICATION_FIELD = "application.customFields.";
const aboutOpportunity = (recordType: RecordType) => String(recordType ?? "").toUpperCase() === "OPPORTUNITY";

function tokenSource(key: string): string | null {
  if (Object.hasOwn(PLAIN_LEAD_TOKENS, key)) return PLAIN_LEAD_TOKENS[key];
  // A field the workspace made for its applications: "application.customFields.<key>".
  if (key.startsWith(APPLICATION_FIELD)) return key;
  // "lead.phone.e164" is the lead's phone; "owner.phone.dashed" the owner's.
  const [part, field] = key.split(".");
  return field && (part === "lead" || part === "owner" || part === "opportunity") ? `${part}.${field}` : null;
}

/**
 * The fields that {{tokens}} in these texts are filled from. `tokens`: the values given for them; one that
 * isn't there is left as typed or empty, so it shows no field.
 */
export function mergedTokenFields(texts: Array<string | null | undefined>, tokens?: Record<string, unknown>): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    for (const [, key] of String(text ?? "").matchAll(TOKEN)) {
      const source = !tokens || Object.hasOwn(tokens, key) ? tokenSource(key) : null;
      if (source) found.add(source);
    }
  }
  return [...found].sort();
}

/** Several texts' fields together; unknown for one is unknown for all. */
export function mergeFieldLists(...lists: Array<string[] | null | undefined>): string[] | undefined {
  if (lists.some((list) => !list)) return undefined;
  return [...new Set((lists as string[][]).flat())].sort();
}

/**
 * The fields a template's declared variables were filled from, for the ones these texts use. `states`: how
 * each variable was resolved; "hidden" means the sender could not see it, so its value isn't in the text.
 */
export function mergedVariableFields(
  variables: readonly TemplateVariable[],
  texts: Array<string | null | undefined>,
  recordType: RecordType,
  states?: Readonly<Record<string, { state: string } | undefined>>,
): string[] {
  const used = new Set(texts.flatMap((text) => [...String(text ?? "").matchAll(TOKEN)].map((match) => match[1])));
  const found = new Set<string>();
  for (const variable of variables) {
    if (!used.has(variable.key) || states?.[variable.key]?.state === "hidden") continue;
    const field = STANDARD_TEMPLATE_FIELDS.find((item) => item.source === variable.source && item.fieldId === variable.fieldId);
    if (variable.source === "lead") found.add(`lead.${field?.key ?? variable.fieldId}`);
    if (variable.source === "opportunity" && aboutOpportunity(recordType)) found.add(`opportunity.${field?.key ?? variable.fieldId}`);
    if (variable.source === "owner") found.add(aboutOpportunity(recordType) ? "opportunity.ownerId" : `owner.${field?.key ?? "name"}`);
  }
  return [...found].sort();
}

/** The part of an outbox row's payload that keeps the list; nothing when the fields aren't known. */
export function mergedFieldsPayload(fields: string[] | null | undefined): { mergedFields?: string[] } {
  return fields ? { [MERGED_FIELDS_KEY]: fields } : {};
}

// --- Reading: what this person may not see ---

type Rules = {
  /** Hidden for a message about an opportunity of a type without its own rules, of an unknown type, and of each listed type. */
  base: string[]; any: string[]; types: Map<string, string[]>;
  /** The person's role doesn't reach opportunities: every opportunity field is hidden. */
  noOpportunities: boolean;
};

const IN_TEXT_ALREADY = new Set(["name", "email", "phone"]);
const OPPORTUNITY_SCOPE = "opportunity:";

const leadSources = (user: User) => hiddenFieldsOf(user, "leads").filter((field) => !IN_TEXT_ALREADY.has(field))
  // The owner's details are part of the lead: hidden with the lead's owner (as sourcePermission says).
  .flatMap((field) => (field === "ownerId" ? ["lead.ownerId", "owner.name", "owner.email", "owner.phone"] : [`lead.${field}`]));

const opportunitySources = (user: User, typeId?: string | null) => hiddenFieldsOf(user, "opportunities", typeId)
  .flatMap((field) => [`opportunity.${field}`, ...(field === "stageId" ? ["opportunity.stage"] : field === "opportunityTypeId" ? ["opportunity.type"] : [])]);

function rulesFor(user: User): Rules | null {
  const lead = leadSources(user);
  const application = hiddenFieldsOf(user, "applications").map((field) => `${APPLICATION_FIELD}${field}`);
  const list = (typeId?: string | null) => [...new Set([...lead, ...opportunitySources(user, typeId), ...application])].sort();
  const any = list();
  const noOpportunities = !canUseModule(user as never, "opportunities", "read");
  if (!any.length && !noOpportunities) return null;
  const typeIds = new Set((Array.isArray(user.permissionTemplates) ? user.permissionTemplates : [])
    .flatMap((template) => Object.keys(template?.permissions?.fieldPermissions ?? {}))
    .filter((scope) => scope.startsWith(OPPORTUNITY_SCOPE)).map((scope) => scope.slice(OPPORTUNITY_SCOPE.length)));
  return { base: list(null), any, types: new Map([...typeIds].map((id) => [id, list(id)])), noOpportunities };
}

/** Whether a message can be held back from this person at all. False: every reader skips the question. */
export function mayHoldMessages(user: User): boolean {
  return !!rulesFor(user);
}

// --- The decision, in SQL ---

const quoted = (value: string) => `'${value.replaceAll("\u0000", "").replaceAll("'", "''").split("?").join("' || chr(63) || '")}'`;
const textArray = (values: string[]) => `array[${values.map(quoted).join(", ")}]::text[]`;

// Legacy rows whose text a person wrote, or that merge no field of a lead or an opportunity (a case's
// messages, a campaign's test send).
const TYPED_SOURCES = ["MANUAL", "AI_ASSISTANT", "CASE_MACRO", "CASE_AUTO_ACK", "CASE_AUTOMATION_RESPONSE", "CASE_SURVEY", "MARKETING_CAMPAIGN_TEST"];

/**
 * True where the message `alias` ("CommunicationOutbox") must be held back from this person. Null when
 * nothing is ever held back from them, so that a query doesn't ask.
 */
export function heldMessageSql(user: User, alias = "o"): string | null {
  const rules = rulesFor(user);
  if (!rules) return null;
  const isOpportunity = `upper(coalesce(${alias}."entityType", '')) = 'OPPORTUNITY'`;
  const typeId = `(select held_opp."opportunityTypeId"::text from "Opportunity" held_opp where ${isOpportunity} and held_opp."tenantId" = ${alias}."tenantId" and held_opp.id = ${alias}."entityId")`;
  const key = (list: string[]) => list.join("\n");
  const differing = [...rules.types].filter(([, list]) => key(list) !== key(rules.base));
  const hidden = !differing.length && key(rules.any) === key(rules.base)
    ? textArray(rules.base)
    // An opportunity's fields are hidden per type. Without a known type, a field hidden for any type counts.
    : `(select case ${["when kind.id is null then " + textArray(rules.any), ...differing.map(([id, list]) => `when kind.id = ${quoted(id)} then ${textArray(list)}`)].join(" ")} else ${textArray(rules.base)} end from (select ${typeId} as id) kind)`;
  const isHidden = (source: string) => `(${source} = any(rule.hidden)${rules.noOpportunities ? ` or ${source} like 'opportunity.%'` : ""})`;
  // A message without a list is older than the applications' own fields in messages: those say nothing about it.
  const unknown = `(exists (select 1 from unnest(rule.hidden) as hidden_field(source) where hidden_field.source not like '${APPLICATION_FIELD}%')${rules.noOpportunities ? ` or ${isOpportunity}` : ""})`;

  // A template of the Communications path declares its variables; the owner is the record's own.
  const variable = `case held_v ->> 'fieldId' ${STANDARD_TEMPLATE_FIELDS.filter((field) => field.source !== "tenant").map((field) => `when ${quoted(field.fieldId)} then ${
    field.source === "lead" ? quoted(`lead.${field.key}`)
      : field.source === "opportunity" ? `case when ${isOpportunity} then ${quoted(`opportunity.${field.key}`)} end`
        : `case when ${isOpportunity} then 'opportunity.ownerId' else ${quoted(`owner.${field.key}`)} end`}`).join(" ")} end`;
  // An older plain template holds {{tokens}}, in the names of tokenSource above.
  const token = `case when token.name[1] in ('company', 'source', 'status', 'score') then 'lead.' || token.name[1] when token.name[1] ~ '^(lead|owner|opportunity)[.]' then split_part(token.name[1], '.', 1) || '.' || split_part(token.name[1], '.', 2) end`;
  const templateText = `concat_ws(' ', held_t.subject, held_t.body)`;

  return `(select case
    when jsonb_typeof(${alias}.payload -> '${MERGED_FIELDS_KEY}') = 'array' then exists (select 1 from jsonb_array_elements_text(${alias}.payload -> '${MERGED_FIELDS_KEY}') merged(source) where ${isHidden("merged.source")})
    when ${alias}."templateId" is not null then coalesce((select case
        when ${alias}.dispatcher = 'COMM_SERVICE' or (jsonb_typeof(held_t."variableSchema") = 'array' and held_t."variableSchema" <> '[]'::jsonb)
          then exists (select 1 from jsonb_array_elements(case when jsonb_typeof(held_t."variableSchema") = 'array' then held_t."variableSchema" else '[]'::jsonb end) held_v where ${isHidden(`(${variable})`)})
        when (held_t.subject is null and coalesce(${alias}.subject, '') <> '') or ${templateText} ~ '\\{\\{\\s*snippet:' then ${unknown}
        else exists (select 1 from regexp_matches(${templateText}, '\\{\\{\\s*([A-Za-z0-9_.-]+)', 'g') token(name) where ${isHidden(`(${token})`)} or (token.name[1] like 'owner.%' and ${isOpportunity} and ${isHidden("'opportunity.ownerId'")}))
      end from "CommunicationTemplate" held_t where held_t."tenantId" = ${alias}."tenantId" and held_t.id = ${alias}."templateId"), ${unknown})
    when ${alias}.dispatcher = 'COMM_SERVICE' then coalesce(${alias}."entryPoint", '') not in ('INDIVIDUAL', 'BULK') and ${unknown}
    when upper(coalesce(${alias}."sourceType", '')) in (${TYPED_SOURCES.map(quoted).join(", ")}) then false
    else ${unknown}
  end from (select ${hidden} as hidden) rule)`;
}

/** A sign-in code of a portal: nobody of the workspace, an admin neither, reads one. It is the key to a person's account. */
export const portalCodeSql = (alias = "o") => `(coalesce(${alias}."sourceType", '') = 'PORTAL_CODE' or coalesce(${alias}."idempotencyKey", '') like 'wf:portal-code.%')`;
/** The decision as a column of a query that reads messages: "heldBack". */
export function heldMessageColumn(user: User, alias = "o"): string {
  return `(${portalCodeSql(alias)} or ${heldMessageSql(user, alias) ?? "false"}) as "heldBack"`;
}

/**
 * True where the notes of the activity `ref` are the words of a message held back from this person. Only an
 * email or SMS of the older path is copied into its activity's notes; null when nothing is ever held back.
 */
export function heldNotesSql(user: User, ref = '"Activity"'): string | null {
  const held = heldMessageSql(user, "held_o");
  return held && `exists (select 1 from "CommunicationOutbox" held_o where held_o."tenantId" = ${ref}."tenantId" and held_o."activityId" = ${ref}.id and held_o.dispatcher <> 'COMM_SERVICE' and ${held})`;
}

/** An activity's notes in a query, as this person may read them (`instead`: SQL for the ones held back). */
export function readableNotesSql(user: User, column: string, ref = '"Activity"', instead = "null"): string {
  const held = heldNotesSql(user, ref);
  return held ? `(case when ${held} then ${instead} else ${column} end)` : column;
}
export const TEXT_LEFT_OUT_SQL = quoted(TEXT_LEFT_OUT);

// --- The decision, for rows already read ---

type Tenant = { tenantId: string | null };

/** Which of these activities have notes this person may not read. No query for someone with nothing hidden. */
export async function heldNoteIds(user: User & Tenant, activityIds: Array<string | null | undefined>): Promise<Set<string>> {
  const ids = [...new Set(activityIds.filter((id): id is string => !!id))];
  const held = ids.length && user.tenantId ? heldMessageSql(user) : null;
  if (!held) return new Set();
  const rows = await query<{ id: string }>(
    `select distinct o."activityId" as id from "CommunicationOutbox" o where o."tenantId" = $1 and o."activityId" = any($2::text[]) and o.dispatcher <> 'COMM_SERVICE' and ${held}`,
    [user.tenantId, ids],
  );
  return new Set((rows ?? []).map((row) => row.id));
}

/** One saved change of an activity (`before`, `after`, `diff`), without the message's words. */
export function historyWithoutNotes<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const copy: Record<string, any> = { ...value };
  if (copy.notes && typeof copy.notes === "object") copy.notes = Object.fromEntries(Object.entries(copy.notes).map(([side, text]) => [side, text ? TEXT_LEFT_OUT : text]));
  else if (copy.notes) copy.notes = TEXT_LEFT_OUT;
  if (copy.fields && typeof copy.fields === "object") copy.fields = historyWithoutNotes(copy.fields);
  return copy as T;
}

const changeWithoutNotes = <T extends Record<string, any>>(row: T): T => ({ ...row, before: historyWithoutNotes(row.before), after: historyWithoutNotes(row.after), diff: historyWithoutNotes(row.diff) });

/**
 * Activities with their notes, and the notes in their saved changes, as this person may read them. The rows
 * need `leadId` and `opportunityId`: a call's numbers are left out where its lead is closed (closed-numbers.ts).
 */
export async function withReadableNotes<T extends Record<string, any>>(user: User & Tenant, given: T[]): Promise<T[]> {
  const activities = await withoutClosedNumbers(user as never, given);
  const held = await heldNoteIds(user, activities.map((row) => (row?.notes || row?.auditEvents?.length ? row.id : null)));
  if (!held.size) return activities;
  return activities.map((row) => (held.has(row?.id)
    ? { ...row, notes: row.notes ? TEXT_LEFT_OUT : row.notes, ...(Array.isArray(row.auditEvents) ? { auditEvents: row.auditEvents.map(changeWithoutNotes) } : {}) }
    : row));
}

/** Rows of the audit log, without a held back message's words or a closed lead's number in an activity's saved changes. */
export async function withReadableHistory<T extends Record<string, any>>(user: User & Tenant, given: T[]): Promise<T[]> {
  const rows = await historyWithoutClosedNumbers(user as never, given);
  const isActivity = (row: T) => String(row.entityType ?? "").toUpperCase() === "ACTIVITY";
  const held = await heldNoteIds(user, rows.map((row) => (isActivity(row) ? row.entityId : null)));
  return held.size ? rows.map((row) => (isActivity(row) && held.has(row.entityId) ? changeWithoutNotes(row) : row)) : rows;
}

/**
 * What an outbox row's payload may show someone with a hidden field: an automation keeps the whole record
 * it ran for there, and the text of its second message (`fallback`).
 */
export function readablePayload(user: User, payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  if (!mayHoldMessages(user) && !hiddenFieldsOf(user, "activities").length) return payload;
  const { sourceRecord: _record, fallback, ...rest } = payload as Record<string, unknown>;
  if (!fallback || typeof fallback !== "object") return rest;
  const { subject: _subject, body: _body, ...plan } = fallback as Record<string, unknown>;
  return { ...rest, fallback: plan };
}
