import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { getConnectorHealthForTenant } from "@/lib/server/connector-health";

// Read by Settings › Integrations › Connection health only, so by those who can open Settings.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden();
    const checks = await getConnectorHealthForTenant(user);
    return NextResponse.json({ checks, checkedAt: new Date().toISOString() });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only workspace admins can see this.");
    return serverError("Failed to fetch connector health", error);
  }
}
