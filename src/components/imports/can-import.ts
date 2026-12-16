// Piece 4: who sees the Import button and may open the import wizard. The CSV import API routes use
// requireTenantAdmin (a platform admin, or a workspace admin: Admin & Settings at Full), and the
// wizard page uses the same RoleGuard as Settings ("Tenant Admin", which never lets a partner role
// in), so the button is shown to exactly the people those allow.
type ImportUser = {
    isPlatformAdmin?: boolean;
    isTenantAdmin?: boolean;
    role?: unknown;
} | null | undefined;

export function canImport(user: ImportUser): boolean {
    if (!user) return false;
    if (user.isPlatformAdmin) return true;
    const role = user.role;
    if (role && typeof role === "object" && (role as { permissions?: { isPartnerRole?: boolean } }).permissions?.isPartnerRole) return false;
    return user.isTenantAdmin === true;
}

/** Same rule as the approve route (hasImportApprovalAccess), on top of canImport. */
export function canApproveImport(user: ImportUser): boolean {
    if (!canImport(user)) return false;
    const role = user?.role;
    const permissions = role && typeof role === "object" ? (role as { permissions?: { modules?: Record<string, unknown> } }).permissions : null;
    return Boolean(user?.isTenantAdmin || user?.isPlatformAdmin || permissions?.modules?.integrations === "full");
}
