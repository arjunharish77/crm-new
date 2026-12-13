import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { hasIntegrationsAccess, INTEGRATIONS_FORBIDDEN_MESSAGE } from "@/lib/server/integrations-access";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { isPhoneFormat } from "@/lib/phone-formats";
import { subscriptionWebhookSamples } from "@/lib/server/webhook-samples";

// One sample per event type, built by the same code that builds real deliveries.
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasIntegrationsAccess(user)) return forbidden(INTEGRATIONS_FORBIDDEN_MESSAGE);
    if (!user.tenantId) return badRequest("A workspace is required");
    await assertTenantModule(user, "DATA_PLATFORM");
    const requested = new URL(request.url).searchParams.get("phoneFormat") ?? "E164";
    if (!isPhoneFormat(requested)) return badRequest("Select a valid phone output format.");
    return NextResponse.json({ samples: await subscriptionWebhookSamples(user.tenantId, requested) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to build webhook samples", error);
  }
}
