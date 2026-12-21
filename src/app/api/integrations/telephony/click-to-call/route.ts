import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { buildClickToCallPayloadForTenant } from "@/lib/server/crm";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";

export async function POST(request: Request) {
  let body: any = null;
  try {
    const user = await requireCurrentUser(request);
    body = await request.json().catch(() => null);
    // A number, or the record to call (lead, opportunity, or a call to call back): the server then
    // dials the stored number, so a user who may not see phone numbers can still call.
    if (!body?.phoneNumber && !body?.toNumber && !body?.leadId && !body?.opportunityId && !body?.callLogId) return badRequest("Phone number is required");
    const payload = await buildClickToCallPayloadForTenant(user, body);
    if (payload.provider === "plivo" && payload.executed && !payload.success && !payload.blocked) {
      return NextResponse.json({ error: (payload.providerResponse as any)?.error ?? "Plivo could not start the call", callLogId: payload.callLogId }, { status: 502 });
    }
    return NextResponse.json(payload);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "PHONE_NUMBER_REQUIRED") return badRequest("This record has no phone number to call.");
    // Only a call-back by call id gets this message; any other refusal keeps its own handling.
    if (body?.callLogId && error instanceof Error && (error.message === "CALL_LOG_NOT_FOUND" || error.message === "FORBIDDEN")) return badRequest("This call can't be called back.");
    return serverError("Failed to build click-to-call payload", error);
  }
}
