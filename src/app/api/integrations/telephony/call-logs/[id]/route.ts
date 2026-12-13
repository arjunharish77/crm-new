import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getCallLogForUser } from "@/lib/server/call-log-access";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

// The status of one call (the active-call tracker polls this until the call ends).
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    return NextResponse.json(await getCallLogForUser(user, id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "CALL_LOG_NOT_FOUND") return badRequest("Call not found");
    if (error instanceof Error && (error.message === "FORBIDDEN" || error.message.startsWith("MODULE_DISABLED"))) return forbidden("You can't see this call");
    return serverError("Failed to load the call", error);
  }
}
