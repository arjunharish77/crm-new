// Who is a workspace administrator. Only a role whose "Admin & Settings" module is "full".
// Record access ("All records") decides which records someone sees and never makes them an
// admin. Partner roles are never admins.
// No server imports: the role guard and other client code may use this too.
export function isTenantAdminPermissions(permissions: unknown): boolean {
  if (!permissions || typeof permissions !== "object") return false;
  const value = permissions as { isPartnerRole?: unknown; modules?: unknown };
  if (value.isPartnerRole === true) return false;
  if (!value.modules || typeof value.modules !== "object") return false;
  return (value.modules as Record<string, unknown>).admin === "full";
}

// The same rule for SQL that joins "User" u to "Role" r (admin notification recipients).
export const TENANT_ADMIN_ROLE_SQL = `(r.permissions -> 'modules' ->> 'admin' = 'full' and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true')`;
