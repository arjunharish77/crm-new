// The field-permission map (editable / readonly / hidden per field): the role's, then each permission
// template's, by module and opportunity / activity type. Pure, so the server (lib/server/field-
// permissions.ts, which enforces it) and the screens (which hide what can't be changed) share it.
export type FieldPermissionUser = {
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[] | null;
};

export type FieldPermissionModule = "leads" | "opportunities" | "activities" | "applications";
export type FieldAccess = "editable" | "readonly" | "hidden";

const MODULE_SCOPE: Record<FieldPermissionModule, string> = {
  leads: "lead",
  opportunities: "opportunity",
  activities: "activity",
  applications: "application",
};
// Set once for the whole module; the others can differ per opportunity or activity type.
const WITHOUT_TYPES = new Set<FieldPermissionModule>(["leads", "applications"]);

export function fieldPermissionMap(user: FieldPermissionUser, module: FieldPermissionModule, typeId?: string | null): Record<string, FieldAccess> {
  const role = user.role && typeof user.role === "object" ? user.role : null;
  const legacy = role?.permissions?.fieldPermissions?.[module];
  const next: Record<string, FieldAccess> = legacy && typeof legacy === "object" ? { ...(legacy as Record<string, FieldAccess>) } : {};
  const baseScope = MODULE_SCOPE[module];
  const typeScope = typeId && !WITHOUT_TYPES.has(module) ? `${baseScope}:${typeId}` : null;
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

/**
 * Whether a field is hidden from this person. Opportunity and activity fields are set per type: give
 * the type when it is known. Without one (undefined), a field hidden for any type counts as hidden.
 */
export function isFieldHidden(user: FieldPermissionUser, module: FieldPermissionModule, field: string, typeId?: string | null): boolean {
  if (fieldPermissionMap(user, module, typeId)[field] === "hidden") return true;
  if (WITHOUT_TYPES.has(module) || typeId !== undefined) return false;
  const prefix = `${MODULE_SCOPE[module]}:`;
  const types = new Set((Array.isArray(user.permissionTemplates) ? user.permissionTemplates : [])
    .flatMap((template) => Object.keys(template?.permissions?.fieldPermissions ?? {}))
    .filter((scope) => scope.startsWith(prefix)));
  return [...types].some((scope) => fieldPermissionMap(user, module, scope.slice(prefix.length))[field] === "hidden");
}
