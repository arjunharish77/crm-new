import { requireInternalUser } from "@/lib/server/auth";
import { getCampaignAudience } from "@/lib/server/communication-audiences";
import { audienceErrorResponse } from "@/lib/server/communication-audiences-http";
import { noStore } from "@/lib/server/communication-campaigns-http";

// Communications P3 WP-3D: a campaign's frozen audience definition (approved version, else current), its
// snapshot state and its latest runs' expansion counts by reason. Manage or Approve right; this workspace
// only (another workspace's id answers 404). No addresses are returned.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    return noStore(await getCampaignAudience(user, id));
  } catch (error) {
    return audienceErrorResponse(error, "Failed to load the campaign audience");
  }
}
