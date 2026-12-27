import { campaignRightsFor } from "@/lib/communication-campaigns/state-machine";

// What the menu, the search and the "New" buttons show (UI review 23 Dec 2026, B5 and Q3). Each rule
// is the one the API enforces, so an entry never leads to a refusal. Pure and browser-safe; the
// APIs still check every request.

export type NavigationUser = {
    isTenantAdmin?: boolean | null;
    isPlatformAdmin?: boolean | null;
    isPartner?: boolean | null;
    role?: unknown;
    permissionTemplates?: unknown;
    hasReports?: boolean | null;
    features?: unknown;
} | null | undefined;

function rolePermissions(user: NavigationUser): Record<string, any> | null {
    const role = user?.role;
    if (!role || typeof role !== "object") return null;
    const permissions = (role as { permissions?: unknown }).permissions;
    return permissions && typeof permissions === "object" ? permissions as Record<string, any> : null;
}

export function isPartnerUser(user: NavigationUser): boolean {
    return !!user?.isPartner || !!rolePermissions(user)?.isPartnerRole;
}

export function isWorkspaceAdmin(user: NavigationUser): boolean {
    return !!user?.isTenantAdmin || !!user?.isPlatformAdmin;
}

/** The metrics page: admins, and roles with the metrics permission (assertMetricPermission "view" on the server). */
export function canViewMetrics(user: NavigationUser): boolean {
    if (isWorkspaceAdmin(user)) return true;
    const metrics = (user as { role?: { permissions?: { modules?: { metrics?: unknown } } } } | null | undefined)?.role?.permissions?.modules?.metrics;
    return metrics === "full" || (!!metrics && typeof metrics === "object" && !!((metrics as { read?: boolean }).read || (metrics as { manage?: boolean }).manage));
}

/** Somebody reports to them, so they decide on those people's points above the review limit (gamification-reviews.ts). */
export function managesPeople(user: NavigationUser): boolean {
    return !!user?.hasReports && !isPartnerUser(user);
}

/** The approval inbox: admins, people who may approve email campaigns, and managers while Gamification is on (the server asks this too). */
export function canSeeApprovals(user: NavigationUser): boolean {
    if (!user || isPartnerUser(user)) return false;
    if (isWorkspaceAdmin(user) || campaignRightsFor(user as Parameters<typeof campaignRightsFor>[0]).approve) return true;
    return managesPeople(user) && (user.features as { gamificationEnabled?: boolean } | null | undefined)?.gamificationEnabled !== false;
}

/** Journeys: admins, and roles with Marketing journeys set to Read or more (assertJourneyPermission "view"). */
export function canSeeJourneys(user: NavigationUser, journeysEnabled: boolean): boolean {
    if (!user || !journeysEnabled || isPartnerUser(user)) return false;
    if (isWorkspaceAdmin(user)) return true;
    const journeys = rolePermissions(user)?.modules?.journeys;
    return journeys === "full" || !!(journeys && typeof journeys === "object" && (journeys.read || journeys.manage));
}

/** WhatsApp, SMS and older email campaigns, their costs and delivery: admins with Marketing on (/api/marketing/campaigns). */
export function canUseMessageCampaigns(user: NavigationUser, marketingEnabled: boolean): boolean {
    return marketingEnabled && isWorkspaceAdmin(user) && !isPartnerUser(user);
}

export type CampaignAreaAccess = {
    /** The Campaigns page has something to show. */
    view: boolean;
    /** Newer email campaigns (Communications). */
    email: boolean;
    emailManage: boolean;
    /** WhatsApp, SMS and older email campaigns. */
    messages: boolean;
};

export function campaignAreaAccess(user: NavigationUser, input: { marketingEnabled: boolean; email: { campaigns: boolean; campaignManage: boolean } }): CampaignAreaAccess {
    const partner = isPartnerUser(user);
    const messages = canUseMessageCampaigns(user, input.marketingEnabled);
    const email = !partner && input.email.campaigns;
    return { view: email || messages, email, emailManage: !partner && input.email.campaignManage, messages };
}

/** Marketing & automation keeps journeys, opt-outs, delivery and costs; its name says what this person gets there. */
export function marketingAreaTitle(access: { journeys: boolean; messages: boolean }): string | null {
    if (access.journeys && access.messages) return "Journeys & costs";
    if (access.journeys) return "Journeys";
    return access.messages ? "Marketing costs" : null;
}

export type NewCampaignChannel = "EMAIL" | "WHATSAPP" | "SMS";

/**
 * Where "New campaign" goes for each channel (owner decision Q3): email opens the newer email flow,
 * WhatsApp and SMS the message flow. A workspace without the newer email campaigns keeps creating email
 * in the message flow, as before (the server refuses that once the newer one is on). Channels this
 * person can't create are left out.
 */
export function newCampaignOptions(access: CampaignAreaAccess): Array<{ channel: NewCampaignChannel; href: string }> {
    const options: Array<{ channel: NewCampaignChannel; href: string }> = [];
    if (access.emailManage) options.push({ channel: "EMAIL", href: "/dashboard/communications/campaigns/new" });
    else if (access.messages && !access.email) options.push({ channel: "EMAIL", href: "/dashboard/marketing/campaigns/new?channel=EMAIL" });
    if (access.messages) {
        options.push({ channel: "WHATSAPP", href: "/dashboard/marketing/campaigns/new?channel=WHATSAPP" });
        options.push({ channel: "SMS", href: "/dashboard/marketing/campaigns/new?channel=SMS" });
    }
    return options;
}

/** The entry to mark as current: the longest address the page sits under. Message campaigns belong to Campaigns. */
export function activeNavigationHref(pathname: string, hrefs: readonly string[]): string | null {
    if (pathname.startsWith("/dashboard/marketing/campaigns") && hrefs.includes("/dashboard/communications/campaigns")) return "/dashboard/communications/campaigns";
    return hrefs
        .filter((href) => pathname === href || (href !== "/dashboard" && href !== "/platform-admin" && pathname.startsWith(`${href}/`)))
        .sort((a, b) => b.length - a.length)[0] ?? null;
}
