import { isTenantAdminPermissions } from "@/lib/tenant-admin";

// Who may change call outcome settings (groups, outcomes, fields, the mapping switch): workspace admins.
export function hasDispositionAdminAccess(user: any) {
  const rolePermissions = typeof user?.role === "object" && user.role ? (user.role as any).permissions : null;
  return Boolean(user?.isTenantAdmin || user?.isPlatformAdmin || isTenantAdminPermissions(rolePermissions));
}
