import { requireInternalUser } from "@/lib/server/auth";
import { getCampaignCalendar } from "@/lib/server/communication-campaign-schedule";
import { campaignErrorResponse, noStore } from "@/lib/server/communication-campaigns-http";

// Communications P3 WP-3E: the campaign calendar, upcoming occurrences of this workspace's scheduled
// engine campaigns plus the runs already materialised in the window. ?from=&to= are ISO 8601 instants
// with an offset (default: now .. now + 31 days; at most 92 days). Needs the COMMUNICATIONS_EMAIL_CAMPAIGNS
// feature and either email campaign right (Manage or Approve), like reading a campaign. The workspace
// comes from the session only. Read-only; no-store.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const params = new URL(request.url).searchParams;
    return noStore(await getCampaignCalendar(user, { from: params.get("from"), to: params.get("to") }));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to load the campaign calendar");
  }
}
