import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { listSchedulesWithoutOwner } from "@/lib/server/report-schedules";

// Schedules set up by people whose account is no longer active, for an admin to hand over.
export async function GET(request: Request) {
  try {
    return NextResponse.json(await listSchedulesWithoutOwner(await requireTenantAdmin(request)));
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "UNAUTHORIZED") return unauthorized();
    if (code === "FORBIDDEN" || code === "TENANT_CONTEXT_REQUIRED") return forbidden();
    if (code.startsWith("FEATURE_DISABLED")) return badRequest("Advanced Reporting is not enabled for this workspace");
    return serverError("Failed to fetch report schedules", error);
  }
}
