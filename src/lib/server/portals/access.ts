import { queryOne } from "@/lib/db/query";
import { canUseModule } from "@/lib/module-access";
import { PORTALS_MODULE_KEY } from "@/lib/module-availability";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { applyRecordScopeClause } from "@/lib/server/record-scope";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { PortalError, portalNotFound } from "./errors";

// Who of the workspace may do what with portals (docs/crm/PORTALS_PLAN.md). Everything asks here.
//   read    look at portals; answer questions and work on what people sent in, for the leads they can open
//   write   and build: change the draft, put a version on staging
//   full    and settings, web addresses, testers, deleting, and every submission, also one without a lead
//   admin   and publish to live, go back to an older live version, refunds by the workspace's rule
// A role that says nothing about Portals has none of it. Partner logins never do.

export type PortalUser = {
  id: string; tenantId?: string | null; roleId?: string | null; teamId?: string | null; name?: string | null; email?: string | null;
  role?: { permissions?: any } | string | null; permissionTemplates?: Array<{ permissions?: any }> | null;
  isTenantAdmin?: boolean; isPlatformAdmin?: boolean; isPartner?: boolean; isImpersonating?: boolean;
  changeSource?: import("@/lib/change-source").ChangeSource | null;
};
export type PortalNeed = "read" | "write" | "full";

export const isPortalAdmin = (user: PortalUser) =>
  !!user.isPlatformAdmin || !!user.isTenantAdmin || isTenantAdminPermissions(user.role && typeof user.role === "object" ? user.role.permissions : null);
export const mayUsePortals = (user: PortalUser, need: PortalNeed) => !user.isPartner && (isPortalAdmin(user) || canUseModule(user as never, "portals", need));

const REFUSALS: Record<PortalNeed, string> = {
  read: "Your role doesn't include Portals.", write: "Your role can look at portals but not change them.", full: "Your role can't change the settings of portals.",
};
/** The module is on for the workspace and this person may do this much. Returns the workspace's id. */
export async function assertPortals(user: PortalUser, need: PortalNeed = "read"): Promise<string> {
  const tenantId = requireTenantId(user as never);
  await assertTenantModule(user as never, PORTALS_MODULE_KEY);
  if (!mayUsePortals(user, need)) throw new AccessDeniedError(mayUsePortals(user, "read") ? REFUSALS[need] : REFUSALS.read);
  return tenantId;
}
/** A person, a workspace admin, and not an AI app or agent: only they decide what the world sees. */
export function assertMayPublishLive(user: PortalUser) {
  if (user.changeSource && ["AI_APP", "AI_AGENT"].includes(user.changeSource.kind)) throw new PortalError("An AI app can put a portal on staging. Publishing it to live is for a workspace admin, in the CRM.", 403);
  if (!isPortalAdmin(user)) throw new PortalError("Only a workspace admin can publish a portal to live. Put it on staging and ask an admin to look at it.", 403);
}
export type PortalCan = { build: boolean; manage: boolean; publishLive: boolean };
export const portalCan = (user: PortalUser): PortalCan => ({ build: mayUsePortals(user, "write"), manage: mayUsePortals(user, "full"), publishLive: isPortalAdmin(user) });

/**
 * `(<which submissions this person may open>)` for the submission under `alias`; adds its values ($1 is the workspace).
 * A submission follows its lead: whoever can open the lead can work on it. One without a lead yet is for admins and
 * people with full access to Portals.
 */
export function submissionScopeSql(user: PortalUser, values: unknown[], alias = "s"): string {
  if (isPortalAdmin(user)) return "true";
  const arms: string[] = [];
  if (canUseModule(user as never, "leads", "read")) {
    const clauses = [`scope_l."tenantId" = $1`, `scope_l.id = ${alias}."leadId"`, `scope_l."deletedAt" is null`];
    applyRecordScopeClause(clauses, values, user as never, "LEAD", 1, "scope_l");
    arms.push(`exists (select 1 from "Lead" scope_l where ${clauses.join(" and ")})`);
  }
  if (mayUsePortals(user, "full")) arms.push(`${alias}."leadId" is null`);
  return arms.length ? `(${arms.join(" or ")})` : "false";
}

export type PortalRecord = {
  id: string; tenantId: string; name: string; packKey: string; settings: unknown; draft: unknown; draftRevision: number; draftUpdatedBy: string | null; draftUpdatedVia: string; draftUpdatedAt: Date;
  nextVersion: number; stagingVersionId: string | null; liveVersionId: string | null; status: "ACTIVE" | "PAUSED" | "ARCHIVED"; createdAt: Date;
};
export async function findPortal(tenantId: string, id: string, client?: import("@/lib/db/query").Queryable, lock = false): Promise<PortalRecord> {
  const row = await queryOne<PortalRecord>(`select * from "Portal" where "tenantId" = $1 and id = $2 and status <> 'ARCHIVED'${lock ? " for update" : ""}`, [tenantId, id], client);
  if (!row) throw portalNotFound();
  return row;
}
