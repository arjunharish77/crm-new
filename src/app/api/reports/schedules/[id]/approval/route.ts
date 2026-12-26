import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { takeBackApproval } from "@/lib/server/report-schedules";

// An admin takes back the approval of a scheduled file: its next run asks again.
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return NextResponse.json(await takeBackApproval(user, id));
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "UNAUTHORIZED") return unauthorized();
    if (code === "FORBIDDEN" || code === "TENANT_CONTEXT_REQUIRED") return forbidden();
    if (code === "APPROVAL_NOT_FOUND") return userMessage("This approval already ended: it was taken back, or the schedule changed.", 404);
    if (code.startsWith("FEATURE_DISABLED")) return badRequest("Advanced Reporting is not enabled for this workspace");
    return serverError("Failed to take back the approval", error);
  }
}
