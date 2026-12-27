import { NextResponse } from "next/server";
import { requireCurrentUser, requireTenantAdmin } from "@/lib/server/auth";
import {
  createOpportunityTypeConfigForTenant,
  describeOpportunityTypeUsage,
  getOpportunityTypeUsageForTenant,
  opportunityTypeInUseMessage,
} from "@/lib/server/admin-modules";
import { listOpportunityTypesForTenant } from "@/lib/server/crm";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { nameableTypes } from "@/lib/template-actions";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    // Use crm.ts version which handles null tenantId for platform admins
    const types = nameableTypes(user, "opportunities", await listOpportunityTypesForTenant(user));
    // How much each type holds, for the settings cards. Workspace-wide totals, so admins only.
    if (!user.tenantId || !(user.isTenantAdmin || user.isPlatformAdmin)) return NextResponse.json(types);
    const usage = await getOpportunityTypeUsageForTenant(user);
    return NextResponse.json(types.map((type: { id: string }) => {
      const count = usage.get(type.id);
      // Why it can't be deleted, or null when it can.
      return { ...type, _count: count, deleteBlocked: count && describeOpportunityTypeUsage(count) ? opportunityTypeInUseMessage(count) : null };
    }));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }

    return serverError("Failed to fetch opportunity types", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const body = await request.json().catch(() => null);
    if (!body?.name) return badRequest("Name is required");
    const created = await createOpportunityTypeConfigForTenant(user, body);
    return NextResponse.json(created);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    if (error instanceof Error && error.message === "PROGRAM_NOT_FOUND") {
      return badRequest("Selected program was not found for this workspace");
    }

    return serverError("Failed to create opportunity type", error);
  }
}
