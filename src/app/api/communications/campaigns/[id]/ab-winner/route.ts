import { requireInternalUser } from "@/lib/server/auth";
import { decideAbWinner } from "@/lib/server/communication-campaign-ab";
import { campaignErrorResponse, noStore, readJson } from "@/lib/server/communication-campaigns-http";

// P3 WP-3I (P3-Q10): the author chooses the version sent to the held recipients:
// { action: "select", variantKey, early?, reason? } (early = before the predeclared window ends, recorded)
// or { action: "skip", reason? } (send nothing more). "Email campaigns: Manage".
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    return noStore(await decideAbWinner(user, id, await readJson(request)));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to choose the A/B version");
  }
}
