import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, tooManyRequests, unauthorized, userMessage } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { revealCallUpdateUrlsForTenant } from "@/lib/server/telephony-call-update-token";
import { hasTelephonyAdminAccess } from "@/lib/server/telephony-secret-view";

// The audited reveal of the private call-update URL and routing lookup URL (G5 review fix 7). They
// share one token. Admin-only (same rule as the settings route), Telephony module required, 5 a
// minute per user, a REVEAL row before every answer that carries them, never cached.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasTelephonyAdminAccess(user)) return forbidden("You don't have permission to view the call-update URL");
    if (!user.tenantId) return badRequest("A workspace is required");
    const limit = await checkRateLimit({ key: `telephony-url-reveal:${user.id}`, limit: 5, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many reveals. Wait a minute and try again.", limit.resetSeconds || 60);
    return NextResponse.json(await revealCallUpdateUrlsForTenant(user), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "TELEPHONY_CALL_UPDATE_TOKEN_NOT_SET") return userMessage("There is no call-update URL yet. Save the phone system once.", 404);
    if (error instanceof Error && error.message === "TELEPHONY_CALL_UPDATE_TOKEN_UNREADABLE") return userMessage("The saved call-update URL can't be read. Use Get a new URL to make a new one.", 409);
    return serverError("Failed to reveal the call-update URL", error);
  }
}
