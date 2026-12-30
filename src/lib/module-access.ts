// Role module permissions, enforced on the server (decided 2026-10-03; they used to only hide a
// few menu items). One rule, shared by the API (lib/server/auth.ts) and the UI:
//
//   none  -- the module's API answers 403 and its screens are hidden
//   read  -- reads only
//   write -- create and edit
//   full  -- everything, including delete
//
// A module a role doesn't mention is allowed (that's how roles worked before enforcement, and
// several seeded roles set only some modules). Tenant and platform admins are never limited.
// Portals is the one exception (owner, 30 Dec 2026): a role that says nothing about it has no access (`whenUnset`).
// Permission templates override the role module by module, in the same order as field
// permissions: sales-group templates, then the role's template, then the user's own.

import { templateAllows } from "./template-actions";

export type ModuleLevel = "none" | "read" | "write" | "full";
export type ModuleNeed = "read" | "write" | "full";

export type PermissionModule = {
    key: string; label: string; description: string; apiPrefixes: string[]; apiExceptions?: string[];
    // What each level means for this module, where the general wording doesn't fit, and what
    // "not set" means (Voice bots: use, not manage).
    /** The level of a role that doesn't mention this module. Left out: not limited. */
    whenUnset?: ModuleLevel;
    levelLabels?: Partial<Record<ModuleLevel | "unset", { label: string; description: string }>>;
};

export const PERMISSION_MODULES: PermissionModule[] = [
    { key: "leads", label: "Leads", description: "Leads and lead lists", apiPrefixes: ["/api/leads", "/api/lead-lists"] },
    { key: "opportunities", label: "Opportunities", description: "Opportunities", apiPrefixes: ["/api/opportunities"] },
    { key: "activities", label: "Activities", description: "Calls, meetings and other logged activities", apiPrefixes: ["/api/activities"] },
    { key: "tasks", label: "Tasks", description: "Tasks and team queues", apiPrefixes: ["/api/tasks", "/api/task-queues"] },
    { key: "views", label: "Views", description: "Saved views and their filters", apiPrefixes: ["/api/saved-views"] },
    { key: "reports", label: "Reports", description: "Reports and metrics", apiPrefixes: ["/api/reports", "/api/metrics", "/api/calculated-metrics"] },
    { key: "dashboard", label: "Dashboards", description: "Dashboards and their widgets (My day is always available)", apiPrefixes: ["/api/dashboard-filters", "/api/dashboard-layouts", "/api/dashboard-tabs", "/api/dashboard-widgets"] },
    { key: "forms", label: "Forms", description: "Lead capture forms (filling in forms on a record is always allowed)", apiPrefixes: ["/api/forms"], apiExceptions: ["/api/forms/available"] },
    { key: "automations", label: "Automations", description: "Automation workflows", apiPrefixes: ["/api/automation-v2", "/api/automations"] },
    { key: "payouts", label: "Payouts", description: "Payouts, cycles, disputes and partner invoices", apiPrefixes: ["/api/payouts", "/api/payout-cycles", "/api/payout-disputes", "/api/payout-settings", "/api/partner-invoices"] },
    { key: "partners", label: "Partners", description: "Partner management (partners' own portal is unaffected)", apiPrefixes: ["/api/partners"], apiExceptions: ["/api/partners/me"] },
    { key: "admin", label: "Admin & Settings", description: "Full makes the role a workspace admin", apiPrefixes: [] },
    { key: "integrations", label: "Integrations", description: "Full allows managing the phone system", apiPrefixes: [] },
    {
        key: "voiceBots", label: "Voice bots", description: "AI voice bots: starting bot calls, and building bots", apiPrefixes: ["/api/voice-bots"],
        levelLabels: {
            unset: { label: "Not set (use)", description: "Can start bot calls on records they can see, not build bots" },
            none: { label: "No access", description: "No bot calls or bot settings" },
            read: { label: "View bot calls", description: "Can see bot calls and results, not start them" },
            write: { label: "Use", description: "Can start bot calls on records they can see" },
            full: { label: "Manage", description: "Can also build bots, their knowledge, numbers and providers" },
        },
    },
    {
        // Who may open which ticket is decided per ticket (lib/server/internal-tickets/access.ts); this only says what
        // a person may start: raising one, and assigning one. The routes check the level themselves.
        key: "internalTickets", label: "Internal Tickets", description: "Tickets staff raise to each other", apiPrefixes: ["/api/internal-tickets"],
        levelLabels: {
            unset: { label: "Not set (raise and assign)", description: "Can raise tickets, answer them, and assign the ones their team handles" },
            none: { label: "No access", description: "No Internal Tickets at all" },
            read: { label: "Answer only", description: "Can work on tickets given to them, not raise or assign any" },
            write: { label: "Raise", description: "Can also raise tickets, not assign them to someone else" },
            full: { label: "Raise and assign", description: "Can also assign a ticket their team handles to someone else, with a reason" },
        },
    },
    {
        // The routes check the level themselves (lib/server/portals/access.ts). Publishing to live and refunds are for
        // workspace admins, whatever a role says.
        key: "portals", label: "Portals", description: "The websites where people apply, and what they send in", apiPrefixes: ["/api/portals"], whenUnset: "none",
        levelLabels: {
            unset: { label: "Not set (no access)", description: "No Portals at all, until this is set" },
            none: { label: "No access", description: "No Portals at all" },
            read: { label: "Work on submissions", description: "Can open submissions of leads they can see, check files and answer questions" },
            write: { label: "Build", description: "Can also build pages and forms and put them on staging, not on live" },
            full: { label: "Manage", description: "Can also change portal settings, web addresses, fees and testers. Only admins publish to live" },
        },
    },
];

// The workspace modules (Settings › Workspace › Modules; the platform catalog's keys) each part of a role
// depends on. When one of them is switched off for the workspace, that part is closed to everyone in it,
// whatever the role says. One list, read by the export rules (src/lib/server/exports.ts) and by the Access
// check page (src/lib/server/access-review.ts); it used to live only inside exports.ts (owner decision 26,
// 25 Dec 2026). A part with no entry depends on no workspace module as a whole (Reports has its own entry
// below: the Access check marks it, the export rules don't).
export const ROLE_MODULE_WORKSPACE_MODULES: Readonly<Record<string, readonly string[]>> = {
    opportunities: ["OPPORTUNITIES"],
    forms: ["FORMS"],
    automations: ["AUTOMATIONS"],
    payouts: ["PAYOUTS", "PARTNERS"],
    partners: ["PARTNERS"],
    voiceBots: ["VOICE_BOT"],
    internalTickets: ["INTERNAL_TICKETS"],
    portals: ["PORTALS"],
};

// Reports is switched off by a module too, but not everything of it stops (owner's answer of 26 Dec 2026: the
// Access check says "Off for this workspace (dashboard counts stay on)"). Checked against the server's own
// functions (scripts/access-review-smoke.ts): a dashboard's own counts of leads, opportunities and activities go
// on, and the list of saved metrics still opens; every report, every widget drawn from one and the value of
// a saved metric is refused. Kept apart from the list above, because the export rules read that one and would
// then refuse the files filed under Reports that aren't reports (cases, applications, the call list).
export const ROLE_MODULE_PARTLY_OFF: Readonly<Record<string, { module: string; stays: string; note: string }>> = {
    reports: {
        module: "REPORTS", stays: "dashboard counts stay on",
        note: "With Reports off, dashboards still count leads, opportunities and activities. Reports, widgets drawn from a report and the values of saved metrics are off.",
    },
};

/** The workspace modules a part of a role needs switched on ([] when it needs none). */
export function workspaceModulesOf(roleModule: string | null | undefined): readonly string[] {
    return roleModule && Object.prototype.hasOwnProperty.call(ROLE_MODULE_WORKSPACE_MODULES, roleModule) ? ROLE_MODULE_WORKSPACE_MODULES[roleModule] : [];
}

/** Levels of modules that a role has to name before anybody gets in. */
const WHEN_UNSET: Readonly<Record<string, ModuleLevel>> = Object.fromEntries(PERMISSION_MODULES.flatMap((entry) => entry.whenUnset ? [[entry.key, entry.whenUnset]] : []));

const RANK: Record<ModuleLevel, number> = { none: 0, read: 1, write: 2, full: 3 };

function isLevel(value: unknown): value is ModuleLevel {
    return value === "none" || value === "read" || value === "write" || value === "full";
}

type UserLike = {
    isTenantAdmin?: boolean | null;
    isPlatformAdmin?: boolean | null;
    role?: { permissions?: any } | string | null;
    permissionTemplates?: Array<{ permissions?: any }> | null;
};

// The role's module levels with templates applied. Only modules that are set appear.
export function effectiveModuleLevels(user: UserLike | null | undefined): Record<string, ModuleLevel> {
    const levels: Record<string, ModuleLevel> = {};
    const role = user?.role && typeof user.role === "object" ? user.role : null;
    const sources = [role?.permissions?.modules, ...(Array.isArray(user?.permissionTemplates) ? user!.permissionTemplates!.map((template) => template?.permissions?.modules) : [])];
    for (const modules of sources) {
        if (!modules || typeof modules !== "object") continue;
        for (const [key, value] of Object.entries(modules as Record<string, unknown>)) {
            if (isLevel(value)) levels[key] = value;
            else if (value === false) levels[key] = "none";
        }
    }
    // A permission template that doesn't allow viewing leads (template actions, 16 Dec 2026) closes the
    // Leads module like "No access": its screens, its API and every other module check.
    if (user && !templateAllows(user, "leads", "view")) levels.leads = "none";
    return levels;
}

export function canUseModule(user: UserLike | null | undefined, key: string, need: ModuleNeed = "read", levels = effectiveModuleLevels(user)) {
    if (!user) return false;
    if (user.isTenantAdmin || user.isPlatformAdmin) return true;
    const level = levels[key] ?? WHEN_UNSET[key];
    if (!level) return true;
    return RANK[level] >= RANK[need];
}

/** What the server lets this person do with a saved report: only its owner or an admin may change it. */
export function savedReportRights(user: (UserLike & { id?: string | null }) | null | undefined, report?: { createdBy?: string | null } | null) {
    const mine = !!user && (!!user.isTenantAdmin || !!user.isPlatformAdmin || (!!user.id && report?.createdBy === user.id));
    return {
        create: canUseModule(user, "reports", "write"),
        change: mine && canUseModule(user, "reports", "write"),
        remove: mine && canUseModule(user, "reports", "full"),
    };
}

function matchesPrefix(pathname: string, prefix: string) {
    return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function permissionModuleForPath(pathname: string): PermissionModule | null {
    for (const entry of PERMISSION_MODULES) {
        if (!entry.apiPrefixes.some((prefix) => matchesPrefix(pathname, prefix))) continue;
        if (entry.apiExceptions?.some((prefix) => matchesPrefix(pathname, prefix))) return null;
        return entry;
    }
    return null;
}

// POST endpoints that only read (run a query, preview, record that something was opened,
// make a download link) or only change what the caller sees (their own starred reports).
const READ_ONLY_POSTS = [/^\/api\/reports\/query$/, /^\/api\/reports\/favourites$/, /\/open$/, /^\/api\/saved-views\/preview-share$/, /^\/api\/partner-invoices\/[^/]+\/signed-url$/];

export function moduleNeedForRequest(method: string, pathname: string): ModuleNeed {
    const verb = method.toUpperCase();
    // Answering a ticket needs no more than opening it; raising and assigning are checked by their own routes.
    if (matchesPrefix(pathname, "/api/internal-tickets") || matchesPrefix(pathname, "/api/portals")) return "read";
    if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS") return "read";
    if (verb === "POST" && READ_ONLY_POSTS.some((pattern) => pattern.test(pathname))) return "read";
    if (verb === "DELETE") return "full";
    return "write";
}

// The module and level a request needs, or null when no module permission applies.
export function moduleRequirementForRequest(method: string, pathname: string): { module: PermissionModule; need: ModuleNeed } | null {
    const entry = permissionModuleForPath(pathname);
    return entry ? { module: entry, need: moduleNeedForRequest(method, pathname) } : null;
}

// Screens per module, so a page the role can't use says so instead of looking empty.
const MODULE_PAGES: Array<[string, string]> = [
    ["/dashboard/leads", "leads"],
    ["/dashboard/lists", "leads"],
    ["/dashboard/opportunities", "opportunities"],
    ["/dashboard/activities", "activities"],
    ["/dashboard/tasks", "tasks"],
    ["/dashboard/views", "views"],
    ["/dashboard/reports", "reports"],
    ["/dashboard/forms", "forms"],
    ["/dashboard/automations-v2", "automations"],
    ["/dashboard/internal-tickets", "internalTickets"],
    ["/dashboard/portals", "portals"],
];

export function permissionModuleForPage(pathname: string): PermissionModule | null {
    const match = MODULE_PAGES.find(([prefix]) => matchesPrefix(pathname, prefix));
    return match ? PERMISSION_MODULES.find((entry) => entry.key === match[1]) ?? null : null;
}
