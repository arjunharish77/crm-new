import { query } from "@/lib/db/query";
import { canUseModule } from "@/lib/module-access";
import { stripCallNumberLines } from "@/lib/server/field-permissions";
import { openRecordIds, type LinkReader } from "@/lib/server/open-links";
import { addOpenLeadClause, recordAccessLevel } from "@/lib/server/record-scope";

// The phone number of a lead its reader can't open (security review, 27 Dec 2026). An activity about a call
// says "From: +91…" and "To: +91…" in its notes. Its reader may have it through their own opportunity on a
// colleague's lead, or through a role without the Leads module: the number then stays closed, as the lead's
// name does (open-links.ts). The one place for it: an activity's notes, its saved changes, and searches.
// The lead is the activity's own, or its opportunity's when the activity is linked to that alone.

type Row = Record<string, any>;
type Links = { leadId?: string | null; opportunityId?: string | null };

/** For each pair of links: is it about a lead this person can't open? */
export async function aboutClosedLead(user: LinkReader, links: readonly Links[]): Promise<boolean[]> {
  const dealIds = [...new Set(links.filter((link) => !link.leadId && link.opportunityId).map((link) => String(link.opportunityId)))];
  const deals = dealIds.length
    ? await query<{ id: string; leadId: string | null }>(`select id, "leadId" from "Opportunity" where id = any($1::text[]) and "tenantId" is not distinct from $2`, [dealIds, user.tenantId ?? null])
    : [];
  const leadOfDeal = new Map((deals ?? []).map((deal) => [deal.id, deal.leadId]));
  const leads = links.map((link) => link.leadId || (link.opportunityId ? leadOfDeal.get(String(link.opportunityId)) : null) || null);
  const open = await openRecordIds(user, "LEAD", leads);
  return leads.map((lead) => !!lead && !open.has(lead));
}

/** One saved change of an activity (`before`, `after` or `diff`), without the call's number lines. */
function changeWithoutNumbers<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const copy: Row = { ...value };
  if (typeof copy.notes === "string") copy.notes = stripCallNumberLines(copy.notes);
  else if (copy.notes && typeof copy.notes === "object") copy.notes = Object.fromEntries(Object.entries(copy.notes).map(([side, text]) => [side, typeof text === "string" ? stripCallNumberLines(text) : text]));
  if (copy.fields && typeof copy.fields === "object") copy.fields = changeWithoutNumbers(copy.fields);
  return copy as T;
}
const savedWithoutNumbers = <T extends Row>(row: T): T => ({ ...row, before: changeWithoutNumbers(row.before), after: changeWithoutNumbers(row.after), diff: changeWithoutNumbers(row.diff) });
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
  const closed = await aboutClosedLead(user, asked);
  const hide = new Set(asked.filter((_, index) => closed[index]));
  return hide.size ? activities.map((row) => (hide.has(row) ? without.get(row)! : row)) : activities;
}

/** Rows of the audit log, without the numbers of closed leads in an activity's saved changes. */
export async function historyWithoutClosedNumbers<T extends Row>(user: LinkReader, rows: T[]): Promise<T[]> {
  const without = new Map(rows.filter((row) => String(row.entityType ?? "").toUpperCase() === "ACTIVITY").map((row) => [row, savedWithoutNumbers(row)] as const)
    .filter(([row, clean]) => hasNumbers({ a: row.before, b: row.after, c: row.diff }, { a: clean.before, b: clean.after, c: clean.diff })));
  if (!without.size) return rows;
  const ids = [...new Set([...without.keys()].map((row) => String(row.entityId)))];
  const now = new Map((await query<Links & { id: string }>(`select id, "leadId", "opportunityId" from "Activity" where id = any($1::text[]) and "tenantId" is not distinct from $2`, [ids, user.tenantId ?? null]) ?? []).map((row) => [row.id, row]));
  // The links it has now, and those it had then: a call moved to another lead is still about the first one's number.
  const asked = [...without.keys()].flatMap((row) => [now.get(String(row.entityId)), row.before, row.after].filter((link) => link && typeof link === "object" && (link.leadId || link.opportunityId)).map((link) => ({ row, link: link as Links })));
  const closed = await aboutClosedLead(user, asked.map(({ link }) => link));
  const hide = new Set(asked.filter((_, index) => closed[index]).map(({ row }) => row));
  return hide.size ? rows.map((row) => (hide.has(row) ? without.get(row)! : row)) : rows;
}

// The same lines in SQL (stripCallNumberLines). No question mark: the filter builder puts values there.
const NUMBER_LINES_SQL = "^[[:space:]]*(From|To):[[:space:]]*[+]{0,1}[0-9[:space:]().-]{6,}$";

/**
 * An activity's notes as this person may search them: a search or filter for a number would otherwise confirm
 * whose it is. `column` is the notes in the query, `ref` the activity's table. Adds to `values` only for
 * someone who can't open every lead, and the answer must then be used in the query.
 */
export function searchableNotesSql(user: LinkReader, values: unknown[], column: string, ref = '"Activity"'): string {
  if (canUseModule(user, "leads", "read") && recordAccessLevel(user) === "ALL") return column;
  const clauses: string[] = [];
  addOpenLeadClause(clauses, values, user, "number_lead");
  const lead = `coalesce(${ref}."leadId", (select number_deal."leadId" from "Opportunity" number_deal where number_deal.id = ${ref}."opportunityId"))`;
  return `(case when ${lead} is null or exists (select 1 from "Lead" number_lead where number_lead.id = ${lead}${clauses.map((clause) => ` and ${clause}`).join("")}) then ${column} else regexp_replace(${column}, '${NUMBER_LINES_SQL}', '', 'gn') end)`;
}
