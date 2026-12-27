import { NextResponse } from "next/server";
import { legacyCampaignErrorResponse } from "@/lib/server/marketing-campaign-http";
import { requireTenantAdmin } from "@/lib/server/auth";
import { launchMarketingCampaignForTenant } from "@/lib/server/marketing-communications";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return NextResponse.json(await launchMarketingCampaignForTenant(user, id));
  } catch (error) {
    const refused = legacyCampaignErrorResponse(error);
    if (refused) return refused;
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Marketing is not enabled for this workspace");
    return serverError("Failed to launch campaign", error);
  }
}
