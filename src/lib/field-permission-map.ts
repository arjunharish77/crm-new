// The field-permission map (editable / readonly / hidden per field): the role's, then each permission
// template's, by module and opportunity / activity type. Pure, so the server (lib/server/field-
// permissions.ts, which enforces it) and the screens (which hide what can't be changed) share it.
export type FieldPermissionUser = {
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[] | null;
};

export type FieldPermissionModule = "leads" | "opportunities" | "activities";
export type FieldAccess = "editable" | "readonly" | "hidden";

const MODULE_SCOPE: Record<FieldPermissionModule, string> = {
  leads: "lead",
  opportunities: "opportunity",
  activities: "activity",
};

export function fieldPermissionMap(user: FieldPermissionUser, module: FieldPermissionModule, typeId?: string | null): Record<string, FieldAccess> {
  const role = user.role && typeof user.role === "object" ? user.role : null;
  const legacy = role?.permissions?.fieldPermissions?.[module];
  const next: Record<string, FieldAccess> = legacy && typeof legacy === "object" ? { ...(legacy as Record<string, FieldAccess>) } : {};
  const baseScope = MODULE_SCOPE[module];
  const typeScope = typeId && module !== "leads" ? `${baseScope}:${typeId}` : null;
  const templates = Array.isArray(user.permissionTemplates) ? user.permissionTemplates : [];
  for (const template of templates) {
    const fieldPermissions = template?.permissions?.fieldPermissions;
    if (!fieldPermissions || typeof fieldPermissions !== "object") continue;
    const base = fieldPermissions[baseScope];
    const typed = typeScope ? fieldPermissions[typeScope] : null;
    if (base && typeof base === "object") Object.assign(next, base);
    if (typed && typeof typed === "object") Object.assign(next, typed);
  }
  return next;
}

