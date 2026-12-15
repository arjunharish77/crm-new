import { NextResponse } from "next/server";
import { legacyCampaignErrorResponse } from "@/lib/server/marketing-campaign-http";
import { requireTenantAdmin } from "@/lib/server/auth";
import { assertLegacyCampaign, getMarketingCampaignForTenant, upsertMarketingCampaignForTenant } from "@/lib/server/marketing-communications";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const campaign = await getMarketingCampaignForTenant(user, id);
    if (!campaign) return NextResponse.json({ message: "Campaign not found" }, { status: 404 });
    // P3 WP-3A: an engine (COMM_V1) campaign is managed at /api/communications/campaigns.
    assertLegacyCampaign(campaign);
    return NextResponse.json(campaign);
  } catch (error) {
    const refused = legacyCampaignErrorResponse(error);
    if (refused) return refused;
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch marketing campaign", error);
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    return NextResponse.json(await upsertMarketingCampaignForTenant(user, { ...body, id }));
  } catch (error) {
    const refused = legacyCampaignErrorResponse(error);
    if (refused) return refused;
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Marketing Communications module is disabled for this tenant");
    return serverError("Failed to update marketing campaign", error);
  }
}
