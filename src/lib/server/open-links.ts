import { query } from "@/lib/db/query";
import { canUseModule } from "@/lib/module-access";
import { addOpenLeadClause, applyRecordScopeClause, recordAccessLevel } from "@/lib/server/record-scope";

// A task, an activity or a call can be linked to a lead or opportunity its reader can't open: they were
// given a task on a colleague's lead, or they took a call for it. The record's name and details then stay
// closed to them, and the list says "A lead you can't open" (owner decision, 27 Dec 2026). One place for
// the question "which of these may this person open"; the answer is the same as opening the record itself.

type Row = Record<string, any>;
export type LinkReader = Parameters<typeof applyRecordScopeClause>[2] & Parameters<typeof canUseModule>[0];
type LinkedType = "LEAD" | "OPPORTUNITY";

/**
 * Of these records, the ones this person can open. For ids that are stored in this workspace's own rows: for
 * someone who sees every record they come back unasked, so an id a person sends in must also be looked up.
 */
export async function openRecordIds(user: LinkReader, type: LinkedType, ids: ReadonlyArray<string | null | undefined>): Promise<Set<string>> {
  const asked = [...new Set(ids.filter((id): id is string => typeof id === "string" && id !== ""))];
  if (!asked.length || !canUseModule(user, type === "LEAD" ? "leads" : "opportunities", "read")) return new Set();
  const values: unknown[] = [asked];
  const clauses = ["id = any($1::text[])"];
  let tenantIdParam: number | null = null;
  if (user.tenantId) {
    values.push(user.tenantId);
    tenantIdParam = values.length;
    clauses.push(`"tenantId" = $${tenantIdParam}`);
  } else clauses.push('"tenantId" is null');
  const before = clauses.length;
  applyRecordScopeClause(clauses, values, user, type, tenantIdParam);
  // Someone who sees every record: nothing to ask.
  if (clauses.length === before) return new Set(asked);
  return new Set((await query<{ id: string }>(`select id from "${type === "LEAD" ? "Lead" : "Opportunity"}" where ${clauses.join(" and ")}`, values)).map((row) => row.id));
}

/** Whether this person can open one linked record: its role level too, which the record's own functions leave to the route. */
export async function canOpenLinked(user: LinkReader, type: LinkedType, id: string | null | undefined): Promise<boolean> {
  return !!id && (await openRecordIds(user, type, [id])).has(id);
}

type ClosedLinks = { leadClosed?: true; opportunityClosed?: true };

/**
 * Rows with `leadId` / `opportunityId` and the linked records as `lead` / `opportunity`: those this person
 * can't open are emptied and marked `leadClosed` / `opportunityClosed`. An activity a task is linked to goes
 * with them: its notes are about that record.
 */
export async function closeLinkedRecords<T extends Row>(user: LinkReader, rows: readonly T[]): Promise<Array<T & ClosedLinks>> {
  const [leads, opportunities] = await Promise.all([
    openRecordIds(user, "LEAD", rows.map((row) => row.leadId)),
    openRecordIds(user, "OPPORTUNITY", rows.map((row) => row.opportunityId)),
  ]);
  return rows.map((row) => {
    const leadClosed = !!row.leadId && !leads.has(row.leadId);
    const opportunityClosed = !!row.opportunityId && !opportunities.has(row.opportunityId);
    if (!leadClosed && !opportunityClosed) return row;
    return {
      ...row,
      ...(leadClosed ? { lead: null, leadClosed: true as const } : {}),
      ...(opportunityClosed ? { opportunity: null, opportunityClosed: true as const } : {}),
      ...("activity" in row ? { activity: null } : {}),
    };
  });
}

/** The same for flat rows: `columns` are the row's own columns that show the linked record. */
export async function closeLinkedColumns<T extends Row>(user: LinkReader, rows: readonly T[], columns: { lead?: readonly string[]; opportunity?: readonly string[] }): Promise<Array<T & ClosedLinks>> {
  const id = (value: unknown) => (value ? String(value) : null);
  const [leads, opportunities] = await Promise.all([
    openRecordIds(user, "LEAD", rows.map((row) => id(row.leadId))),
    openRecordIds(user, "OPPORTUNITY", rows.map((row) => id(row.opportunityId))),
  ]);
  return rows.map((row) => {
    const leadClosed = !!row.leadId && !leads.has(String(row.leadId));
    const opportunityClosed = !!row.opportunityId && !opportunities.has(String(row.opportunityId));
    if (!leadClosed && !opportunityClosed) return row;
    const emptied = [...(leadClosed ? columns.lead ?? [] : []), ...(opportunityClosed ? columns.opportunity ?? [] : [])];
    return {
      ...row,
      ...Object.fromEntries(emptied.map((column) => [column, null])),
      ...(leadClosed ? { leadClosed: true as const } : {}),
      ...(opportunityClosed ? { opportunityClosed: true as const } : {}),
    };
  });
}

/** A linked record's column in a query, null where this person can't open the record. Adds to `values`; `alias` is the joined record. */
export function openColumnSql(user: LinkReader, values: unknown[], type: LinkedType, alias: string, column: string): string {
  const clauses: string[] = [];
  if (type === "LEAD") addOpenLeadClause(clauses, values, user, alias);
  else if (!canUseModule(user, "opportunities", "read")) clauses.push("false");
  else {
    // The scope compares with the workspace only for people who don't see every record.
    let tenantIdParam: number | null = null;
    if (user.tenantId && recordAccessLevel(user) !== "ALL") {
      values.push(user.tenantId);
      tenantIdParam = values.length;
    }
    applyRecordScopeClause(clauses, values, user, type, tenantIdParam, alias);
  }
  return clauses.length ? `case when ${clauses.join(" and ")} then ${alias}."${column}" end` : `${alias}."${column}"`;
}
