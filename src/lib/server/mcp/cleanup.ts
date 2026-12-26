import { appBaseUrlString } from "@/lib/app-url";
import { formFieldType } from "@/lib/custom-field-types";
import { query } from "@/lib/db/query";
import { UnsupportedFilterError } from "@/lib/query-filters";
import { listLeadsForTenant } from "@/lib/server/crm";
import { listDedupeMatchesForTenant } from "@/lib/server/dedupe";
import type { McpCaller } from "@/lib/server/mcp/access";
import { closedCustomFields } from "@/lib/server/mcp/open-fields";
import { readCustomFields } from "@/lib/server/mcp/reference";
import { openRecordIds } from "@/lib/server/open-links";
import { isFieldHidden } from "@/lib/server/record-privacy";

// What needs tidying up, for AI apps: only reading. The CRM's duplicate scan writes its findings and goes
// through every record, so it is never started from here; this reads what the last one found.

type User = McpCaller["user"];

export const duplicatesUrl = () => `${appBaseUrlString()}/dashboard/settings/data/duplicates?tab=review`;
/** The CRM's own list ends here too (dedupe-postgres.ts). */
export const MOST_MATCHES = 200;

export type Duplicate = { reason: string; foundAt: string; records: Array<{ id: string; name: string | null; createdAt: string }> };

/** The likely duplicates that wait for review, as far as this account can open at least two of the records. */
export async function readDuplicates(reader: User, type: "LEAD" | "OPPORTUNITY"): Promise<{ duplicates: Duplicate[]; complete: boolean }> {
  const matches: Array<Record<string, any>> = await listDedupeMatchesForTenant(reader as never, type, "PENDING");
  const ids = [...new Set(matches.flatMap((match) => match.recordIds as string[]))];
  // A record merged in the meantime is still named by its older matches.
  const current = ids.length ? (await query<{ id: string }>(`select id from "${type === "LEAD" ? "Lead" : "Opportunity"}" where "tenantId" = $1 and id = any($2::text[]) and "mergedIntoId" is null`, [reader.tenantId, ids])).map((row) => row.id) : [];
  const open = await openRecordIds(reader as never, type, current);
  const mayCompare = (field: string) => !isFieldHidden(reader as never, "leads", field);
  const reasons: Record<string, string> = {
    // Which of the two it is would say something about a field this account doesn't see.
    EXACT_EMAIL: mayCompare("email") && mayCompare("phone") ? "Same email" : "Same contact details", EXACT_PHONE: mayCompare("email") && mayCompare("phone") ? "Same phone number" : "Same contact details",
    FUZZY_NAME: "Similar name", MANUAL: "Picked by a person",
  };
  return {
    complete: matches.length < MOST_MATCHES,
    duplicates: matches.map((match) => ({
      reason: reasons[match.matchedRuleType] ?? "Matched by a duplicate rule", foundAt: match.createdAt,
      records: (match.records as Array<Record<string, any>>).filter((record) => open.has(record.id)).map((record) => ({ id: record.id, name: (type === "LEAD" ? record.name : record.title) ?? null, createdAt: record.createdAt })),
    })).filter((match) => match.records.length > 1),
  };
}

export type LeadField = { field: string; label: string };
const STANDARD: readonly LeadField[] = [
  { field: "source", label: "Source" }, { field: "ownerId", label: "Owner" }, { field: "company", label: "Company" }, { field: "phone", label: "Phone" }, { field: "email", label: "Email" },
];
const MOST_FIELDS = 15;

/** The lead fields that can be checked for being empty: only those this account sees. Yes/no fields are never "missing". */
export async function checkableLeadFields(caller: McpCaller, reader: User): Promise<LeadField[]> {
  const own = (await readCustomFields(reader, "LEAD", null)).filter((field) => formFieldType(field.type) !== "BOOLEAN");
  const closed = await closedCustomFields(caller, own.map((field) => field.key));
  return [
    ...STANDARD.filter(({ field }) => !isFieldHidden(reader as never, "leads", field)),
    ...own.filter(({ key }) => !closed.has(key) && !isFieldHidden(reader as never, "leads", key)).map(({ key, label }) => ({ field: `customFields.${key}`, label })),
  ];
}

const empty = (fields: readonly LeadField[]) => (fields.length ? [{ logic: "OR", conditions: fields.map(({ field }) => ({ field, operator: "is_empty" })) }] : []) as any;

async function countLeads(reader: User, fields: readonly LeadField[]): Promise<number> {
  return (await listLeadsForTenant(reader as never, 1, 1, empty(fields), { strictFilters: true })).meta.total;
}

/** How many leads miss each field, and with `asked` one page of the leads that miss any of those. */
export async function readIncompleteLeads(caller: McpCaller, reader: User, asked: readonly string[] | undefined, page: number, limit: number) {
  const checkable = await checkableLeadFields(caller, reader);
  const wrong = asked?.find((field) => !checkable.some((entry) => entry.field === field));
  // The words for a field that doesn't exist: a hidden one reads the same.
  if (wrong) throw new UnsupportedFilterError(wrong, "is_empty");
  const fields = asked ? checkable.filter(({ field }) => asked.includes(field)) : checkable.slice(0, MOST_FIELDS);
  const missing: Array<LeadField & { leads: number }> = [];
  for (let start = 0; start < fields.length; start += 4) {
    const some = fields.slice(start, start + 4);
    const counts = await Promise.all(some.map((field) => countLeads(reader, [field])));
    missing.push(...some.map((field, index) => ({ ...field, leads: counts[index] })));
  }
  const found = asked ? await listLeadsForTenant(reader as never, page, limit, empty(fields), { strictFilters: true, sort: { id: "createdAt", desc: true } }) : null;
  return { allLeads: await countLeads(reader, []), missing, notChecked: asked ? [] : checkable.slice(MOST_FIELDS), found, fields };
}
