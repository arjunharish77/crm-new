import { query, queryOne, type Queryable } from "@/lib/db/query";
import { canUseModule } from "@/lib/module-access";
import { INTERNAL_TICKETS_MODULE_KEY } from "@/lib/module-availability";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { reportingLineSql, usesHierarchy } from "@/lib/server/record-scope";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import type { TicketVisibility } from "@/lib/internal-tickets/category";

// Who can open an internal ticket, and who is on the side that handles it (owner decisions 2 and 7,
// docs/crm/INTERNAL_TICKETS_PLAN.md). This is the one place that says so: the list, the counts, the ticket, its
// files, the tabs on records, the report, exports, alerts and live signals all ask here.
//
//   always      whoever raised it, whoever it was raised for, its handler, the people asked to approve it
//   PRIVATE     and the people named in its category. Nobody else: not managers, not other admins
//   otherwise   and admins, followers, managers above the raiser and the handler, and (once it is approved) its team
//   EVERYONE    and, once it is approved, everyone who can use the module
//
// Team notes are for the handling side: the handler, the team, the managers above the handler, the named people of a
// private category, and admins. Never the raiser, whatever else they are, unless they handle it themselves.

export type TicketUser = {
  id: string; tenantId?: string | null; roleId?: string | null; teamId?: string | null; name?: string | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: Array<{ permissions?: any }> | null;
  isTenantAdmin?: boolean; isPlatformAdmin?: boolean; isPartner?: boolean;
};

/** The same answer for "doesn't exist" and "not yours". */
export const TICKET_NOT_FOUND_MESSAGE = "This ticket doesn't exist, or you don't have access to it.";

export type TicketViewer = {
  user: TicketUser; id: string; tenantId: string; admin: boolean;
  teamId: string | null; groupIds: string[];
  /** Categories this person works on. */
  categoryIds: string[];
  /** Private categories this person is named for. */
  namedCategoryIds: string[];
  /** Everyone below this person in the reporting line. */
  reportIds: string[];
};

export const isTicketAdmin = (user: TicketUser) =>
  !!user.isPlatformAdmin || !!user.isTenantAdmin || isTenantAdminPermissions(user.role && typeof user.role === "object" ? user.role.permissions : null);
export const canRaiseTickets = (user: TicketUser) => canUseModule(user as any, "internalTickets", "write");
export const canReassignTickets = (user: TicketUser) => canUseModule(user as any, "internalTickets", "full");

/** The module is on for the workspace and open to this person. */
export async function assertTicketsOpen(user: TicketUser): Promise<string> {
  const tenantId = requireTenantId(user as any);
  await assertTenantModule(user, INTERNAL_TICKETS_MODULE_KEY);
  if (user.isPartner || !canUseModule(user as any, "internalTickets", "read")) throw new AccessDeniedError("Your role doesn't include Internal Tickets.");
  return tenantId;
}

export async function ticketViewer(user: TicketUser): Promise<TicketViewer> {
  return viewerIn(user, await assertTicketsOpen(user));
}
/** Somebody else of the same workspace, whose own access is asked. Null when the module is closed to them. */
export async function otherViewer(user: TicketUser, tenantId: string, client?: Queryable): Promise<TicketViewer | null> {
  if (user.tenantId !== tenantId || user.isPartner || !canUseModule(user as any, "internalTickets", "read")) return null;
  return viewerIn(user, tenantId, client);
}
async function viewerIn(user: TicketUser, tenantId: string, client?: Queryable): Promise<TicketViewer> {
  const row = await queryOne<{ teamId: string | null; groupIds: string[]; categoryIds: string[]; namedCategoryIds: string[]; reportIds: string[] }>(
    `with me as (select u.id, u."teamId"::text as team from "User" u where u."tenantId" = $1 and u.id = $2),
          my_groups as (select distinct m."groupId" as id from "SalesGroupMember" m where m."tenantId" = $1 and m."userId" = $2)
     select (select team from me) as "teamId",
            array(select id from my_groups) as "groupIds",
            array(select distinct t."categoryId" from "InternalTicketCategoryTarget" t where t."tenantId" = $1
               and ((t.kind = 'USER' and t."targetId" = $2) or (t.kind = 'TEAM' and t."targetId" = (select team from me)) or (t.kind = 'GROUP' and t."targetId" in (select id from my_groups)))) as "categoryIds",
            array(select p."categoryId" from "InternalTicketCategoryPerson" p where p."tenantId" = $1 and p."userId" = $2 and p.role = 'NAMED') as "namedCategoryIds",
            ${usesHierarchy(user as any) ? `array(select id from ${reportingLineSql(2, 1)} below)` : "array[]::text[]"} as "reportIds"`,
    [tenantId, user.id], client);
  return {
    user, id: user.id, tenantId, admin: isTicketAdmin(user), teamId: row?.teamId ?? null, groupIds: row?.groupIds ?? [],
    categoryIds: row?.categoryIds ?? [], namedCategoryIds: row?.namedCategoryIds ?? [], reportIds: (row?.reportIds ?? []).filter((id) => id !== user.id),
  };
}

/** `(<who can open it>)` for a ticket under `alias`; adds its values. Always goes with the tenant clause. */
export function ticketScopeSql(viewer: TicketViewer, values: unknown[], alias = "t"): string {
  const bind = (value: unknown) => `$${values.push(value)}`;
  const me = bind(viewer.id);
  const personal = `${alias}."raiserId" = ${me} or ${alias}."raisedForId" = ${me} or ${alias}."handlerId" = ${me} or ${me} = any(${alias}."approverIds")`;
  const named = viewer.namedCategoryIds.length ? ` or (${alias}."visibility" = 'PRIVATE' and ${alias}."categoryId" = any(${bind(viewer.namedCategoryIds)}::text[]))` : "";
  if (viewer.admin) return `(${personal}${named} or ${alias}."visibility" <> 'PRIVATE')`;
  const open = [
    `exists (select 1 from "InternalTicketFollower" f where f."ticketId" = ${alias}.id and f."userId" = ${me})`,
    `(${alias}."openedAt" is not null and (${alias}."visibility" = 'EVERYONE' or ${ticketTeamSql(viewer, values, alias)}))`,
  ];
  if (viewer.reportIds.length) {
    const below = bind(viewer.reportIds);
    open.push(`${alias}."raiserId" = any(${below}::text[])`, `${alias}."raisedForId" = any(${below}::text[])`, `${alias}."handlerId" = any(${below}::text[])`);
  }
  return `(${personal}${named} or (${alias}."visibility" <> 'PRIVATE' and (${open.join(" or ")})))`;
}

/** `(<this person is in the ticket's team>)`: the category's own people, or the team or sales group it was assigned to. */
export function ticketTeamSql(viewer: TicketViewer, values: unknown[], alias = "t"): string {
  const bind = (value: unknown) => `$${values.push(value)}`;
  const ways = [`(${alias}."queueKind" = 'CATEGORY' and ${alias}."categoryId" = any(${bind(viewer.categoryIds)}::text[]))`];
  if (viewer.teamId) ways.push(`(${alias}."queueKind" = 'TEAM' and ${alias}."queueId" = ${bind(viewer.teamId)})`);
  if (viewer.groupIds.length) ways.push(`(${alias}."queueKind" = 'GROUP' and ${alias}."queueId" = any(${bind(viewer.groupIds)}::text[]))`);
  return `(${ways.join(" or ")})`;
}

/** `(<this person is on the side that handles it>)`: who sees team notes. The same rule as `handling` in ticketSides. */
export function ticketHandlingSql(viewer: TicketViewer, values: unknown[], alias = "t"): string {
  const bind = (value: unknown) => `$${values.push(value)}`;
  const me = bind(viewer.id);
  const ways = [`(${alias}."visibility" <> 'PRIVATE' and ${ticketTeamSql(viewer, values, alias)})`];
  if (viewer.namedCategoryIds.length) ways.push(`(${alias}."visibility" = 'PRIVATE' and ${alias}."categoryId" = any(${bind(viewer.namedCategoryIds)}::text[]))`);
  if (viewer.admin) ways.push(`${alias}."visibility" <> 'PRIVATE'`);
  if (viewer.reportIds.length) ways.push(`(${alias}."visibility" <> 'PRIVATE' and ${alias}."handlerId" = any(${bind(viewer.reportIds)}::text[]))`);
  return `(coalesce(${alias}."handlerId" = ${me}, false) or (${alias}."raiserId" is distinct from ${me} and ${alias}."raisedForId" is distinct from ${me} and ${alias}."openedAt" is not null and (${ways.join(" or ")})))`;
}

export type TicketFacts = {
  categoryId: string; visibility: TicketVisibility; raiserId: string | null; raisedForId: string | null; handlerId: string | null;
  queueKind: string; queueId: string | null; openedAt: unknown; approverIds: string[];
};

/** What this person is to a ticket they can open. The same rules as ticketScopeSql, in one row's own values. */
export function ticketSides(viewer: TicketViewer, ticket: TicketFacts, following: boolean) {
  const raiser = viewer.id === ticket.raiserId || viewer.id === ticket.raisedForId;
  const handler = viewer.id === ticket.handlerId;
  const approver = ticket.approverIds.includes(viewer.id);
  const isPrivate = ticket.visibility === "PRIVATE";
  const named = isPrivate && viewer.namedCategoryIds.includes(ticket.categoryId);
  const below = (id: string | null) => !isPrivate && !!id && viewer.reportIds.includes(id);
  const admin = viewer.admin && !isPrivate;
  const team = !!ticket.openedAt && !isPrivate && (
    (ticket.queueKind === "CATEGORY" && viewer.categoryIds.includes(ticket.categoryId)) ||
    (ticket.queueKind === "TEAM" && !!viewer.teamId && ticket.queueId === viewer.teamId) ||
    (ticket.queueKind === "GROUP" && !!ticket.queueId && viewer.groupIds.includes(ticket.queueId)));
  const raiserManager = below(ticket.raiserId) || below(ticket.raisedForId);
  const canOpen = raiser || handler || approver || named || admin || (!isPrivate && following) || team || raiserManager || below(ticket.handlerId)
    || (!!ticket.openedAt && ticket.visibility === "EVERYONE");
  // Until it is approved there is no handling side: only the approver and the raiser talk.
  const handling = handler || (!raiser && !!ticket.openedAt && (team || named || admin || below(ticket.handlerId)));
  return { canOpen, raiser, handler, approver, named, admin, team, raiserManager, handling, following: following && !isPrivate };
}
export type TicketSides = ReturnType<typeof ticketSides>;

export async function canOpenTicket(viewer: TicketViewer, ticketId: string, client?: Queryable): Promise<boolean> {
  const values: unknown[] = [viewer.tenantId, ticketId];
  const scope = ticketScopeSql(viewer, values);
  return (await query(`select t.id from "InternalTicket" t where t."tenantId" = $1 and t.id = $2 and ${scope} limit 1`, values, client)).length > 0;
}
