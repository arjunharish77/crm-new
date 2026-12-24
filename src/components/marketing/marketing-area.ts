import type { PageTab } from "@/components/common/page-tabs";

export type AreaTab = "journeys" | "costs" | "compliance" | "analytics";

/** The page's tabs for this person; journeys and the rest have their own rights. */
export function marketingTabs(access: { journeys: boolean; messages: boolean }): PageTab<AreaTab>[] {
    return [
        ...(access.journeys ? [{ value: "journeys" as const, label: "Journeys" }] : []),
        ...(access.messages ? [{ value: "costs" as const, label: "Costs & ROI" }, { value: "compliance" as const, label: "Senders and opt-outs" }, { value: "analytics" as const, label: "Delivery" }] : []),
    ];
}

/** Where an old campaigns address goes now (owner decision Q3, 23 Dec 2026), or null to stay here. */
export function movedCampaignAddress(search: string): string | null {
    const params = new URLSearchParams(search);
    const campaignId = params.get("campaignId");
    if (campaignId) return `/dashboard/marketing/campaigns/${encodeURIComponent(campaignId)}`;
    return params.get("tab") === "campaigns" ? "/dashboard/communications/campaigns" : null;
}
