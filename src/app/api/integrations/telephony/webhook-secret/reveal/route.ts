import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, tooManyRequests, unauthorized, userMessage } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { hasTelephonyAdminAccess, revealTelephonyWebhookSecret } from "@/lib/server/telephony-secret-view";

const REVEALS_PER_MINUTE = 5;

// The audited "Reveal" of the phone system's webhook signing secret (G5 Q4). Admin-only (same rule
// as the settings route), Telephony module required, 5 a minute per user, and every answer that
// carries the secret has a REVEAL audit row written first. Never cached.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasTelephonyAdminAccess(user)) return forbidden("You don't have permission to view the webhook signing secret");
    if (!user.tenantId) return badRequest("A workspace is required");
    const limit = await checkRateLimit({ key: `telephony-secret-reveal:${user.id}`, limit: REVEALS_PER_MINUTE, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many reveals. Wait a minute and try again.", limit.resetSeconds || 60);
    const result = await revealTelephonyWebhookSecret(user);
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "TELEPHONY_WEBHOOK_SECRET_NOT_SET") return userMessage("No signing secret has been created yet. Use Create secret first.", 404);
    if (error instanceof Error && error.message === "TELEPHONY_WEBHOOK_SECRET_UNREADABLE") return userMessage("The saved signing secret can't be read. Rotate it to create a new one.", 409);
    return serverError("Failed to reveal the webhook signing secret", error);
  }
}
