import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { activityRange } from "@/lib/security-activity";
import { listExportActivity } from "@/lib/server/export-activity";

// Settings > Security & compliance > Export activity: one page of the list. Workspace admins only,
// read-only. Facts about each export, never the exported data (see export-activity.ts).
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const params = new URL(request.url).searchParams;
    const page = await listExportActivity(
      user,
      activityRange({ from: params.get("from"), before: params.get("before") }),
      { userId: params.get("person") || null, module: params.get("what") || null },
      { page: params.get("page"), pageSize: params.get("limit") },
    );
    return NextResponse.json(page, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to load export activity", error);
  }
}
