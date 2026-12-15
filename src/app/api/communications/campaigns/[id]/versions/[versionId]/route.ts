import { requireInternalUser } from "@/lib/server/auth";
import { getCampaignVersion } from "@/lib/server/communication-campaigns";
import { campaignErrorResponse, noStore } from "@/lib/server/communication-campaigns-http";

// One frozen version with its content.
export async function GET(request: Request, { params }: { params: Promise<{ id: string; versionId: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id, versionId } = await params;
    return noStore(await getCampaignVersion(user, id, versionId));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to load the campaign version");
  }
}
