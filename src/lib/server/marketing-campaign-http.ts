import { NextResponse } from "next/server";
import { WhatsAppCampaignError } from "@/lib/whatsapp/campaigns";

// Communications P3 WP-3A: the stable refusals the legacy /api/marketing/campaigns routes add.
// - CAMPAIGN_ENGINE_MISMATCH: the campaign is an engine (COMM_V1) campaign; it is managed at
//   /api/communications/campaigns (one path per campaign).
// - LEGACY_EMAIL_CAMPAIGNS_MOVED: the workspace's email campaigns key is on, so legacy email campaigns
//   can't be created, launched or resumed any more.
// - CAMPAIGN_SELF_APPROVAL: the author or the person who asked for a review tried to approve or reject it (P3-F2).
// - CAMPAIGN_STATUS_CHANGED: someone else changed the status meanwhile.
// - AUDIENCE_*: the view or list was deleted, or neither this person nor the campaign's author can open it.
// - TEMPLATE_NOT_APPROVED: the workspace sends only approved templates.
// - TEMPLATE_REJECTED: a rejected template never sends, whatever that setting says.
const LEGACY_CAMPAIGN_REFUSALS: Record<string, { status: number; message: string }> = {
  CAMPAIGN_ENGINE_MISMATCH: { status: 409, message: "This campaign is an email campaign on the Communications engine. Open it under Communications › Campaigns." },
  LEGACY_EMAIL_CAMPAIGNS_MOVED: { status: 409, message: "Email campaigns for this workspace now run on the Communications engine. Create the campaign under Communications › Campaigns." },
  CAMPAIGN_SELF_APPROVAL: { status: 403, message: "You can't approve or reject a campaign you created or sent for review. Ask another admin, or withdraw it to Draft." },
  CAMPAIGN_STATUS_CHANGED: { status: 409, message: "Someone else changed this campaign. Reload it and try again." },
  AUDIENCE_OPPORTUNITIES_NOT_OPEN: { status: 400, message: "Your role doesn't include opportunities, so you can't send to them. Choose another audience." },
  AUDIENCE_VIEW_NOT_OPEN: { status: 400, message: "You can't open the view this campaign goes to. Choose another audience." },
  AUDIENCE_LIST_NOT_FOUND: { status: 400, message: "The list this campaign goes to was deleted. Choose another audience." },
  AUDIENCE_LIST_NOT_OPEN: { status: 400, message: "You can't open the list this campaign goes to. Choose another audience." },
  TEMPLATE_REJECTED: { status: 400, message: "This template was rejected, so it can't be sent. Correct it and save it again, then choose the new version, or choose another template." },
  TEMPLATE_NOT_APPROVED: { status: 400, message: "This template isn't approved yet. Your workspace sends only approved templates (Settings › Integrations › Email, SMS & WhatsApp)." },
};

export function legacyCampaignErrorResponse(error: unknown): NextResponse | null {
  // A campaign through the workspace's own WhatsApp account (W11): refusals come with their own words.
  if (error instanceof WhatsAppCampaignError) return NextResponse.json({ code: "USER_MESSAGE", errorCode: error.code, message: error.userMessage }, { status: error.status });
  const code = error instanceof Error ? error.message : "";
  const refusal = LEGACY_CAMPAIGN_REFUSALS[code];
  if (!refusal) return null;
  return NextResponse.json({ code: "USER_MESSAGE", errorCode: code, message: refusal.message }, { status: refusal.status });
}
