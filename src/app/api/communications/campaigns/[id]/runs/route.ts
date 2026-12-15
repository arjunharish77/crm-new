import { requireInternalUser } from "@/lib/server/auth";
import { listCampaignRuns } from "@/lib/server/communication-campaign-ab";
import { campaignErrorResponse, noStore } from "@/lib/server/communication-campaigns-http";

// P3 WP-3F/3I: the campaign's runs (occurrences, A/B remainders, resends) with kind, parent, status, counts
// and A/B facts. Either email-campaign right.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    return noStore(await listCampaignRuns(user, id));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to load the campaign's sends");
  }
}
