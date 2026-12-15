import { requireInternalUser } from "@/lib/server/auth";
import { CampaignServiceError } from "@/lib/server/communication-campaigns";
import { campaignErrorResponse, noStore } from "@/lib/server/communication-campaigns-http";
import { audienceErrorResponse } from "@/lib/server/communication-audiences-http";
import { AudienceServiceError } from "@/lib/server/communication-audiences";
import { estimateCampaign } from "@/lib/server/communication-campaign-estimate";

// Communications P3 WP-3G (built with WP-3O): the dry run and cost estimate for the campaign's current
// draft: eligibility breakdown (WP-3D preview), estimated credits (1 per recipient) and, for workspace
// admins, the amount at the price version in force and the balance; whether the balance is enough for
// everyone with "Email campaigns: Manage". Read-only: nothing is written, reserved or sent. no-store.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    return noStore(await estimateCampaign(user, id));
  } catch (error) {
    if (error instanceof AudienceServiceError) return audienceErrorResponse(error, "Failed to estimate the campaign");
    if (error instanceof CampaignServiceError) return campaignErrorResponse(error, "Failed to estimate the campaign");
    return campaignErrorResponse(error, "Failed to estimate the campaign");
  }
}
