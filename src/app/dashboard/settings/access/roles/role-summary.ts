// What a role card says, in plain words. The meaning of each level is the one the server
// enforces (lib/module-access.ts); a module a role doesn't mention isn't limited.

import { PERMISSION_MODULES, type ModuleLevel } from "@/lib/module-access";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";

export type ModuleSummary = { key: string; label: string; text: string; level: ModuleLevel | "custom" | "unset" };

const LEVEL_TEXT: Record<ModuleLevel, string> = {
    none: "No access",
    read: "View only",
    write: "View, create and edit",
    full: "Full access",
};

// Permissions saved in detail ({ read: true, create: true }) instead of as one level.
const ACTION_WORDS: Array<[string[], string]> = [
    [["read", "view"], "view"],
    [["create", "add"], "create"],
    [["update", "edit", "write"], "edit"],
    [["delete", "remove"], "delete"],
    [["export"], "export"],
    [["import"], "import"],
    [["approve"], "approve"],
    [["manage"], "manage"],
];

function words(value: string) {
    const spaced = value.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
    return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function listed(items: string[]) {
    return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function isLevel(value: unknown): value is ModuleLevel {
    return value === "none" || value === "read" || value === "write" || value === "full";
}

function describeActions(actions: Record<string, unknown>) {
    const allowed = Object.keys(actions).filter((key) => actions[key] === true);
    const known = ACTION_WORDS.filter(([keys]) => keys.some((key) => allowed.includes(key))).map(([, word]) => word);
    const other = allowed.filter((key) => !ACTION_WORDS.some(([keys]) => keys.includes(key))).map((key) => words(key).toLowerCase());
    const all = [...known, ...other];
    return all.length ? words(listed(all)) : "No access";
}

function describeModule(key: string, value: unknown): ModuleSummary | null {
    const known = PERMISSION_MODULES.find((module) => module.key === key);
    const label = known?.label ?? words(key);
    // Applications is the exception: only Full or a detailed list opens it (lib/application-access.ts).
    if (key === "applications" && isLevel(value) && value !== "full") return { key, label, level: "none", text: LEVEL_TEXT.none };
    if (isLevel(value)) return { key, label, level: value, text: known?.levelLabels?.[value]?.label ?? LEVEL_TEXT[value] };
    if (value === false) return { key, label, level: "none", text: known?.levelLabels?.none?.label ?? LEVEL_TEXT.none };
    if (value && typeof value === "object" && !Array.isArray(value)) return { key, label, level: "custom", text: describeActions(value as Record<string, unknown>) };
    return null;
}

/** The modules a role sets, in the order the role form lists them, then those it leaves alone. `closed`: left alone, and shut until they are set. */
export function describeRoleModules(permissions: any): { set: ModuleSummary[]; notLimited: string[]; closed: string[] } {
    const modules = permissions?.modules && typeof permissions.modules === "object" ? (permissions.modules as Record<string, unknown>) : {};
    const keys = [...PERMISSION_MODULES.map((module) => module.key), ...Object.keys(modules).filter((key) => !PERMISSION_MODULES.some((module) => module.key === key))];
    const set = keys.map((key) => describeModule(key, modules[key])).filter((item): item is ModuleSummary => item !== null);
    const alone = PERMISSION_MODULES.filter((module) => !set.some((item) => item.key === module.key));
    return { set, notLimited: alone.filter((module) => !module.whenUnset).map((module) => module.label), closed: alone.filter((module) => module.whenUnset).map((module) => module.label) };
}

export function describeRecordAccess(permissions: any): string {
    if (permissions?.isPartnerRole || permissions?.recordAccess === "OWN") return "Own records";
    if (permissions?.recordAccess === "TEAM") return "Own and team records";
    // Anything else, including not set, is treated as all records by the server.
    return "All records";
}

export function userCountText(count: number | null | undefined) {
    const total = Number(count) || 0;
    return total === 0 ? "No users" : `${total} ${total === 1 ? "user" : "users"}`;
}

const SUMMARY_WORDS: Array<[ModuleSummary["level"], string]> = [["full", "full"], ["write", "edit"], ["read", "view only"], ["custom", "custom"], ["none", "no access"]];

/** One short line for the roles table: how many modules sit at each level. The role window has the detail. */
export function summarizeRoleAccess(permissions: any): string {
    const { set, notLimited, closed } = describeRoleModules(permissions);
    if (!set.length) return "Nothing limited";
    const parts = SUMMARY_WORDS.map(([level, word]) => [set.filter((item) => item.level === level).length, word] as const).filter(([count]) => count > 0);
    // Every module at the same level reads better as a sentence than as "14 full".
    if (parts.length === 1 && !notLimited.length && !closed.length) return { full: "Full access to everything", edit: "Can view, create and edit everything", "view only": "View only, everywhere", custom: "Custom access to every module", "no access": "No access to any module" }[parts[0][1]] ?? "";
    return [...parts.map(([count, word]) => `${count} ${word}`), ...(notLimited.length ? [`${notLimited.length} not limited`] : [])].join(" · ");
}

/** The role makes its people workspace admins: the one rule in lib/tenant-admin.ts (a partner role never does). */
export function isAdminRole(permissions: any): boolean {
    return isTenantAdminPermissions(permissions);
}
