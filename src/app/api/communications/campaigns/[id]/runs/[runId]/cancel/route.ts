import { requireInternalUser } from "@/lib/server/auth";
import { cancelFollowUpRun } from "@/lib/server/communication-campaign-ab";
import { campaignErrorResponse, noStore, readJson } from "@/lib/server/communication-campaigns-http";

// P3 WP-3I: cancel a resend or an A/B remainder that hasn't finished ({ reason? }). Queued messages no claim
// has taken are cancelled and their credits released; accepted or in-flight ones are never touched.
// "Email campaigns: Manage". To stop everything, cancel the campaign.
export async function POST(request: Request, { params }: { params: Promise<{ id: string; runId: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id, runId } = await params;
    return noStore(await cancelFollowUpRun(user, id, runId, await readJson(request)));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to cancel the send");
  }
}
