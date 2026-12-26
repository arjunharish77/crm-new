// F03 fix (WP04): Role.permissions.recordAccess has offered "OWN"/"TEAM"/"ALL" in the Roles
// settings UI (src/app/dashboard/admin/roles/role-dialog.tsx) for some time, but the repository
// layer only ever checked for "OWN" -- anything else, including an admin explicitly choosing
// "TEAM Records" ("Can see team members' data"), silently behaved exactly like "ALL" (full
// tenant-wide visibility). This is the shared, single implementation of all three levels, used
// by both leads-postgres.ts and opportunities-postgres.ts so the same bug can't recur per-module.
import { canUseModule } from "@/lib/module-access";
import { deniedTypeIds } from "@/lib/template-actions";

export type RecordAccessLevel = "OWN" | "TEAM" | "ALL";

type ScopedUser = {
  id: string;
  tenantId: string | null;
  teamId?: string | null;
  role?: { permissions?: any } | string | null;
  // WP04 fix: a marketplace app's `id` is a MarketplaceApp id (used for attribution -- audit
  // logs, createdBy) that never matches a real Lead/Opportunity ownerId. When a tenant admin
  // configures OWN/TEAM scope for an app install, the record-scope check needs to run against
  // the internal user the admin designated as that install's "acts as owner" instead -- set
  // here so `id` itself (and everything keyed off it elsewhere) is untouched. Real internal
  // users never set this, so `?? id` below is a no-op for every existing caller.
  recordScopeActorId?: string | null;
  // Permission template actions: opportunity types the user may not View are left out.
  permissionTemplates?: Array<{ permissions?: any }> | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
};

export function recordAccessLevel(user: ScopedUser): RecordAccessLevel {
  const permissions = user.role && typeof user.role === "object" ? (user.role as any).permissions : null;
  if (permissions?.isPartnerRole) return "OWN";
  if (permissions?.recordAccess === "OWN") return "OWN";
  if (permissions?.recordAccess === "TEAM") return "TEAM";
  // Deliberately unchanged: a role/template that doesn't set recordAccess at all (or sets an
  // unrecognized value) keeps its existing tenant-wide default rather than a new restrictive
  // default -- changing that silently would alter access for every currently-working tenant
  // that never explicitly configured this field, which is a separate decision from adding the
  // previously-unenforced TEAM level.
  return "ALL";
}

// The hierarchy (owner decision, 23 Dec 2026: "hierarchy should work for everything, all modules"):
// a manager also sees the records of everyone below them -- the people who report to them, those
// people's reports, and so on (User.managerId). It adds to the role's own/team access and never
// replaces it. Not for partner logins, nor for an installed app acting as a person: neither may
// gain records because of where someone sits in the reporting line.
export function usesHierarchy(user: ScopedUser): boolean {
  if (!user.tenantId || user.recordScopeActorId) return false;
  const permissions = user.role && typeof user.role === "object" ? (user.role as any).permissions : null;
  return !permissions?.isPartnerRole;
}

/** `(select ...)` of the ids below the person in $userIdParam. `union` (not `union all`) ends a loop of managers. */
export function reportingLineSql(userIdParam: number, tenantIdParam: number): string {
  return `(with recursive reporting_line(id) as (
    select report.id from "User" report where report."tenantId" = $${tenantIdParam} and report."managerId" = $${userIdParam}
    union
    select report.id from "User" report join reporting_line above on report."managerId" = above.id where report."tenantId" = $${tenantIdParam}
  ) select id from reporting_line)`;
}

/** ` or <owner column> in (everyone below this person)`, or "" when the hierarchy doesn't apply. */
export function orReportsClause(user: ScopedUser, ownerColumn: string, userIdParam: number, tenantIdParam: number | null): string {
  return tenantIdParam && usesHierarchy(user) ? ` or ${ownerColumn} in ${reportingLineSql(userIdParam, tenantIdParam)}` : "";
}

// Appends a scope clause (and its bound values) to an existing WHERE-clause builder. Call after
// the tenant clause has already been added, passing that clause's own $-index (or null when
// there is no tenant column, matching the existing OWN-scope callers' convention) so the
// RecordShare/team-membership subqueries can reference it. `alias` qualifies the record table's
// own columns (e.g. "l" for a query aliasing Lead as `l`) for callers that join multiple tables
// sharing a column name (id/tenantId) where an unqualified reference would be ambiguous;
// omit it when the record table isn't aliased.
export function applyRecordScopeClause(
  clauses: string[],
  values: unknown[],
  user: ScopedUser,
  recordType: "LEAD" | "OPPORTUNITY",
  tenantIdParam: number | null,
  alias?: string,
) {
  const col = (name: string) => (alias ? `${alias}."${name}"` : `"${name}"`);

  // Permission template actions (16 Dec 2026): opportunities of a type whose View isn't allowed
  // are left out wherever opportunities are read (lists, the record page, search, exports, reports).
  if (recordType === "OPPORTUNITY") {
    const hiddenTypes = deniedTypeIds(user, "opportunities", "view");
    if (hiddenTypes.length) {
      values.push(hiddenTypes);
      clauses.push(`(${col("opportunityTypeId")} is null or ${col("opportunityTypeId")}::text <> all($${values.length}::text[]))`);
    }
  }

  const level = recordAccessLevel(user);
  if (level === "ALL") return;

  const scopeActorId = user.recordScopeActorId ?? user.id;
  values.push(scopeActorId);
  const userIdParam = values.length;
  const shareClause = tenantIdParam
    ? ` or ${col("id")} = any(select rs."recordId" from "RecordShare" rs where rs."tenantId" = $${tenantIdParam} and rs."recordType" = '${recordType}' and ($${userIdParam} = any(rs."sharedUserIds") or exists (select 1 from "User" u where u.id = $${userIdParam} and u."teamId"::text = any(rs."sharedTeamIds"))))`
    : "";

  const reportsClause = orReportsClause(user, col("ownerId"), userIdParam, tenantIdParam);

  // TEAM scope with no team assigned has nobody to share visibility with -- falls back to the
  // same "just my own records" behavior as OWN, rather than either erroring or (worse) matching
  // every other teamless user tenant-wide.
  if (level === "OWN" || !user.teamId) {
    clauses.push(`(${col("ownerId")} = $${userIdParam}${reportsClause}${shareClause})`);
    return;
  }

  values.push(user.teamId);
  const teamIdParam = values.length;
  const teamMembershipClause = tenantIdParam
    ? `${col("ownerId")} in (select id from "User" where "tenantId" = $${tenantIdParam} and "teamId"::text = $${teamIdParam})`
    : `${col("ownerId")} in (select id from "User" where "teamId"::text = $${teamIdParam})`;
  clauses.push(`(${teamMembershipClause}${reportsClause}${shareClause})`);
}

// Task visibility, by the same three levels plus the hierarchy (decision 2026-10-02): OWN sees the user's own
// tasks; TEAM sees their own plus tasks owned by members of their team (their own only when
// they have no team, as above); ALL sees every task in the tenant. Tasks have no RecordShare,
// so there is no share clause. Task lists used to narrow only for OWN, so a TEAM user could list
// every task in the tenant. Queue browsing (tasks-postgres rawQueueTask) is a separate,
// membership-based path and is unaffected.
export function applyTaskScopeClause(
  clauses: string[],
  values: unknown[],
  user: ScopedUser,
  tenantIdParam: number | null,
  alias?: string,
) {
  const level = recordAccessLevel(user);
  if (level === "ALL") return;
  const owner = alias ? `${alias}."ownerId"` : `"ownerId"`;
  values.push(user.recordScopeActorId ?? user.id);
  const userIdParam = values.length;
  const reportsClause = orReportsClause(user, owner, userIdParam, tenantIdParam);
  if (level === "OWN" || !user.teamId) {
    clauses.push(reportsClause ? `(${owner} = $${userIdParam}${reportsClause})` : `${owner} = $${userIdParam}`);
    return;
  }
  values.push(user.teamId);
  const teamIdParam = values.length;
  const tenantFilter = tenantIdParam ? `"tenantId" = $${tenantIdParam} and ` : "";
  clauses.push(`(${owner} = $${userIdParam} or ${owner} in (select id from "User" where ${tenantFilter}"teamId"::text = $${teamIdParam})${reportsClause})`);
}

/**
 * For a query that reaches a lead through another record: only a lead this person may open. Adds nothing
 * for someone who sees every lead, and closes it for a role without the Leads module.
 */
export function addOpenLeadClause(clauses: string[], values: unknown[], user: ScopedUser & { tenantId?: string | null }, alias: string) {
  if (!canUseModule(user as Parameters<typeof canUseModule>[0], "leads", "read")) { clauses.push("false"); return; }
  if (recordAccessLevel(user) === "ALL") return;
  let tenantIdParam: number | null = null;
  if (user.tenantId) { values.push(user.tenantId); tenantIdParam = values.length; }
  applyRecordScopeClause(clauses, values, user, "LEAD", tenantIdParam, alias);
}
