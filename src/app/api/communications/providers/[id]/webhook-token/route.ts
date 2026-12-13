import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { rotateCommunicationProviderWebhookTokenForTenant } from "@/lib/server/communications";
import { forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";

// A new webhook URL for one connector (the old one stops working at once), e.g. after it leaked.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return NextResponse.json(await rotateCommunicationProviderWebhookTokenForTenant(user, id));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "COMMUNICATION_PROVIDER_NOT_FOUND") return notFound("Connector not found");
    return serverError("Failed to replace the webhook URL", error);
  }
}
