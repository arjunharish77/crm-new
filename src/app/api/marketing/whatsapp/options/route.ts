import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { legacyCampaignErrorResponse } from "@/lib/server/marketing-campaign-http";
import { whatsAppCampaignOptions } from "@/lib/server/marketing-whatsapp";
import { assertTenantModule } from "@/lib/server/module-entitlements";

// What a WhatsApp campaign can be sent with through the workspace's own account: its numbers and the
// approved templates the CRM can send. `available: false` when WhatsApp is off or nothing is connected.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    await assertTenantModule(user, "MARKETING");
    return NextResponse.json(await whatsAppCampaignOptions(user));
  } catch (error) {
    const refused = legacyCampaignErrorResponse(error);
    if (refused) return refused;
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Marketing Communications module is disabled for this tenant");
    return serverError("Failed to load the WhatsApp options", error);
  }
}
