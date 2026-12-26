import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { listApprovedSchedules } from "@/lib/server/report-schedules";

// Schedules whose files with sensitive columns go out without asking, for an admin to check or take back.
export async function GET(request: Request) {
  try {
    return NextResponse.json(await listApprovedSchedules(await requireTenantAdmin(request)));
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "UNAUTHORIZED") return unauthorized();
    if (code === "FORBIDDEN" || code === "TENANT_CONTEXT_REQUIRED") return forbidden();
    if (code.startsWith("FEATURE_DISABLED")) return badRequest("Advanced Reporting is not enabled for this workspace");
    return serverError("Failed to fetch approved report schedules", error);
  }
}
