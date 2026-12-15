import { NextResponse } from "next/server";
import { legacyCampaignErrorResponse } from "@/lib/server/marketing-campaign-http";
import { requireTenantAdmin } from "@/lib/server/auth";
import { listMarketingCampaignsForTenant, upsertMarketingCampaignForTenant } from "@/lib/server/marketing-communications";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return NextResponse.json(await listMarketingCampaignsForTenant(user));
  } catch (error) {
    const refused = legacyCampaignErrorResponse(error);
    if (refused) return refused;
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch marketing campaigns", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    if (!body?.name) return badRequest("Campaign name is required");
    // Create only: a new campaign always gets a server-chosen ID (edits use PUT /campaigns/:id).
    const { id: _ignored, ...input } = body;
    return NextResponse.json(await upsertMarketingCampaignForTenant(user, input));
  } catch (error) {
    const refused = legacyCampaignErrorResponse(error);
    if (refused) return refused;
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Marketing Communications module is disabled for this tenant");
    return serverError("Failed to save marketing campaign", error);
  }
}
