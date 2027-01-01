import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { previewExternalIntegrationPush, pushExternalIntegration } from "@/lib/repositories/external-integrations-postgres";
import { isSecretDecryptError } from "@/lib/server/secret-encryption";

type Params = {
  params: Promise<{ id: string }>;
};


export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireCurrentUser(request);
    // A partner login never pushes, whatever its role says about integrations.
    const isPartner = typeof user.role === "object" && !!user.role?.permissions?.isPartnerRole;
    if (!hasIntegrationsAccess(user) || isPartner) return forbidden("You don't have permission to trigger integration pushes");
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!body || (!body.leadId && !body.opportunityId)) {
      return badRequest("Provide a leadId and/or opportunityId to push");
    }
    // The lead and the opportunity must be ones the caller can open (checked before anything of them is
    // read: audit Jan 2027, AUTHZ-02). One that isn't reads as not found. The preview shows the fields
    // hidden from the caller as hidden; the push itself sends the real values.
    const input = { leadId: body.leadId ?? null, opportunityId: body.opportunityId ?? null };
    const result = body.dryRun
      ? await previewExternalIntegrationPush(user, id, input)
      : await pushExternalIntegration(user, id, input);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "INTEGRATION_NOT_FOUND") return badRequest("Integration not found or inactive");
    // With a code, so the push window can tell which of the two records isn't there for this person: from an
    // opportunity whose lead they can't open it then sends the opportunity alone. Missing and not theirs read the same.
    if (error instanceof Error && error.message === "LEAD_NOT_FOUND") return NextResponse.json({ code: "LEAD_NOT_FOUND", message: "Lead not found. It may have been deleted, or you may not have access to it." }, { status: 400 });
    if (error instanceof Error && error.message === "OPPORTUNITY_NOT_FOUND") return NextResponse.json({ code: "OPPORTUNITY_NOT_FOUND", message: "Opportunity not found. It may have been deleted, or you may not have access to it." }, { status: 400 });
    if (error instanceof Error && error.message === "INVALID_PAYLOAD_TEMPLATE") return badRequest("This integration's payload template is not valid JSON");
    if (isSecretDecryptError(error)) return badRequest("This integration's saved URL or credentials can't be read. Ask an admin to enter them again in Settings › Integrations");
    return serverError("Failed to push to external integration", error);
  }
}
