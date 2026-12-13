// Creating, changing, saving drafts of, publishing, discarding, archiving, restoring and deleting
// forms is for workspace admins and platform admins only: the same people requireTenantAdmin lets
// through. A workspace admin is a non-partner role with Admin & Settings = Full. Being the
// creator, or having Forms at Full, doesn't count. Everyone else with the Forms module can still
// read: the list, a form, its submissions and analytics, and fill contextual forms.
// No server imports: the Forms screens use it too.
export type FormPermissionUser = {
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
} | null | undefined;

export function canManageForms(user: FormPermissionUser): boolean {
  if (!user) return false;
  if (user.isPlatformAdmin === true) return true;
  return user.isTenantAdmin === true && user.isPartner !== true;
}
