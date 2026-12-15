import { requireInternalUser } from "@/lib/server/auth";
import { getCampaignAbResults } from "@/lib/server/communication-campaign-ab";
import { campaignErrorResponse, noStore } from "@/lib/server/communication-campaigns-http";

// P3 WP-3I: A/B results per test run: the predeclared metric and window, per-variant recipients, messages,
// delivered, unique opens/clicks, the rate on each variant's own denominator and the difference from A, with
// the fixed caveats. No significance claims. Either email-campaign right.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    return noStore(await getCampaignAbResults(user, id));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to load the A/B results");
  }
}
