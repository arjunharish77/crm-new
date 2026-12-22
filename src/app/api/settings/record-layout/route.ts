import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { hasDispositionAdminAccess } from "@/lib/server/disposition-admin";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { getRecordLayoutForTenant, updateRecordLayoutForTenant } from "@/lib/server/record-layout";

// Lead Details / Opportunity Details and the Disposition form's read-only fields (22 Dec 2026).
// Everyone in the workspace reads it (the record pages and the Disposition form show it); only
// workspace admins change it. Field permissions still apply where the values are shown: the record
// APIs mask hidden fields before they reach the page.
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    return NextResponse.json(await getRecordLayoutForTenant(user));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load the record details settings", error);
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    if (!hasDispositionAdminAccess(user)) return forbidden("Only workspace admins can change which fields are shown");
    const body = await request.json().catch(() => null);
    return NextResponse.json(await updateRecordLayoutForTenant(user, body ?? {}));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to save the record details settings", error);
  }
}
