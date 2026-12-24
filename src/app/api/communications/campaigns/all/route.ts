import { requireInternalUser } from "@/lib/server/auth";
import { listCampaignDirectory, parseDirectoryQuery } from "@/lib/server/campaign-directory";
import { campaignErrorResponse, noStore } from "@/lib/server/communication-campaigns-http";

// Every campaign this person may open, email and messages together (owner decision Q3, 23 Dec 2026).
// ?q=&channel=EMAIL|WHATSAPP|SMS&status=draft|review|ready|sending|sent|ended&page=&pageSize=. Read-only.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return noStore(await listCampaignDirectory(user, parseDirectoryQuery(new URL(request.url).searchParams)));
  } catch (error) {
    return campaignErrorResponse(error, "Failed to load the campaigns");
  }
}
