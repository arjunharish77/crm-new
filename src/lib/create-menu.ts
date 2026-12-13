import type { RecordDefaults } from "@/lib/contextual-defaults";

// The header's Create menu: which record types this user can create here.
export type CreateMenuItemId = "lead" | "opportunity" | "task" | "activity" | "case" | "application";
export function createMenuItems(input: { canWrite: (module: string) => boolean; opportunityEnabled: boolean; serviceDeskEnabled: boolean; applicationsAllowed: boolean }): CreateMenuItemId[] {
    const items: CreateMenuItemId[] = [];
    if (input.canWrite("leads")) items.push("lead");
    if (input.canWrite("opportunities") && input.opportunityEnabled) items.push("opportunity");
    if (input.canWrite("tasks")) items.push("task");
    if (input.canWrite("activities")) items.push("activity");
    if (input.serviceDeskEnabled) items.push("case");
    if (input.applicationsAllowed) items.push("application");
    return items;
}

export function taskCreateHref(defaults: RecordDefaults): string {
    const params = new URLSearchParams({ create: "1" });
    if (defaults.leadId) params.set("leadId", defaults.leadId);
    if (defaults.opportunityId) params.set("opportunityId", defaults.opportunityId);
    return `/dashboard/tasks?${params.toString()}`;
}
