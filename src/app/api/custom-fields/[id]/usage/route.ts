import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { getCustomFieldUsageForTenant } from "@/lib/server/custom-field-usage";
import { forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";

// Where a custom field is used and how many records have a value in it, asked before it is deleted.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    return NextResponse.json(await getCustomFieldUsageForTenant(user, id));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    if (error instanceof Error && error.message === "CUSTOM_FIELD_NOT_FOUND") return notFound("This field doesn't exist any more");
    return serverError("Failed to check where a custom field is used", error);
  }
}
