import { canUseModule } from "@/lib/module-access";
import type { RequestRecord } from "@/lib/mcp/request-view";
import { listLeadsForTenant, listOpportunitiesForTenantByType } from "@/lib/server/crm";
import { formatTenantDate, getTenantTimeZone } from "@/lib/server/date-format";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import type { McpCaller } from "@/lib/server/mcp/access";
import { recordLink } from "@/mcp/links";
import { ToolError } from "@/mcp/types";

// The records of an AI request, always read as one person: what they can't open isn't there, and a field
// hidden from them is missing.

type User = McpCaller["user"];
type Row = Record<string, any>;
export type RequestRecordType = "lead" | "opportunity";
export const MAX_REQUEST_RECORDS = 100;

export const manyOf = (type: RequestRecordType, count: number) => `${count.toLocaleString("en-IN")} ${type === "lead" ? (count === 1 ? "lead" : "leads") : count === 1 ? "opportunity" : "opportunities"}`;

/** The role's level for this kind of record, which the CRM checks by web address. */
export async function assertMayChangeRecords(user: User, type: RequestRecordType, need: "read" | "write" = "write") {
  if (type === "opportunity") await assertFeatureEnabled(user.tenantId, "opportunityEnabled");
  if (!canUseModule(user as any, type === "lead" ? "leads" : "opportunities", need)) throw new Error("FORBIDDEN");
}

export async function recordsById(user: User, type: RequestRecordType, ids: readonly string[]): Promise<Map<string, Row>> {
  const filters = [{ logic: "AND" as const, conditions: [{ field: "id", operator: "in", value: [...ids] }] }] as any;
  const found = type === "lead"
    ? await listLeadsForTenant(user as any, 1, ids.length, filters, { strictFilters: true })
    : await listOpportunitiesForTenantByType(user as any, ids.length, null, filters, 1, { strictFilters: true });
  return new Map(found.data.map((row: Row) => [row.id, row]));
}

/** Every one of them has to be there for this account; otherwise nothing is prepared. */
export async function requireRecords(user: User, type: RequestRecordType, ids: readonly string[]) {
  const rows = await recordsById(user, type, ids);
  const missing = ids.filter((id) => !rows.has(id));
  if (missing.length) throw new ToolError(`Nothing was prepared: ${manyOf(type, missing.length)} not found, or this account can't open them (${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}).`);
  return rows;
}

export const recordName = (type: RequestRecordType, row: Row) => String((type === "lead" ? row.name : row.title) || (type === "lead" ? "Unnamed lead" : "Untitled opportunity"));

/**
 * The request's records for the person looking. `line` says what happens to each. An agent's request can
 * hold records its confirmer may not open: nobody confirms what they can't see, so that blocks it.
 */
export async function requestRecords(people: { viewer: User; actor: User }, type: RequestRecordType, ids: readonly string[], line: (row: Row, id: string) => Partial<RequestRecord>) {
  const seen = await recordsById(people.viewer, type, ids);
  const missing = ids.filter((id) => !seen.has(id));
  const hiddenFromViewer = people.viewer.id !== people.actor.id && missing.length > 0 && (await recordsById(people.actor, type, missing)).size > 0;
  const records: RequestRecord[] = ids.map((id) => {
    const row = seen.get(id);
    if (!row) return { id, name: `A ${type} you can't open`, href: null, note: "Deleted, merged, or no longer yours: it is left out" };
    return { id, name: recordName(type, row), href: recordLink(type, id), ...line(row, id) };
  });
  const present = ids.filter((id) => seen.has(id));
  return {
    records, present,
    changed: records.filter((record) => record.changed).length,
    blocked: hiddenFromViewer ? "Some of these records aren't open to you, so you can't confirm this. Ask a workspace admin to choose another person for this agent." : present.length ? null : `None of the ${type === "lead" ? "leads" : "opportunities"} can be opened any more.`,
  };
}

export const changedNote = (type: RequestRecordType, count: number) => `${manyOf(type, count)} changed after this was prepared. Check the values shown before you confirm.`;

/** A stored value in words. */
export async function shownValue(user: User, value: unknown): Promise<string> {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length)) return "Empty";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.map(String).join(", ");
  if (value instanceof Date || (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value))) return formatTenantDate(value, await getTenantTimeZone(user.tenantId));
  return String(value);
}
