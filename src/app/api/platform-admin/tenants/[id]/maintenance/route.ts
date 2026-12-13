import { NextResponse } from "next/server";
import { upsertTenantMaintenanceBanner } from "@/lib/server/admin";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const result = await upsertTenantMaintenanceBanner(id, { active: !!body?.active, message: body?.message ?? null }, admin);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "TENANT_NOT_FOUND") return badRequest("Tenant not found");
    return serverError("Failed to update maintenance banner", error);
  }
}
