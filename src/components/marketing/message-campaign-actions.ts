// What can be done with a message campaign (WhatsApp, SMS and older email) in its current state (UI review
// 23 Dec 2026, S4 and Q3). The server's own rule is CAMPAIGN_ALLOWED_TRANSITIONS in
// lib/server/marketing-communications.ts; tests/message-campaign-actions.test.ts keeps the two in step.

export type MessageCampaignAction = "approve" | "request_approval" | "withdraw" | "reject" | "launch" | "pause" | "resume" | "cancel";

export type MessageCampaignActionOption = { action: MessageCampaignAction; label: string; status: string; primary?: boolean; destructive?: boolean };

const OPTIONS: Record<string, MessageCampaignActionOption[]> = {
    DRAFT: [
        { action: "cancel", label: "Cancel campaign", status: "CANCELLED", destructive: true },
        { action: "request_approval", label: "Ask for approval", status: "PENDING_APPROVAL" },
        { action: "approve", label: "Approve", status: "APPROVED", primary: true },
    ],
    PENDING_APPROVAL: [
        { action: "withdraw", label: "Back to draft", status: "DRAFT" },
        { action: "reject", label: "Reject", status: "CANCELLED", destructive: true },
        { action: "approve", label: "Approve", status: "APPROVED", primary: true },
    ],
    APPROVED: [
        { action: "cancel", label: "Cancel campaign", status: "CANCELLED", destructive: true },
        { action: "withdraw", label: "Back to draft", status: "DRAFT" },
        { action: "launch", label: "Launch", status: "RUNNING", primary: true },
    ],
    SCHEDULED: [
        { action: "cancel", label: "Cancel campaign", status: "CANCELLED", destructive: true },
        { action: "launch", label: "Launch now", status: "RUNNING", primary: true },
    ],
    RUNNING: [
        { action: "cancel", label: "Cancel campaign", status: "CANCELLED", destructive: true },
        { action: "pause", label: "Pause", status: "PAUSED" },
    ],
    PAUSED: [
        { action: "cancel", label: "Cancel campaign", status: "CANCELLED", destructive: true },
        { action: "resume", label: "Resume", status: "RUNNING", primary: true },
    ],
};

export type MessageCampaignState = { status: string; createdBy?: string | null; submittedBy?: string | null; launchState?: { hold?: { reason?: string | null } | null } | null };

/** The author and the person who asked for approval can't decide it (no self-approval). */
export function isOwnReview(campaign: MessageCampaignState, userId: string | null | undefined): boolean {
    return campaign.status === "PENDING_APPROVAL" && !!userId && [campaign.createdBy, campaign.submittedBy].includes(userId);
}

export function messageCampaignActions(campaign: MessageCampaignState, userId: string | null | undefined): MessageCampaignActionOption[] {
    const options = OPTIONS[campaign.status] ?? [];
    if (isOwnReview(campaign, userId)) return options.filter((option) => option.action === "withdraw");
    // A rejected template never sends and a started campaign can't change it, so there is nothing to resume.
    if (campaign.launchState?.hold?.reason === "TEMPLATE_REJECTED") return options.filter((option) => option.action !== "resume");
    return options;
}

/** Once a campaign has started, what it sends can't change. */
export function messageCampaignLocked(status: string): boolean {
    return ["RUNNING", "PAUSED", "COMPLETED", "CANCELLED"].includes(status);
}
