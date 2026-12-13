import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { linkCallLogToLead } from "@/lib/server/call-log-access";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";

// Link an unmatched call (unknown caller) to the lead created or chosen for it.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!body?.leadId || typeof body.leadId !== "string") return badRequest("Choose the lead to link");
    return NextResponse.json(await linkCallLogToLead(user, id, body.leadId));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "CALL_LOG_NOT_FOUND") return badRequest("Call not found");
    if (error instanceof Error && error.message === "LEAD_NOT_FOUND") return badRequest("Lead not found or not accessible");
    if (error instanceof Error && error.message === "CALL_ALREADY_LINKED") return userMessage("This call is already linked to another lead.", 409);
    if (error instanceof Error && (error.message === "FORBIDDEN" || error.message.startsWith("MODULE_DISABLED"))) return forbidden("You can't change this call");
    return serverError("Failed to link the call", error);
  }
}
