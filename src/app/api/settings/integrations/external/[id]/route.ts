import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { SecretBagKeptError } from "@/lib/server/secret-bag-merge";
import {
  deleteExternalIntegrationForTenant,
  ENDPOINT_URL_ERRORS,
  getExternalIntegrationForTenant,
  updateExternalIntegrationForTenant,
} from "@/lib/repositories/external-integrations-postgres";

type Params = {
  params: Promise<{ id: string }>;
};

function notFound(message = "Not found") {
  return NextResponse.json({ message }, { status: 404 });
}


export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasIntegrationsAccess(user)) return forbidden("You don't have permission to manage integrations");
    const { id } = await params;
    const integration = await getExternalIntegrationForTenant(user, id);
    if (!integration) return notFound("Integration not found");
    return NextResponse.json(integration);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch integration", error);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasIntegrationsAccess(user)) return forbidden("You don't have permission to manage integrations");
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!body) return badRequest("Invalid request body");
    const updated = await updateExternalIntegrationForTenant(user, id, body);
    if (!updated) return notFound("Integration not found");
    return NextResponse.json(updated);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "DUPLICATE_INTEGRATION_NAME") {
      return badRequest("An integration with this name already exists");
    }
    if (error instanceof Error && Object.hasOwn(ENDPOINT_URL_ERRORS, error.message)) return badRequest(ENDPOINT_URL_ERRORS[error.message]);
    if (error instanceof SecretBagKeptError) return badRequest(`No saved value to keep for ${error.key}; type it again`);
    return serverError("Failed to update integration", error);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasIntegrationsAccess(user)) return forbidden("You don't have permission to manage integrations");
    const { id } = await params;
    const deleted = await deleteExternalIntegrationForTenant(user, id);
    if (!deleted) return notFound("Integration not found");
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to delete integration", error);
  }
}
