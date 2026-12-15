import { requireInternalUser } from "@/lib/server/auth";
import { cancelCampaign, getCampaign, updateCampaign } from "@/lib/server/communication-campaigns";
import { campaignErrorResponse, noStore, readJson } from "@/lib/server/communication-campaigns-http";

// One engine campaign. Another workspace's id is 404; a legacy campaign's id is 409
// CAMPAIGN_ENGINE_MISMATCH. PATCH needs expectedLockVersion; a material edit of a submitted campaign
// sends it back to DRAFT (its approval is dropped). DELETE cancels: campaigns are never deleted.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    return noStore(await getCampaign(user, id));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to load the email campaign");
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    return noStore(await updateCampaign(user, id, await readJson(request)));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to save the email campaign");
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    return noStore(await cancelCampaign(user, id, await readJson(request)));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to cancel the email campaign");
  }
}
