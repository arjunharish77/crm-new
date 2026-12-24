import { isTenantAdminPermissions } from "@/lib/tenant-admin";

// The team filter of the leads, opportunities and cases lists: records whose owner is in a team.
export const OWNER_TEAM_FIELD = "ownerTeamId";

export type TeamFilterViewer = {
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
  hasReports?: boolean | null;
  role?: unknown;
};

/** For people who see across teams: admins, managers (someone reports to them) and "all records" roles. Never partner logins. */
export function canFilterByOwnerTeam(viewer: TeamFilterViewer | null | undefined): boolean {
  if (!viewer) return false;
  const permissions = (viewer.role && typeof viewer.role === "object" ? (viewer.role as { permissions?: any }).permissions : null) ?? null;
  if (viewer.isPartner || permissions?.isPartnerRole) return false;
  if (viewer.isTenantAdmin || viewer.isPlatformAdmin || isTenantAdminPermissions(permissions) || viewer.hasReports) return true;
  return permissions?.recordAccess !== "OWN" && permissions?.recordAccess !== "TEAM";
}
