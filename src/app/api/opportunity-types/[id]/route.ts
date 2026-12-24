import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import {
  deleteOpportunityTypeConfigForTenant,
  OpportunityTypeInUseError,
  updateOpportunityTypeConfigForTenant,
} from "@/lib/server/admin-modules";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    const body = await request.json().catch(() => null);
    const updated = await updateOpportunityTypeConfigForTenant(user, id, body ?? {});
    return NextResponse.json(updated);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    if (error instanceof Error && error.message === "PROGRAM_NOT_FOUND") return badRequest("Selected program was not found for this workspace");
    return serverError("Failed to update opportunity type", error);
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    await deleteOpportunityTypeConfigForTenant(user, id);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    // USER_MESSAGE: shown as written. The counts let the page offer Deactivate instead.
    if (error instanceof OpportunityTypeInUseError) return NextResponse.json({ code: "USER_MESSAGE", message: error.message, usage: error.usage }, { status: 409 });
    return serverError("Failed to delete opportunity type", error);
  }
}
