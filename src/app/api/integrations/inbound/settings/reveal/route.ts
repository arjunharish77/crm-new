import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { badRequest, forbidden, serverError, tooManyRequests, unauthorized, userMessage } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { revealInboundWebhookSecret } from "@/lib/server/inbound-webhooks";

const REVEALS_PER_MINUTE = 5;

// The audited "Reveal" of the inbound (lead capture / case messages) signing secret, G5 §3.6.
// Admin-only (workspace admin, platform admin or Integrations = Full, the same rule as the settings
// route), Data Platform module required, 5 a minute per user, and every answer that carries the
// secret has its REVEAL rows written first. Never cached.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasIntegrationsAccess(user)) return forbidden("You don't have permission to view the inbound webhook signing secret");
    if (!user.tenantId) return badRequest("A workspace is required");
    const limit = await checkRateLimit({ key: `inbound-secret-reveal:${user.id}`, limit: REVEALS_PER_MINUTE, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many reveals. Wait a minute and try again.", limit.resetSeconds || 60);
    const result = await revealInboundWebhookSecret(user);
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "INBOUND_WEBHOOK_SECRET_NOT_SET") return userMessage("No signing secret has been created yet. Use Create secret first.", 404);
    if (error instanceof Error && error.message === "INBOUND_WEBHOOK_SECRET_UNREADABLE") return userMessage("The saved signing secret can't be read. Rotate it to create a new one.", 409);
    return serverError("Failed to reveal the inbound webhook signing secret", error);
  }
}
