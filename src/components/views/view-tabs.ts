import type { SmartViewTab } from "@/types/smart-views";

/** The tabs with the one at `from` moved to `to`; unchanged when there is nowhere to go. */
export function moveTabTo<Tab>(tabs: Tab[], from: number, to: number): Tab[] {
    if (from < 0 || from >= tabs.length || to < 0 || to >= tabs.length) return tabs;
    const next = [...tabs];
    next.splice(to, 0, ...next.splice(from, 1));
    return next;
}

type Persona = "ADMIN" | "MANAGER" | "REP" | "PARTNER";
type Viewer = { id?: string; isTenantAdmin?: boolean; isPlatformAdmin?: boolean; role?: string | { permissions?: any } | null } | null;

function viewPersona(user: Viewer): Persona {
    const permissions = user?.role && typeof user.role === "object" ? user.role.permissions : null;
    if (permissions?.isPartnerRole) return "PARTNER";
    if (user?.isTenantAdmin || user?.isPlatformAdmin) return "ADMIN";
    if (permissions?.recordAccess === "TEAM") return "MANAGER";
    return "REP";
}

/**
 * The view that opens first (round-2 plan wave 3, C9): the person's own default, else one set by someone
 * else on a view shared with them, else the first view. Among several, the default for this person's
 * persona comes before the general one.
 */
export function defaultViewId(views: Array<{ id: string; ownerId?: string; isDefault?: boolean; defaultPersona?: Persona | null }>, user: Viewer): string | null {
    const persona = viewPersona(user);
    const opens = (list: typeof views) => list.find((view) => view.isDefault && view.defaultPersona === persona) ?? list.find((view) => view.isDefault && !view.defaultPersona);
    return (opens(views.filter((view) => !!user?.id && view.ownerId === user.id)) ?? opens(views) ?? views[0])?.id ?? null;
}

const FIRST_TAB_USERS = [
    { module: "LEADS", label: "Leads", users: "Campaigns, journeys and reports" },
    { module: "OPPORTUNITIES", label: "Opportunities", users: "Campaigns, journeys and reports" },
    { module: "ACTIVITIES", label: "Activities", users: "Reports" },
] as const;

/**
 * Anything built on a view reads its first tab of one record type (marketing-journeys.ts,
 * communication-audience-records.ts, reporting-query.ts), so with two of them the order matters.
 */
export function firstTabNoteFor(tabs: Pick<SmartViewTab, "name" | "module">[]): string | null {
    const notes = FIRST_TAB_USERS.flatMap(({ module, label, users }) => {
        const same = tabs.filter((tab) => tab.module === module);
        return same.length > 1 ? [`${users} that use this view take its first ${label} tab, "${same[0].name.trim() || label}".`] : [];
    });
    return notes.length ? notes.join(" ") : null;
}

/**
 * What a screen reader hears after a tab's name: its record type, unless the name already says it
 * (a tab called "Leads" read "Leads Leads 28"), and "records" after a count that is a number.
 */
export function tabSpokenParts(name: string, typeLabel: string, count: string | undefined): { type: string | null; countUnit: string | null } {
    const same = name.trim().toLowerCase() === typeLabel.trim().toLowerCase();
    return { type: same ? null : typeLabel, countUnit: count !== undefined && /\d/.test(count) ? (count.trim() === "1" ? "record" : "records") : null };
}
