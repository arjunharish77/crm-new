import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { hasIntegrationsAccess, INTEGRATIONS_FORBIDDEN_MESSAGE } from "@/lib/server/integrations-access";
import { forbidden, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";
import { rotateInboundWebhookSecret } from "@/lib/server/inbound-webhooks";
import { checkRateLimit } from "@/lib/server/rate-limit";

const ROTATIONS_PER_MINUTE = 5;

// Creates the signing secret (when there is none) or rotates it. The answer is the ONLY time the new
// secret is sent in clear without pressing Reveal (G5 §3.6), so it is audited as a REVEAL (reason
// create or rotate), rate limited (5 a minute per user) and never cached.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasIntegrationsAccess(user)) return forbidden(INTEGRATIONS_FORBIDDEN_MESSAGE);
    const limit = await checkRateLimit({ key: `inbound-secret-rotate:${user.id}`, limit: ROTATIONS_PER_MINUTE, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many secret changes. Wait a minute and try again.", limit.resetSeconds || 60);
    const settings = await rotateInboundWebhookSecret(user);
    return NextResponse.json(settings, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    // Never show a secret without its audit row. The new secret stands; Reveal shows it later.
    if (error instanceof Error && error.message === "INBOUND_WEBHOOK_REVEAL_AUDIT_FAILED") {
      return serverError("The secret was changed, but it can't be shown because the audit log couldn't be written. Use Reveal in a moment.", error);
    }
    return serverError("Failed to rotate inbound webhook secret", error);
  }
}
