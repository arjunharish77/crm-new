import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { buildClickToCallPayloadForTenant } from "@/lib/server/crm";
import { badRequest } from "@/lib/server/http";
import { Answered, route } from "@/lib/server/route";

// No `once`: the answer of a call from some minutes ago must never stand for a new one. Two presses are one call because
// of the ten seconds in telephony-just-called.ts.
export const POST = route(
  {
    guard: requireCurrentUser, body: "json", failed: "Failed to build click-to-call payload",
    words: { unreadable: "Phone number is required" },
    onError: (error) => (error instanceof Error && error.message === "PHONE_NUMBER_REQUIRED" ? badRequest("This record has no phone number to call.") : null),
  },
  async ({ user, body: sent }) => {
    const body = sent as Record<string, unknown> | null;
    // A number, or the record to call (lead, opportunity, or a call to call back): the server then
    // dials the stored number, so a user who may not see phone numbers can still call.
    if (!body?.phoneNumber && !body?.toNumber && !body?.leadId && !body?.opportunityId && !body?.callLogId) return badRequest("Phone number is required");
    const payload = await buildClickToCallPayloadForTenant(user, body).catch((error) => {
      // Only a call-back by call id gets this message; any other refusal keeps its own handling.
      if (body?.callLogId && error instanceof Error && (error.message === "CALL_LOG_NOT_FOUND" || error.message === "FORBIDDEN")) throw new Answered(badRequest("This call can't be called back."));
      throw error;
    });
    if (payload.provider === "plivo" && payload.executed && !payload.success && !payload.blocked) {
      return NextResponse.json({ error: (payload.providerResponse as any)?.error ?? "Plivo could not start the call", callLogId: payload.callLogId }, { status: 502 });
    }
    return payload;
  },
);
