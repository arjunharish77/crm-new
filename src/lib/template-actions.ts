// Permission template actions (owner decision, 16 Dec 2026: "Enforce them"). The template screen
// (Settings > Access > Roles > Permission templates) stores checkboxes per scope:
//   actions["lead"]                  -- leads
//   actions["opportunity:<typeId>"]  -- one opportunity type
//   actions["activity:<typeId>"]     -- one activity type
//   actions["application"]           -- applications
// with View / Create / Edit / Delete / Import / Export. They were saved but never enforced.
//
// The rule:
//   - A scope no template has configured (no checkbox saved for it) is not limited.
//   - Once any template has a checkbox saved for a scope, only the actions ticked there are allowed.
//   - A user's templates apply in order (sales groups, then the role's, then their own); for each
//     action, the last template that sets it wins -- the same order as field permissions.
//   - Tenant and platform admins are never limited. The role's module level still applies too:
//     an action needs both (lib/module-access.ts).

export type TemplateAction = "view" | "create" | "edit" | "delete" | "import" | "export";
export type TemplateRecordModule = "leads" | "opportunities" | "activities" | "applications";

type UserLike = {
    isTenantAdmin?: boolean | null;
    isPlatformAdmin?: boolean | null;
    permissionTemplates?: Array<{ permissions?: any }> | null;
} | null | undefined;

const ACTIONS: TemplateAction[] = ["view", "create", "edit", "delete", "import", "export"];

/** The template scope key for a module (and type), or null when the module has no scope without a type. */
export function templateScope(module: TemplateRecordModule, typeId?: string | null): string | null {
    if (module === "leads") return "lead";
    if (module === "applications") return "application";
    if (!typeId) return null;
    return module === "opportunities" ? `opportunity:${typeId}` : `activity:${typeId}`;
}

function templatesOf(user: UserLike): Array<Record<string, any>> {
    const list = Array.isArray(user?.permissionTemplates) ? user!.permissionTemplates! : [];
    return list
        .map((template) => template?.permissions?.actions)
        .filter((actions): actions is Record<string, any> => !!actions && typeof actions === "object");
}

function scopeEntry(actions: Record<string, any>, scope: string): Record<string, unknown> | null {
    const entry = actions[scope];
    if (!entry || typeof entry !== "object") return null;
    return ACTIONS.some((action) => typeof entry[action] === "boolean") ? entry : null;
}

/** True/false when a template decides this action for this scope; null when no template configures the scope. */
export function templateActionSetting(user: UserLike, scope: string, action: TemplateAction): boolean | null {
    let configured = false;
    let value: boolean | undefined;
    for (const actions of templatesOf(user)) {
        const entry = scopeEntry(actions, scope);
        if (!entry) continue;
        configured = true;
        if (typeof entry[action] === "boolean") value = entry[action] as boolean;
    }
    return configured ? value === true : null;
}

/** Whether the user's templates allow this action (admins and unconfigured scopes: always). */
export function templateAllows(user: UserLike, module: TemplateRecordModule, action: TemplateAction, typeId?: string | null): boolean {
    if (!user) return false;
    if (user.isTenantAdmin || user.isPlatformAdmin) return true;
    const scope = templateScope(module, typeId);
    if (!scope) return true;
    return templateActionSetting(user, scope, action) !== false;
}

/** Whether any of the user's templates configures any action at all (a cheap "nothing to check" test). */
export function hasTemplateActions(user: UserLike): boolean {
    if (!user || user.isTenantAdmin || user.isPlatformAdmin) return false;
    return templatesOf(user).some((actions) => Object.keys(actions).some((scope) => !!scopeEntry(actions, scope)));
}

/** Type ids (opportunity or activity types) whose scope is configured and doesn't allow this action. */
export function deniedTypeIds(user: UserLike, module: "opportunities" | "activities", action: TemplateAction): string[] {
    if (!hasTemplateActions(user)) return [];
    const prefix = module === "opportunities" ? "opportunity:" : "activity:";
    const scopes = new Set<string>();
    for (const actions of templatesOf(user)) for (const scope of Object.keys(actions)) if (scope.startsWith(prefix) && scopeEntry(actions, scope)) scopes.add(scope);
    return [...scopes].filter((scope) => templateActionSetting(user, scope, action) === false).map((scope) => scope.slice(prefix.length));
}

/**
 * The types a person's screens may name: those whose records they may see, and those they may add records of
 * (27 Dec 2026). No screen shows a record of another type, so nothing needs its name.
 */
export function nameableTypes<T extends { id: string }>(user: UserLike, module: "opportunities" | "activities", types: readonly T[]): T[] {
    const hidden = new Set(deniedTypeIds(user, module, "view").filter((id) => !templateAllows(user, module, "create", id)));
    return hidden.size ? types.filter((type) => !hidden.has(type.id)) : [...types];
}

const VERB: Record<TemplateAction, string> = { view: "seeing", create: "creating", edit: "changing", delete: "deleting", import: "importing", export: "exporting" };
const NOUN: Record<TemplateRecordModule, string> = { leads: "leads", opportunities: "opportunities", activities: "activities", applications: "applications" };

/** The message shown when a template refuses an action. */
export function templateDeniedMessage(module: TemplateRecordModule, action: TemplateAction, typeLabel?: string | null): string {
    const what = typeLabel ? `${typeLabel} ${module === "opportunities" ? "opportunities" : "activities"}` : module === "leads" || module === "applications" ? NOUN[module] : `this type of ${module === "opportunities" ? "opportunity" : "activity"}`;
    return `Your access doesn't allow ${VERB[action]} ${what}. Ask an admin if you need it.`;
}

const EXPORTED_MODULE: Record<string, TemplateRecordModule> = { lead: "leads", opportunity: "opportunities", stage: "opportunities", activity: "activities", application: "applications" };

/**
 * Whether a file listing these kinds of records (a custom report, the records behind a metric) may be made:
 * the Export action is needed for each kind in it. Such a file can't leave single types out, so a type
 * whose Export is off stops it.
 */
export function mayExportRecords(user: UserLike, objects: Array<string | null | undefined>): boolean {
    const modules = new Set(objects.flatMap((object) => (object && EXPORTED_MODULE[object] ? [EXPORTED_MODULE[object]] : [])));
    return [...modules].every((module) => (module === "leads" || module === "applications" ? templateAllows(user, module, "export") : deniedTypeIds(user, module, "export").length === 0));
}
