import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { rotateCommunicationProviderWebhookTokenForTenant } from "@/lib/server/communications";
import { forbidden, notFound, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";

const ROTATIONS_PER_MINUTE = 5;

// A new webhook URL for one connector (the old one stops working at once), e.g. after it leaked.
// The answer is the only time the new URL is sent in full without pressing Reveal (G5 §3.6), so it is
// audited as a REVEAL (reason rotate), rate limited (5 a minute per user) and never cached.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const limit = await checkRateLimit({ key: `comm-provider-webhook-rotate:${user.id}`, limit: ROTATIONS_PER_MINUTE, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many new webhook URLs. Wait a minute and try again.", limit.resetSeconds || 60);
    return NextResponse.json(await rotateCommunicationProviderWebhookTokenForTenant(user, id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "COMMUNICATION_PROVIDER_NOT_FOUND") return notFound("Connector not found");
    // Never show the URL without its audit row. The new URL stands; Reveal shows it later.
    if (error instanceof Error && error.message === "COMMUNICATION_PROVIDER_WEBHOOK_REVEAL_AUDIT_FAILED") {
      return serverError("A new webhook URL was made, but it can't be shown because the audit log couldn't be written. Use Reveal in a moment.", error);
    }
    return serverError("Failed to replace the webhook URL", error);
  }
}
