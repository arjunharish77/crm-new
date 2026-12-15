import { requireInternalUser } from "@/lib/server/auth";
import { createCampaign, listCampaigns } from "@/lib/server/communication-campaigns";
import { campaignErrorResponse, noStore, readJson } from "@/lib/server/communication-campaigns-http";

// Communications P3 WP-3A: engine (COMM_V1) email campaigns. Needs the COMMUNICATIONS_EMAIL_CAMPAIGNS
// feature (default off) and the "Email campaigns: Manage" right (reading: Manage or Approve). The
// workspace comes from the session only. Legacy campaigns stay at /api/marketing/campaigns.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return noStore(await listCampaigns(user));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to load email campaigns");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return noStore(await createCampaign(user, await readJson(request)), 201);
  } catch (error) {
    return campaignErrorResponse(error, "Failed to create the email campaign");
  }
}
