import { query } from "@/lib/db/query";
import { isFieldHidden } from "@/lib/field-permission-map";
import { canUseModule } from "@/lib/module-access";
import { hideContactsInText } from "@/lib/server/record-privacy";
import { addOpenLeadClause, applyRecordScopeClause, applyTaskScopeClause, recordAccessLevel } from "@/lib/server/record-scope";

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

/**
 * Of these leads, those whose name, phone and email this person may have: the ones they can open, and those of
 * an opportunity they can open, which has the student's name, phone and email as its own fields (owner
 * decisions, 27 Dec 2026). Field hiding by permission templates comes on top.
 */
export async function contactLeadIds(user: LinkReader, ids: ReadonlyArray<string | null | undefined>): Promise<Set<string>> {
  return (await leadAccess(user, ids)).contacts;
}

async function leadAccess(user: LinkReader, ids: ReadonlyArray<string | null | undefined>): Promise<{ open: Set<string>; contacts: Set<string> }> {
  const open = await openRecordIds(user, "LEAD", ids);
  const left = [...new Set(ids.filter((id): id is string => typeof id === "string" && id !== "" && !open.has(id)))];
  if (!left.length || !user.tenantId || !canUseModule(user, "opportunities", "read")) return { open, contacts: open };
  const values: unknown[] = [left, user.tenantId];
  const clauses = ['"leadId" = any($1::text[])', '"tenantId" = $2', '"deletedAt" is null', '"mergedIntoId" is null'];
  applyRecordScopeClause(clauses, values, user, "OPPORTUNITY", 2);
  const contacts = new Set(open);
  for (const row of await query<{ leadId: string }>(`select distinct "leadId" from "Opportunity" where ${clauses.join(" and ")}`, values)) contacts.add(row.leadId);
  return { open, contacts };
}

/**
 * The names of those of these leads that this person can't open but knows from an opportunity of theirs. Shown
 * without a link: the lead's page stays closed.
 */
export async function contactLeadNames(user: LinkReader, ids: ReadonlyArray<string | null | undefined>): Promise<Map<string, string>> {
  if (isFieldHidden(user as never, "leads", "name")) return new Map();
  const { open, contacts } = await leadAccess(user, ids);
  const asked = [...contacts].filter((id) => !open.has(id));
  if (!asked.length) return new Map();
  const rows = await query<{ id: string; name: string | null }>('select id, name from "Lead" where "tenantId" = $1 and id = any($2::text[]) and "deletedAt" is null', [user.tenantId, asked]);
  return new Map(rows.flatMap((row) => (row.name?.trim() ? [[row.id, hideContactsInText(user as never, row.name)] as const] : [])));
}

/**
 * contactLeadIds as a condition on the lead `alias` of a query, or null for someone who may have them all. Adds to
 * `values`, so the answer must then be used in the query.
 */
export function contactLeadSql(user: LinkReader, values: unknown[], alias: string): string | null {
  if (canUseModule(user, "leads", "read") && recordAccessLevel(user) === "ALL") return null;
  const open: string[] = [];
  addOpenLeadClause(open, values, user, alias);
  if (!open.length) return null;
  const deal = [`open_deal."leadId" = ${alias}.id`, 'open_deal."deletedAt" is null', 'open_deal."mergedIntoId" is null'];
  if (!canUseModule(user, "opportunities", "read")) deal.push("false");
  else {
    let tenantIdParam: number | null = null;
    if (user.tenantId && recordAccessLevel(user) !== "ALL") { values.push(user.tenantId); tenantIdParam = values.length; }
    applyRecordScopeClause(deal, values, user, "OPPORTUNITY", tenantIdParam, "open_deal");
  }
  return `((${open.join(" and ")}) or exists (select 1 from "Opportunity" open_deal where ${deal.join(" and ")}))`;
}

/** Of these tasks, the ones this person can open: those a task waits for, or its parent. */
export async function openTaskIds(user: LinkReader, ids: ReadonlyArray<string | null | undefined>): Promise<Set<string>> {
  const asked = [...new Set(ids.filter((id): id is string => typeof id === "string" && id !== ""))];
  if (!asked.length || !user.tenantId) return new Set();
  const values: unknown[] = [user.tenantId, asked];
  const clauses = ['"tenantId" = $1', "id = any($2::text[])"];
  const before = clauses.length;
  applyTaskScopeClause(clauses, values, user, 1);
  if (clauses.length === before) return new Set(asked);
  return new Set((await query<{ id: string }>(`select id from "Task" where ${clauses.join(" and ")}`, values)).map((row) => row.id));
}

/** `leadName` of a closed lead: its name, for someone who has an opportunity of that lead. */
type ClosedLinks = { leadClosed?: true; opportunityClosed?: true; leadName?: string | null };

// "Call" on an activity or task of an opportunity whose lead is closed: the opportunity has the number.
const callable = (row: Row, opportunityClosed: boolean) => (!opportunityClosed && row.opportunity && row.lead?.canBeCalled ? { opportunity: { ...row.opportunity, canBeCalled: true } } : {});

/**
 * Rows with `leadId` / `opportunityId` and the linked records as `lead` / `opportunity`: those this person
 * can't open are emptied and marked `leadClosed` / `opportunityClosed`. An activity a task is linked to goes
 * with them: its notes are about that record. The name of a closed lead stays as `leadName` where they have an
 * opportunity of it.
 */
export async function closeLinkedRecords<T extends Row>(user: LinkReader, rows: readonly T[]): Promise<Array<T & ClosedLinks>> {
  const [{ open: leads, contacts }, opportunities] = await Promise.all([
    leadAccess(user, rows.map((row) => row.leadId)),
    openRecordIds(user, "OPPORTUNITY", rows.map((row) => row.opportunityId)),
  ]);
  const nameHidden = isFieldHidden(user as never, "leads", "name");
  const named = (row: Row) => (!nameHidden && contacts.has(row.leadId) && row.lead?.name ? { leadName: hideContactsInText(user as never, String(row.lead.name)) } : {});
  return rows.map((row) => {
    const leadClosed = !!row.leadId && !leads.has(row.leadId);
    const opportunityClosed = !!row.opportunityId && !opportunities.has(row.opportunityId);
    if (!leadClosed && !opportunityClosed) return row;
    return {
      ...row,
      ...(leadClosed ? { lead: null, leadClosed: true as const, ...named(row), ...callable(row, opportunityClosed) } : {}),
      ...(opportunityClosed ? { opportunity: null, opportunityClosed: true as const } : {}),
      ...("activity" in row ? { activity: null } : {}),
    };
  });
}

/**
 * The same for flat rows: `columns` are the row's own columns that show the linked record. `lead` are those with
 * the lead's name, which stay where the person has an opportunity of that lead; `leadLink` always go. The caller
 * masks names by the field rules.
 */
export async function closeLinkedColumns<T extends Row>(user: LinkReader, rows: readonly T[], columns: { lead?: readonly string[]; leadLink?: readonly string[]; opportunity?: readonly string[] }): Promise<Array<T & ClosedLinks>> {
  const id = (value: unknown) => (value ? String(value) : null);
  const [{ open: leads, contacts }, opportunities] = await Promise.all([
    leadAccess(user, rows.map((row) => id(row.leadId))),
    openRecordIds(user, "OPPORTUNITY", rows.map((row) => id(row.opportunityId))),
  ]);
  return rows.map((row) => {
    const leadClosed = !!row.leadId && !leads.has(String(row.leadId));
    const opportunityClosed = !!row.opportunityId && !opportunities.has(String(row.opportunityId));
    if (!leadClosed && !opportunityClosed) return row;
    const emptied = [...(leadClosed ? columns.leadLink ?? [] : []), ...(leadClosed && !contacts.has(String(row.leadId)) ? columns.lead ?? [] : []), ...(opportunityClosed ? columns.opportunity ?? [] : [])];
    return {
      ...row,
      ...Object.fromEntries(emptied.map((column) => [column, null])),
      ...(leadClosed ? { leadClosed: true as const } : {}),
      ...(opportunityClosed ? { opportunityClosed: true as const } : {}),
    };
  });
}

/**
 * Calls to a lead this person can't open, without the number that was dialled, unless it is also the number of an
 * opportunity they can open (contactLeadIds). Someone who called in keeps theirs, to be called back (owner
 * decision, 27 Dec 2026).
 */
export async function closeDialledNumbers<T extends Row>(user: LinkReader, rows: readonly T[]): Promise<T[]> {
  const dialled = (row: T) => !!row.leadId && String(row.direction ?? "").toUpperCase() === "OUTBOUND";
  const open = await contactLeadIds(user, rows.filter(dialled).map((row) => String(row.leadId)));
  return rows.map((row) => (dialled(row) && !open.has(String(row.leadId)) ? { ...row, fromNumber: null, toNumber: null, numbersHidden: true } : row));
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

/** The name of a joined lead in a query, null where this person may not have it (contactLeadIds). Adds to `values`. */
export function leadNameSql(user: LinkReader, values: unknown[], alias: string): string {
  const mayHave = contactLeadSql(user, values, alias);
  return mayHave ? `case when ${mayHave} then ${alias}.name end` : `${alias}.name`;
}
