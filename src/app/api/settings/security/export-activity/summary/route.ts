import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { activityRange } from "@/lib/security-activity";
import { getExportSummary } from "@/lib/server/export-activity";

// Settings > Security & compliance > Export activity: the figures of the range, by person and by what
// was exported. Workspace admins only, read-only.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const params = new URL(request.url).searchParams;
    const summary = await getExportSummary(user, activityRange({ from: params.get("from"), before: params.get("before") }));
    return NextResponse.json(summary, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to load export activity", error);
  }
}
