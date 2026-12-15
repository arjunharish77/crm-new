import { requireInternalUser } from "@/lib/server/auth";
import { requestCampaignTransition } from "@/lib/server/communication-campaigns";
import { campaignErrorResponse, noStore, readJson } from "@/lib/server/communication-campaigns-http";

// Guarded state transitions (spec §6 /campaigns/:id/{approve,schedule,pause,resume,cancel}, as one route):
// { action: submit | approve | reject | withdraw | reopen | schedule | launch | pause | resume | cancel,
//   expectedLockVersion, reason?, requestApproval? }. approve/reject need "Email campaigns: Approve" and
// refuse the campaign's author or submitter; the rest need "Email campaigns: Manage". launch ("send now")
// re-checks everything a run start checks (422 VALIDATION_FAILED with the reason) and creates one run that
// the WP-3F execution job sends; pause / cancel / resume control the campaign's runs (P3 WP-3F).
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    return noStore(await requestCampaignTransition(user, id, await readJson(request)));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to change the email campaign");
  }
}
