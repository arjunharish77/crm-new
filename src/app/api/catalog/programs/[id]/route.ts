import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { deleteCatalogEntityForTenant, updateCatalogEntityForTenant } from "@/lib/repositories/catalog-postgres";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";

// Phase A, A6-1: catalog changes (universities, programs, fee plans, eligibility rules…) are
// workspace configuration -- admins only. They were open to any signed-in user, partners included.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const updated = await updateCatalogEntityForTenant(user, "programs", id, body);
    return NextResponse.json(updated);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return userMessage("Only workspace admins can change the catalog.", 403);
    if (error instanceof Error && error.message === "NAME_REQUIRED") return badRequest("Name is required");
    if (error instanceof Error && error.message === "PROGRAM_NOT_FOUND") return badRequest("Program not found");
    return serverError("Failed to update program", error);
  }
}


export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    await deleteCatalogEntityForTenant(user, "programs", id);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return userMessage("Only workspace admins can change the catalog.", 403);
    return serverError("Failed to delete program", error);
  }
}
