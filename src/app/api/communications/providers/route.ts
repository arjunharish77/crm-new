import { NextResponse } from "next/server";

// G5 §3.6: the list carries `webhookConfigured` and `webhookUrlMasked`, never the webhook token. A
// save that creates a connector also returns its full `webhookUrl` once (audited as REVEAL).
// secretConfig follows the kept-value protocol: "********" or an absent key keeps the stored value,
// null removes a key, anything else replaces it (src/lib/server/secret-bag-merge.ts).
import { requireTenantAdmin } from "@/lib/server/auth";
import { MessagingSettingError, listCommunicationProvidersForTenant, upsertCommunicationProviderForTenant } from "@/lib/server/communications";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { SecretBagKeptError } from "@/lib/server/secret-bag-merge";

export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return NextResponse.json(await listCommunicationProvidersForTenant(user), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch communication providers", error);
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    if (!body?.channel || !body?.providerType || !body?.name) return badRequest("channel, providerType, and name are required");
    return NextResponse.json(await upsertCommunicationProviderForTenant(user, body), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof MessagingSettingError) return userMessage(error.message);
    // Kept-value protocol (G5 §3.6): refused, nothing written, never a value in the message.
    if (error instanceof SecretBagKeptError) {
      return badRequest(error.message === "SECRET_KEPT_MISSING"
        ? `The saved value of "${error.key}" is no longer there (the connector may have been changed elsewhere). Reload, then type that value again.`
        : `The saved value of "${error.key}" can't be read. Type that value again to replace it.`);
    }
    return serverError("Failed to save communication provider", error);
  }
}
