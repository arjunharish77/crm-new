import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { legacyCampaignErrorResponse } from "@/lib/server/marketing-campaign-http";
import { assertLegacyCampaign, getMarketingCampaignForTenant } from "@/lib/server/marketing-communications";
import { listWhatsAppCampaignRecipients, parseRecipientQuery } from "@/lib/server/marketing-whatsapp";
import { whatsAppCampaignRoute } from "@/lib/whatsapp/campaigns";

// The recipients of a campaign sent through the workspace's own WhatsApp account, a page at a time, each
// with how far its message got. Other campaigns have no such list: an empty page.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const campaign = await getMarketingCampaignForTenant(user, id, { figures: false });
    if (!campaign) return NextResponse.json({ message: "Campaign not found" }, { status: 404 });
    assertLegacyCampaign(campaign);
    const query = parseRecipientQuery(new URL(request.url).searchParams);
    if (!whatsAppCampaignRoute(campaign)) return NextResponse.json({ total: 0, page: query.page, pageSize: query.pageSize, recipients: [] });
    return NextResponse.json(await listWhatsAppCampaignRecipients(user, id, query));
  } catch (error) {
    const refused = legacyCampaignErrorResponse(error);
    if (refused) return refused;
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Marketing Communications module is disabled for this tenant");
    return serverError("Failed to load the campaign's recipients", error);
  }
}
