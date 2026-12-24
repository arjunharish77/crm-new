import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { handOverSchedule } from "@/lib/server/report-schedules";
import { ReportScheduleError } from "@/lib/server/reports/calls/email";

const REFUSALS: Record<string, [string, number]> = {
  SCHEDULE_NOT_FOUND: ["This schedule was already handed over or deleted.", 404],
  SCHEDULE_OWNER_INVALID: ["Choose someone with an active account in this workspace.", 400],
  SCHEDULE_REPORT_HIDDEN: ["This saved report is private or was deleted, so that person can't open it. Choose an admin, or share the report with everyone first.", 400],
  REPORT_ACCESS_DENIED: ["That person's role can't open this report. Choose someone else.", 400],
  RECIPIENTS_REQUIRED: ["Add at least one email address.", 400],
};

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    return NextResponse.json(await handOverSchedule(user, id, { ownerId: body?.ownerId, recipients: body?.recipients }));
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "UNAUTHORIZED") return unauthorized();
    if (code === "FORBIDDEN" || code === "TENANT_CONTEXT_REQUIRED") return forbidden();
    if (code.startsWith("FEATURE_DISABLED")) return badRequest("Advanced Reporting is not enabled for this workspace");
    if (error instanceof ReportScheduleError) return userMessage(error.userMessage);
    if (REFUSALS[code]) return userMessage(...REFUSALS[code]);
    return serverError("Failed to hand over the report schedule", error);
  }
}
