import { requireInternalUser } from "@/lib/server/auth";
import { previewResend, requestResend } from "@/lib/server/communication-campaign-ab";
import { campaignErrorResponse, noStore, readJson } from "@/lib/server/communication-campaigns-http";

// P3 WP-3I (P3-Q11): resend a finished send to apparent non-openers (or non-clickers). Unlimited, each a new
// run linked to this one, at least 24 hours after the latest send of the family, tracked marketing only, with
// the caveat acknowledged; eligibility (Do not Email, suppression) is re-checked at send; it shares this run's
// budget (P3-12). GET ?basis=NOT_OPENED|NOT_CLICKED previews (caveat, earliest time, estimated recipients,
// what blocks it); POST { basis, sendAt?, acknowledgeCaveat: true } creates it. "Email campaigns: Manage".
export async function GET(request: Request, { params }: { params: Promise<{ id: string; runId: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id, runId } = await params;
    return noStore(await previewResend(user, id, runId, new URL(request.url).searchParams.get("basis")));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to prepare the resend");
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string; runId: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id, runId } = await params;
    return noStore(await requestResend(user, id, runId, await readJson(request)), 201);
  } catch (error) {
    return campaignErrorResponse(error, "Failed to schedule the resend");
  }
}
