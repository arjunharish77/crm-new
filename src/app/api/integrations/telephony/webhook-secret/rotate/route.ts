import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { hasTelephonyAdminAccess, recordTelephonySecretReveal } from "@/lib/server/telephony-secret-view";
import { rotateTelephonyWebhookSecret } from "@/lib/server/telephony-webhook";

// Creates or rotates the signing secret. The answer is the ONLY time the new secret is sent in
// clear without pressing Reveal (G5 Q4), so it is audited as a REVEAL and never cached.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasTelephonyAdminAccess(user)) return forbidden("You don't have permission to manage telephony settings");
    // Review fix: rotations are rate limited like reveals (each one shows a secret once).
    const limit = await checkRateLimit({ key: `telephony-secret-rotate:${user.id}`, limit: 5, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many rotations. Wait a minute and try again.", limit.resetSeconds || 60);
    const { settingId, ...result } = await rotateTelephonyWebhookSecret(user);
    try {
      await recordTelephonySecretReveal(user, { settingId, field: "webhookSecret", reason: "rotate" });
    } catch (error) {
      // Never show a secret without its audit row. The rotation itself stands; Reveal shows it later.
      return serverError("The secret was rotated, but it can't be shown because the audit log couldn't be written. Use Reveal in a moment.", error);
    }
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "TELEPHONY_NOT_CONFIGURED") return badRequest("Configure telephony settings before rotating the webhook secret");
    return serverError("Failed to rotate telephony webhook secret", error);
  }
}
