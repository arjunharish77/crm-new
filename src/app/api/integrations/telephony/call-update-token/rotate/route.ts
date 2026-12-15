import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { recordCallUpdateUrlReveal, rotateCallUpdateTokenForTenant } from "@/lib/server/telephony-call-update-token";
import { hasTelephonyAdminAccess } from "@/lib/server/telephony-secret-view";

// "Get a new URL": a new call-update/routing token. The answer is the only time the new URLs are
// sent in clear without pressing Reveal (G5 review fix 7), so it is audited as a REVEAL (reason
// rotate), rate limited (5 a minute per user) and never cached.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasTelephonyAdminAccess(user)) return forbidden("You don't have permission to manage telephony settings");
    const limit = await checkRateLimit({ key: `telephony-url-rotate:${user.id}`, limit: 5, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many new URLs. Wait a minute and try again.", limit.resetSeconds || 60);
    const { settingId, ...urls } = await rotateCallUpdateTokenForTenant(user);
    try {
      await recordCallUpdateUrlReveal(user, settingId, "rotate");
    } catch (error) {
      // Never show the URLs without their audit row. The new token stands; Reveal shows it later.
      return serverError("The URL was changed, but it can't be shown because the audit log couldn't be written. Use Reveal in a moment.", error);
    }
    return NextResponse.json(urls, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "TELEPHONY_NOT_CONFIGURED") return badRequest("Save the phone system settings before rotating the call-update URL");
    return serverError("Failed to rotate the call-update URL", error);
  }
}
