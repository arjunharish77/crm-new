import type { TransactionClient } from "@/lib/db/transaction";
import { lockTenantSeats } from "@/lib/server/usage-limits";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// ADM-3: nobody can lock a workspace out of its own settings. Every change that can take an admin away
// (switching someone off, another role for them, a role that stops being an admin role, removal by the
// identity provider) runs through keepAnAdmin.

/** Refused with words for the person using the app (serverError answers 409). */
export class AdminChangeRefusedError extends Error {}

export const LAST_ADMIN_MESSAGE = "This would leave the workspace without an active admin. Give someone else a role with full Admin & Settings access first.";
export const OWN_ACCOUNT_MESSAGE = "You can't deactivate your own account. Ask another admin to do it.";

async function activeAdmins(tx: TransactionClient, tenantId: string): Promise<number> {
  const result = await tx.query<{ count: number }>(
    `select count(*)::int as count from "User" u join "Role" r on r.id = u."roleId"
     where u."tenantId"::text = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`, [tenantId]);
  return result.rows[0]?.count ?? 0;
}

/**
 * Runs the change and refuses it (the transaction rolls back) when it takes the last active admin
 * away. A workspace that had none already can still be changed, so a platform admin can repair it. The
 * seat lock makes two admins removing each other at the same moment wait for one another.
 */
export async function keepAnAdmin<T>(tx: TransactionClient, tenantId: string, change: () => Promise<T>): Promise<T> {
  await lockTenantSeats(tx, tenantId);
  const before = await activeAdmins(tx, tenantId);
  const result = await change();
  if (before > 0 && (await activeAdmins(tx, tenantId)) === 0) throw new AdminChangeRefusedError(LAST_ADMIN_MESSAGE);
  return result;
}

const people = (count: number) => (count === 1 ? "1 person has" : `${count} people have`);

/** Why a role can't be deleted, or null. */
export async function roleInUse(tx: TransactionClient, tenantId: string, roleId: string): Promise<string | null> {
  const { rows: [use] } = await tx.query<{ people: number; removed: number; teams: string[] | null; provisioning: boolean }>(
    `select (select count(*)::int from "User" where "roleId" = $2 and "deletedAt" is null) as people,
       (select count(*)::int from "User" where "roleId" = $2 and "deletedAt" is not null) as removed,
       (select array_agg(name order by name) from "Team" where "tenantId"::text = $1 and "defaultRoleId" = $2) as teams,
       exists (select 1 from "TenantFeature" where "tenantId"::text = $1 and "defaultScimRoleId" = $2) as provisioning`, [tenantId, roleId]);
  if (use.people) return `${people(use.people)} this role, switched-off accounts included. Give them another role in Settings › Users first.`;
  if (use.teams?.length) return `This is the default role of ${use.teams.length === 1 ? `the team ${use.teams[0]}` : `${use.teams.length} teams (${use.teams.slice(0, 3).join(", ")}${use.teams.length > 3 ? "…" : ""})`}. Choose another one there first.`;
  if (use.provisioning) return "New people from your identity provider get this role. Choose another one in Settings › User provisioning first.";
  if (use.removed) return "People your identity provider removed still have this role in the history, so it can't be deleted. Rename it instead.";
  return null;
}

const named = (names: string[]) => `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;

/**
 * Why a permission template can't be deleted, or null (owner, 27 Dec 2026). What it hid would show again
 * at once for everyone who has it, so they get another one first.
 */
export async function templateInUse(tx: TransactionClient, tenantId: string, templateId: string): Promise<string | null> {
  // Locked, so nobody is given the template between this answer and the delete.
  await tx.query(`select id from "PermissionTemplate" where "tenantId"::text = $1 and id::text = $2 for update`, [tenantId, templateId]);
  const { rows: [use] } = await tx.query<{ people: number; roles: string[] | null; groups: string[] | null; agents: string[] | null }>(
    `select (select count(*)::int from "User" where "tenantId"::text = $1 and "permissionTemplateId"::text = $2 and "deletedAt" is null) as people,
       (select array_agg(name order by name) from "Role" where "tenantId"::text = $1 and "permissionTemplateId"::text = $2) as roles,
       (select array_agg(name order by name) from "SalesGroup" where "tenantId"::text = $1 and "permissionTemplateId"::text = $2) as groups,
       (select array_agg("name" order by "name") from "McpAgent" where "tenantId"::text = $1 and "permissionTemplateId" = $2 and "isActive") as agents`, [tenantId, templateId]);
  if (use.people) return `${people(use.people)} this template, switched-off accounts included. Give them another one, or none, in Settings › Users first.`;
  if (use.roles?.length) return `The role${use.roles.length === 1 ? "" : "s"} ${named(use.roles)} ${use.roles.length === 1 ? "has" : "have"} this template. Choose another one there first.`;
  if (use.groups?.length) return `The sales group${use.groups.length === 1 ? "" : "s"} ${named(use.groups)} ${use.groups.length === 1 ? "has" : "have"} this template. Choose another one there first.`;
  if (use.agents?.length) return `The ${use.agents.length === 1 ? "AI agent" : "AI agents"} ${named(use.agents)} ${use.agents.length === 1 ? "has" : "have"} this template. Choose another one there first.`;
  return null;
}
