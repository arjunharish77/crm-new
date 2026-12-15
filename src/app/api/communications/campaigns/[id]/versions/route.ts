import { requireInternalUser } from "@/lib/server/auth";
import { listCampaignVersions } from "@/lib/server/communication-campaigns";
import { campaignErrorResponse, noStore } from "@/lib/server/communication-campaigns-http";

// The campaign's immutable frozen versions (number, content hash, author, time), newest first.
// Versions are created only by the submit transition.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    return noStore(await listCampaignVersions(user, id));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to load the campaign versions");
  }
}
