import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { previewClickToCallRequest } from "@/lib/server/telephony-click-to-call";

// Builds the request the UNSAVED settings in the body would send. It never dials and never
// sends: the answer is the request with the API key and header values hidden.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasIntegrationsAccess(user)) return forbidden("You don't have permission to manage telephony settings");
    if (!user.tenantId) return badRequest("A workspace is required");
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const config = body?.config;
    if (!config || typeof config !== "object" || Array.isArray(config)) return badRequest("Send the settings to preview as config.");
    const phoneNumber = typeof body?.phoneNumber === "string" ? body.phoneNumber.trim() : "";
    if (!phoneNumber) return badRequest("Enter a phone number to preview with.");
    const result = await previewClickToCallRequest(user, config as Record<string, unknown>, {
      phoneNumber,
      leadId: typeof body?.leadId === "string" && body.leadId ? body.leadId : undefined,
      opportunityId: typeof body?.opportunityId === "string" && body.opportunityId ? body.opportunityId : undefined,
    });
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "PHONE_NUMBER_REQUIRED") return badRequest("That phone number isn't valid. Use a 10-digit number or the full number with its country code.");
    return serverError("Failed to preview the phone request", error);
  }
}
