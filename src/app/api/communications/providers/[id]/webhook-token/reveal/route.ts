import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { revealCommunicationProviderWebhookUrlForTenant } from "@/lib/server/communications";
import { forbidden, notFound, serverError, tooManyRequests, unauthorized, userMessage } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";

const REVEALS_PER_MINUTE = 5;

// The audited reveal of one messaging connector's full delivery-webhook URL (its path carries the
// token), G5 §3.6. Workspace or platform admins only (the same rule as the provider routes), 5 a
// minute per user, and the REVEAL rows are written before the URL is returned. Never cached.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const limit = await checkRateLimit({ key: `comm-provider-webhook-reveal:${user.id}`, limit: REVEALS_PER_MINUTE, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many reveals. Wait a minute and try again.", limit.resetSeconds || 60);
    return NextResponse.json(await revealCommunicationProviderWebhookUrlForTenant(user, id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only workspace admins can view a connector's webhook URL");
    if (error instanceof Error && error.message === "COMMUNICATION_PROVIDER_NOT_FOUND") return notFound("Connector not found");
    if (error instanceof Error && error.message === "COMMUNICATION_PROVIDER_WEBHOOK_NOT_SET") return userMessage("This connector has no webhook URL yet. Use New URL to make one.", 404);
    if (error instanceof Error && error.message === "COMMUNICATION_PROVIDER_WEBHOOK_UNREADABLE") return userMessage("The saved webhook URL can't be read. Use New URL to make a new one.", 409);
    return serverError("Failed to reveal the webhook URL", error);
  }
}
