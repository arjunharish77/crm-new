import { queryOne } from "@/lib/db/query";
import { buildLeadWhere } from "@/lib/repositories/leads-postgres";
import { buildWhere as buildOpportunityWhere } from "@/lib/repositories/opportunities-postgres";
import { canUseModule } from "@/lib/module-access";
import { orReportsClause, recordAccessLevel } from "@/lib/server/record-scope";
import { reportsTo } from "@/lib/server/reporting-line";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";

// Who can open a case (owner decision, 23 Dec 2026): its owner, the members of its queue, people
// who can open the linked lead, and admins. Nobody else -- so a case with no owner, no queue and
// no lead is for admins only. This is the one place that says so: the case list and record, every
// /api/cases/[id]/* route, attachment downloads and the case reports use it.
//
// The linked lead follows the lead list's own rules (own / team / all records, shares, permission
// templates). Merging leads leaves a case linked to the merged-away lead, so the lead it was
// merged into counts too.
//
// This is a check for people. Work no person started (inbound email, automations, the worker,
// SLA sweeps, the public survey) calls the case repository directly and doesn't pass through here.

export type CaseAccessUser = {
  id: string;
  tenantId: string | null;
  teamId?: string | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: Array<{ permissions?: any }> | null;
  recordScopeActorId?: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
};

/** The same answer for "doesn't exist" and "not yours", like a lead. */
export const CASE_NOT_FOUND_MESSAGE = "This case doesn't exist, or you don't have access to it.";

export function canOpenEveryCase(user: CaseAccessUser): boolean {
  if (user.isPlatformAdmin || user.isTenantAdmin) return true;
  return isTenantAdminPermissions(user.role && typeof user.role === "object" ? user.role.permissions : null);
}

// The column holds a lead this person can open, or one that was merged into such a lead. Null
// when their role or permission template closes the Leads module.
function linkedLeadClause(values: unknown[], user: CaseAccessUser, tenantIdParam: number, column: string): string | null {
  if (!canUseModule(user, "leads", "read")) return null;
  if (recordAccessLevel(user) === "ALL") return `${column} is not null`;
  const lead = buildLeadWhere(user as any, null);
  const offset = values.length;
  values.push(...lead.values);
  const leadWhere = lead.sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + offset}`);
  return `${column} in (
    with recursive visible_lead(id) as (
      select id from "Lead" ${leadWhere}
      union
      select merged.id from "Lead" merged join visible_lead on merged."mergedIntoId" = visible_lead.id where merged."tenantId" = $${tenantIdParam}
    ) select id from visible_lead)`;
}

/**
 * Adds the case scope to a WHERE-clause builder (same shape as applyRecordScopeClause): call it
 * after the tenant clause, with that clause's $-index. `alias` qualifies the "Case" columns.
 */
export function applyCaseScopeClause(clauses: string[], values: unknown[], user: CaseAccessUser, tenantIdParam: number, alias?: string) {
  if (canOpenEveryCase(user)) return;
  const col = (name: string) => (alias ? `${alias}."${name}"` : `"${name}"`);
  values.push(user.recordScopeActorId ?? user.id);
  const userParam = values.length;
  const ways = [
    `${col("ownerId")} = $${userParam}${orReportsClause(user, col("ownerId"), userParam, tenantIdParam)}`,
    `${col("queueId")} in (select member."queueId" from "CaseQueueMembership" member where member."tenantId" = $${tenantIdParam} and member."userId" = $${userParam})`,
  ];
  const lead = linkedLeadClause(values, user, tenantIdParam, col("relatedLeadId"));
  if (lead) ways.push(lead);
  clauses.push(`(${ways.join(" or ")})`);
}

/**
 * Keeps the rows linked to one lead or opportunity, or to a record merged into it: `column` is the
 * link, e.g. a."leadId". A record this person can't open matches nothing, even when some of the
 * rows linked to it are theirs. Goes with the module's own scope, never instead of it.
 */
export function applyLinkedRecordClause(clauses: string[], values: unknown[], user: CaseAccessUser, tenantIdParam: number, record: "LEAD" | "OPPORTUNITY", recordId: string, column: string) {
  const isLead = record === "LEAD";
  if (!canUseModule(user, isLead ? "leads" : "opportunities", "read")) {
    clauses.push("false");
    return;
  }
  const table = isLead ? '"Lead"' : '"Opportunity"';
  const open = isLead ? buildLeadWhere(user as any, null) : buildOpportunityWhere(user as any, null);
  const offset = values.length;
  values.push(...open.values, recordId);
  const openWhere = open.sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + offset}`);
  clauses.push(`${column} in (
    with recursive family(id) as (
      select id from ${table} ${openWhere} and id = $${values.length}
      union
      select merged.id from ${table} merged join family on merged."mergedIntoId" = family.id where merged."tenantId" = $${tenantIdParam}
    ) select id from family)`);
}

/** The cases of one lead or opportunity. Unqualified "Case" columns. */
export function applyCaseRecordClause(clauses: string[], values: unknown[], user: CaseAccessUser, tenantIdParam: number, record: "LEAD" | "OPPORTUNITY", recordId: string) {
  applyLinkedRecordClause(clauses, values, user, tenantIdParam, record, recordId, record === "LEAD" ? '"relatedLeadId"' : '"relatedOpportunityId"');
}

/** `where "tenantId" = $1 and (<who can open it>)`: placeholders from $1, unqualified columns, the shape buildLeadWhere returns. */
export function buildCaseWhere(user: CaseAccessUser): { sql: string; values: unknown[] } {
  if (!user.tenantId) return { sql: "where false", values: [] };
  const clauses = ['"tenantId" = $1'];
  const values: unknown[] = [user.tenantId];
  applyCaseScopeClause(clauses, values, user, 1);
  return { sql: `where ${clauses.join(" and ")}`, values };
}

export async function canOpenCase(user: CaseAccessUser, caseId: string): Promise<boolean> {
  const where = buildCaseWhere(user);
  return !!(await queryOne<{ id: string }>(`select id from "Case" ${where.sql} and id = $${where.values.length + 1} limit 1`, [...where.values, caseId]));
}

/** For the routes that read or change one case: throws CASE_NOT_FOUND (answered as a 404) when it's missing or not theirs. */
export async function assertCaseOpenable(user: CaseAccessUser, caseId: string) {
  if (!(await canOpenCase(user, caseId))) throw new Error("CASE_NOT_FOUND");
}

export type CaseAccessReasons = { admin: boolean; owner: boolean; manager: boolean; queue: boolean; lead: boolean };

/** Why this person can open this case, so the page can warn before a change that would hide it from them. */
export async function caseAccessReasons(
  user: CaseAccessUser,
  record: { ownerId?: string | null; queueId?: string | null; relatedLeadId?: string | null },
): Promise<CaseAccessReasons> {
  const actor = user.recordScopeActorId ?? user.id;
  const reasons: CaseAccessReasons = { admin: canOpenEveryCase(user), owner: !!record.ownerId && record.ownerId === actor, manager: false, queue: false, lead: false };
  if (!user.tenantId) return reasons;
  if (!reasons.owner) reasons.manager = await reportsTo(user, record.ownerId);
  if (record.queueId) {
    reasons.queue = !!(await queryOne('select id from "CaseQueueMembership" where "tenantId" = $1 and "queueId" = $2 and "userId" = $3 limit 1', [user.tenantId, record.queueId, actor]));
  }
  if (record.relatedLeadId) {
    const values: unknown[] = [user.tenantId, record.relatedLeadId];
    const clause = linkedLeadClause(values, user, 1, "linked.id");
    if (clause) reasons.lead = !!(await queryOne(`select linked.id from "Lead" linked where linked."tenantId" = $1 and linked.id = $2 and ${clause} limit 1`, values));
  }
  return reasons;
}

/** The lead a case is about today: the linked lead, or the one it was merged into. Null when this person can't open it. */
export async function openableLinkedLead(user: CaseAccessUser, relatedLeadId: string | null | undefined): Promise<{ id: string } | null> {
  if (!relatedLeadId || !user.tenantId || !canUseModule(user, "leads", "read")) return null;
  const lead = buildLeadWhere(user as any, null);
  const leadParam = lead.values.length + 1;
  const tenantParam = leadParam + 1;
  return queryOne<{ id: string }>(
    `with recursive chain(id, "nextId") as (
       select l.id, l."mergedIntoId" from "Lead" l where l."tenantId" = $${tenantParam} and l.id = $${leadParam}
       union
       select l.id, l."mergedIntoId" from "Lead" l join chain on l.id = chain."nextId" where l."tenantId" = $${tenantParam}
     ) select id from "Lead" ${lead.sql} and id in (select chain.id from chain) limit 1`,
    [...lead.values, relatedLeadId, user.tenantId],
  );
}
