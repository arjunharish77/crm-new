import { query } from "@/lib/db/query";
import { stripCallNumberLines } from "@/lib/server/field-permissions";
import { contactLeadIds, contactLeadSql, openRecordIds, type LinkReader } from "@/lib/server/open-links";

// The phone number of a lead its reader can't open (security review, 27 Dec 2026). An activity about a call
// says "From: +91…" and "To: +91…" in its notes. Its reader may have it without being able to open the lead: the
// number then stays closed, as the lead's name does (open-links.ts). Except where they can open an opportunity of
// that lead: its name, phone and email are that opportunity's own (owner decisions, 27 Dec 2026).
// The one place for it: an activity's notes, its saved changes, and searches.
// The lead is the activity's own, or its opportunity's when the activity is linked to that alone.

type Row = Record<string, any>;
type Links = { leadId?: string | null; opportunityId?: string | null };

/** For each pair of links: is it about a lead whose phone and email this person may not have? */
export async function aboutClosedLead(user: LinkReader, links: readonly Links[]): Promise<boolean[]> {
  const leads = await leadsOf(user, links);
  const open = await contactLeadIds(user, leads);
  return leads.map((lead) => !!lead && !open.has(lead));
}

async function leadsOf(user: LinkReader, links: readonly Links[]): Promise<Array<string | null>> {
  const dealIds = [...new Set(links.filter((link) => !link.leadId && link.opportunityId).map((link) => String(link.opportunityId)))];
  const deals = dealIds.length
    ? await query<{ id: string; leadId: string | null }>(`select id, "leadId" from "Opportunity" where id = any($1::text[]) and "tenantId" is not distinct from $2`, [dealIds, user.tenantId ?? null])
    : [];
  const leadOfDeal = new Map((deals ?? []).map((deal) => [deal.id, deal.leadId]));
  return links.map((link) => link.leadId || (link.opportunityId ? leadOfDeal.get(String(link.opportunityId)) : null) || null);
}

/**
 * One saved change of an activity (`before`, `after` or `diff`), without the call's number lines and without the
 * lead's own name, number and address, which the entry of its creation holds.
 */
function changeWithoutNumbers<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { lead: _lead, ...copy }: Row = value;
  if (copy.opportunity && typeof copy.opportunity === "object") copy.opportunity = changeWithoutNumbers(copy.opportunity);
  if (typeof copy.notes === "string") copy.notes = stripCallNumberLines(copy.notes);
  else if (copy.notes && typeof copy.notes === "object") copy.notes = Object.fromEntries(Object.entries(copy.notes).map(([side, text]) => [side, typeof text === "string" ? stripCallNumberLines(text) : text]));
  if (copy.fields && typeof copy.fields === "object") copy.fields = changeWithoutNumbers(copy.fields);
  return copy as T;
}
/** The same change with its number lines, without the lead's own details: for someone who has the number from an opportunity. */
function changeWithoutLead<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { lead: _lead, ...copy }: Row = value;
  if (copy.opportunity && typeof copy.opportunity === "object") copy.opportunity = changeWithoutLead(copy.opportunity);
  if (copy.fields && typeof copy.fields === "object") copy.fields = changeWithoutLead(copy.fields);
  return copy as T;
}
const savedWithoutLead = <T extends Row>(row: T): T => ({ ...row, before: changeWithoutLead(row.before), after: changeWithoutLead(row.after), diff: changeWithoutLead(row.diff) });
const savedWithoutNumbers = <T extends Row>(row: T): T => ({ ...row, before: changeWithoutNumbers(row.before), after: changeWithoutNumbers(row.after), diff: changeWithoutNumbers(row.diff) });
// The entry of a call itself, in the caller's own list of what they did.
const callChangeWithoutNumbers = <T>(value: T): T => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { fromNumber: _from, toNumber: _to, ...copy }: Row = value;
  return copy as T;
};
const savedCallWithoutNumbers = <T extends Row>(row: T): T => ({ ...row, before: callChangeWithoutNumbers(row.before), after: callChangeWithoutNumbers(row.after), diff: callChangeWithoutNumbers(row.diff) });
const activityWithoutNumbers = <T extends Row>(row: T): T => ({
  ...row,
  ...("notes" in row ? { notes: stripCallNumberLines(row.notes) } : {}),
  ...(Array.isArray(row.auditEvents) ? { auditEvents: row.auditEvents.map(savedWithoutNumbers) } : {}),
});

// Only rows with such a line in them are asked about.
const hasNumbers = (row: Row, without: Row) => JSON.stringify(row) !== JSON.stringify(without);

/** Activities (`leadId`, `opportunityId`, `notes`, perhaps `auditEvents`) without the numbers of closed leads. */
export async function withoutClosedNumbers<T extends Row>(user: LinkReader, activities: T[]): Promise<T[]> {
  const without = new Map(activities.map((row) => [row, row ? activityWithoutNumbers(row) : row] as const).filter(([row, clean]) => row && hasNumbers({ notes: row.notes, auditEvents: row.auditEvents }, { notes: clean.notes, auditEvents: clean.auditEvents })));
  if (!without.size) return activities;
  const asked = [...without.keys()];
  const leads = await leadsOf(user, asked);
  const [contacts, open] = await Promise.all([contactLeadIds(user, leads), openRecordIds(user, "LEAD", leads)]);
  const shown = new Map(asked.map((row, index) => {
    const lead = leads[index];
    if (!lead || open.has(lead)) return [row, row] as const;
    return [row, !contacts.has(lead) ? without.get(row)! : Array.isArray(row.auditEvents) ? { ...row, auditEvents: row.auditEvents.map(savedWithoutLead) } : row] as const;
  }));
  return activities.map((row) => shown.get(row) ?? row);
}

/** Rows of the audit log, without the numbers of closed leads in the saved changes of an activity or a call. */
export async function historyWithoutClosedNumbers<T extends Row>(user: LinkReader, rows: T[]): Promise<T[]> {
  const kind = (row: T) => String(row.entityType ?? "").toUpperCase();
  const without = new Map(rows.filter((row) => kind(row) === "ACTIVITY" || kind(row) === "TELEPHONY_CALL_LOG").map((row) => [row, kind(row) === "ACTIVITY" ? savedWithoutNumbers(row) : savedCallWithoutNumbers(row)] as const)
    .filter(([row, clean]) => hasNumbers({ a: row.before, b: row.after, c: row.diff }, { a: clean.before, b: clean.after, c: clean.diff })));
  if (!without.size) return rows;
  const ids = [...new Set([...without.keys()].map((row) => String(row.entityId)))];
  const now = new Map((await query<Links & { id: string }>(`select id, "leadId", "opportunityId" from "Activity" where id = any($1::text[]) and "tenantId" is not distinct from $2`, [ids, user.tenantId ?? null]) ?? []).map((row) => [row.id, row]));
  // The links it has now, and those it had then: a call moved to another lead is still about the first one's number.
  const asked = [...without.keys()].flatMap((row) => [now.get(String(row.entityId)), row.before, row.after].filter((link) => link && typeof link === "object" && (link.leadId || link.opportunityId)).map((link) => ({ row, link: link as Links })));
  const leads = await leadsOf(user, asked.map(({ link }) => link));
  const [contacts, open] = await Promise.all([contactLeadIds(user, leads), openRecordIds(user, "LEAD", leads)]);
  const of = (known: Set<string>) => new Set(asked.filter((_, index) => leads[index] && !known.has(leads[index]!)).map(({ row }) => row));
  const [noNumber, noLead] = [of(contacts), of(open)];
  return noLead.size ? rows.map((row) => (noNumber.has(row) ? without.get(row)! : noLead.has(row) && kind(row) === "ACTIVITY" ? savedWithoutLead(row) : row)) : rows;
}

// The same lines in SQL (stripCallNumberLines). No question mark: the filter builder puts values there.
const NUMBER_LINES_SQL = "^[[:space:]]*(From|To):[[:space:]]*[+]{0,1}[0-9[:space:]().-]{6,}$";

/**
 * An activity's notes as this person may search them: a search or filter for a number would otherwise confirm
 * whose it is. `column` is the notes in the query, `ref` the activity's table. Adds to `values` only for
 * someone who can't open every lead, and the answer must then be used in the query.
 */
export function searchableNotesSql(user: LinkReader, values: unknown[], column: string, ref = '"Activity"'): string {
  const mayHave = contactLeadSql(user, values, "number_lead");
  if (!mayHave) return column;
  const lead = `coalesce(${ref}."leadId", (select number_deal."leadId" from "Opportunity" number_deal where number_deal.id = ${ref}."opportunityId"))`;
  return `(case when ${lead} is null or exists (select 1 from "Lead" number_lead where number_lead.id = ${lead} and ${mayHave}) then ${column} else regexp_replace(${column}, '${NUMBER_LINES_SQL}', '', 'gn') end)`;
}
