import { NextResponse } from "next/server";
import { legacyCampaignErrorResponse } from "@/lib/server/marketing-campaign-http";
import { requireTenantAdmin } from "@/lib/server/auth";
import { sendMarketingCampaignTestForTenant } from "@/lib/server/marketing-communications";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { WhatsAppError } from "@/lib/server/whatsapp/access";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    // `leadId`: "Send a test to one of my leads", for a campaign through the workspace's own WhatsApp account.
    const leadId = typeof body?.leadId === "string" && body.leadId ? body.leadId : null;
    if (!body?.recipient && !leadId) return badRequest("Test recipient is required");
    return NextResponse.json(await sendMarketingCampaignTestForTenant(user, id, body.recipient ? String(body.recipient) : "", leadId, typeof body?.requestKey === "string" ? body.requestKey : null));
  } catch (error) {
    const refused = legacyCampaignErrorResponse(error);
    if (refused) return refused;
    // The chat's own refusals (WhatsApp off for this person, sending too fast, the number isn't this person's team's), in its words.
    if (error instanceof WhatsAppError) return userMessage(error.userMessage, error.status);
    if (error instanceof Error && error.message === "TEST_RECIPIENT_REQUIRED") return badRequest("Test recipient is required");
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "TEMPLATE_NOT_APPROVED") return badRequest("This template isn't approved yet. Your workspace sends only approved templates (Settings › Integrations › Email, SMS & WhatsApp).");
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Marketing Communications module is disabled for this tenant");
    return serverError("Failed to queue test send", error);
  }
}
