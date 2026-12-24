// The one Campaigns list (owner decision Q3, 23 Dec 2026): every campaign from the email campaigns in
// Communications (engine COMM_V1) and the message campaigns (engine LEGACY: WhatsApp, SMS and older
// email). Browser-safe: the page, the API and the tests share these names and rules.

export type CampaignChannel = "EMAIL" | "WHATSAPP" | "SMS";
export type CampaignEngine = "COMM_V1" | "LEGACY";

export const CAMPAIGN_CHANNEL_LABELS: Record<CampaignChannel, string> = { EMAIL: "Email", WHATSAPP: "WhatsApp", SMS: "SMS" };

export type CampaignStatusGroup = "draft" | "review" | "ready" | "sending" | "sent" | "ended";

export const CAMPAIGN_STATUS_GROUPS: ReadonlyArray<{ value: CampaignStatusGroup; label: string; statuses: readonly string[] }> = [
  { value: "draft", label: "Draft", statuses: ["DRAFT"] },
  { value: "review", label: "Waiting for approval", statuses: ["VALIDATING", "PENDING_APPROVAL"] },
  { value: "ready", label: "Approved or scheduled", statuses: ["APPROVED", "SCHEDULED"] },
  { value: "sending", label: "Sending or paused", statuses: ["RUNNING", "PAUSED"] },
  { value: "sent", label: "Sent", statuses: ["COMPLETED", "PARTIAL"] },
  { value: "ended", label: "Rejected, failed or cancelled", statuses: ["REJECTED", "FAILED", "CANCELLED"] },
];

export type DirectoryCampaign = {
  id: string;
  name: string;
  engine: CampaignEngine;
  channel: CampaignChannel;
  status: string;
  subject: string | null;
  audienceType: string | null;
  /** People in the audience, once it has been worked out. */
  audience: number | null;
  /** Messages sent so far; null before anything was sent. */
  sent: number | null;
  sentAt: string | null;
  plannedAt: string | null;
  /** A repeating email campaign. */
  repeats: boolean;
  updatedAt: string;
};

/** ok: listed. off: not available to this person. failed: could not be read just now. */
export type CampaignSourceState = "ok" | "off" | "failed";

export type CampaignDirectory = {
  campaigns: DirectoryCampaign[];
  total: number;
  /** Campaigns per status for the current search and channel, before the status filter. */
  statusCounts: Record<string, number>;
  sources: { email: CampaignSourceState; messages: CampaignSourceState };
};

/** The page that can open this campaign (B7). */
export function campaignHref(campaign: { id: string; engine: CampaignEngine }): string {
  const base = campaign.engine === "COMM_V1" ? "/dashboard/communications/campaigns" : "/dashboard/marketing/campaigns";
  return `${base}/${encodeURIComponent(campaign.id)}`;
}

const AUDIENCE_LABELS: Record<string, string> = { LEAD_LIST: "Lead list", SAVED_VIEW: "View", MANUAL: "Typed-in recipients", FILTER: "Filtered leads", OPPORTUNITY: "Filtered opportunities" };

export function audienceTypeLabel(type: string | null | undefined): string {
  return (type && AUDIENCE_LABELS[type]) || "Not chosen";
}
