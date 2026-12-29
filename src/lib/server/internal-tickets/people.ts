import { query, type Queryable } from "@/lib/db/query";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { otherViewer, ticketSides, type TicketUser, type TicketViewer } from "@/lib/server/internal-tickets/access";
import { ACTIVE_STAFF_SQL, templateRank } from "@/lib/server/internal-tickets/categories";
import { ticketRun } from "@/lib/server/internal-tickets/run";
import type { TicketRow } from "@/lib/server/internal-tickets/store";

// Other people's access to a ticket, asked with their own role and permission templates: before they are told
// about it, mentioned on it, or shown something written for the handling side.

/** Active staff with what decides their access, as they would be signed in. */
export async function loadTicketUsers(tenantId: string, ids: ReadonlyArray<string | null | undefined>, client?: Queryable): Promise<TicketUser[]> {
  const asked = [...new Set(ids.filter((id): id is string => !!id))];
  if (!asked.length) return [];
  const rows = await query<any>(
    `select u.id, u."tenantId", u."roleId", u."teamId", u.name, r.permissions,
            coalesce((select json_agg(json_build_object('permissions', pt.permissions) order by ${templateRank}) from "PermissionTemplate" pt where pt."tenantId" = $1 and pt."isActive" and (
              pt.id in (u."permissionTemplateId", r."permissionTemplateId")
              or pt.id in (select g."permissionTemplateId" from "SalesGroup" g join "SalesGroupMember" m on m."groupId" = g.id where m."userId" = u.id and g."tenantId" = $1))), '[]'::json) as templates
       from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.id = any($2::text[]) and ${ACTIVE_STAFF_SQL}`, [tenantId, asked], client);
  return rows.map((row) => ({
    id: row.id, tenantId: row.tenantId, roleId: row.roleId, teamId: row.teamId, name: row.name,
    role: { permissions: row.permissions ?? {} }, permissionTemplates: row.templates, isTenantAdmin: isTenantAdminPermissions(row.permissions ?? {}), isPlatformAdmin: false, isPartner: false,
  }));
}

/** The ones of these people who may use the module at all, with what they may see in it. */
export async function viewersOf(tenantId: string, ids: ReadonlyArray<string | null | undefined>, client?: Queryable): Promise<TicketViewer[]> {
  const asked = [...new Set(ids.filter((id): id is string => !!id))];
  const known = ticketRun.getStore()?.viewers ?? new Map<string, TicketViewer | null>();
  const missing = asked.filter((id) => !known.has(id));
  const found = new Map<string, TicketViewer | null>(missing.map((id) => [id, null]));
  for (const user of await loadTicketUsers(tenantId, missing, client)) found.set(user.id, await otherViewer(user, tenantId, client));
  for (const [id, viewer] of found) known.set(id, viewer);
  return asked.map((id) => known.get(id)).filter((viewer): viewer is TicketViewer => !!viewer);
}

export type OthersAccess = { canOpen: Set<string>; handling: Set<string> };
/** Of these people, who can open the ticket as it is in `row`, and who of them is on the handling side. */
export async function accessOf(row: TicketRow, ids: ReadonlyArray<string | null | undefined>, client?: Queryable): Promise<OthersAccess> {
  const out: OthersAccess = { canOpen: new Set(), handling: new Set() };
  const followers = new Set((await query<{ userId: string }>(`select "userId" from "InternalTicketFollower" where "ticketId" = $1`, [row.id], client)).map((entry) => entry.userId));
  for (const viewer of await viewersOf(row.tenantId, ids, client)) {
    const sides = ticketSides(viewer, row, followers.has(viewer.id));
    if (sides.canOpen) out.canOpen.add(viewer.id);
    if (sides.canOpen && sides.handling) out.handling.add(viewer.id);
  }
  return out;
}
