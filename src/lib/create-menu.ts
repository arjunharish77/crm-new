// The header's Create menu: which record types this user can create here.
export type CreateMenuItemId = "lead" | "opportunity" | "task" | "activity" | "case" | "ticket" | "application";
export function createMenuItems(input: { canWrite: (module: string) => boolean; opportunityEnabled: boolean; serviceDeskEnabled: boolean; ticketsAllowed: boolean; applicationsAllowed: boolean }): CreateMenuItemId[] {
    const items: CreateMenuItemId[] = [];
    if (input.canWrite("leads")) items.push("lead");
    if (input.canWrite("opportunities") && input.opportunityEnabled) items.push("opportunity");
    if (input.canWrite("tasks")) items.push("task");
    if (input.canWrite("activities")) items.push("activity");
    if (input.serviceDeskEnabled) items.push("case");
    if (input.ticketsAllowed) items.push("ticket");
    if (input.applicationsAllowed) items.push("application");
    return items;
}
