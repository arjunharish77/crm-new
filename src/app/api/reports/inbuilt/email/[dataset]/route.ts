import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";
import { EmailReportError, emailReportCsv, getEmailReportForTenant } from "@/lib/server/comm-email-reports";

// Communications P2 WP-M: the basic tenant email reports (datasets email_messages, email_delivery,
// email_credits, email_suppressions; registry src/lib/communication-reports/datasets.ts).
// GET ?from=YYYY-MM-DD&to=YYYY-MM-DD&groupBy=<dimension>[&format=csv]
// Under /api/reports, so requireCurrentUser enforces the role's Reports module level; the dataset
// adds the workspace-wide rule (Tenant Admin or all-records access; credits and suppressions: Tenant
// Admin). The workspace comes from the session only. CSV cells go through csvQuotedCell.
const noStore = { "Cache-Control": "no-store" };

export async function GET(request: Request, { params }: { params: Promise<{ dataset: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { dataset } = await params;
    const url = new URL(request.url);
    const report = await getEmailReportForTenant(user as never, dataset, url.searchParams);
    if (url.searchParams.get("format") === "csv") {
      const filename = `${report.reportKey}-${report.window.from}-to-${report.window.to}.csv`;
      return new NextResponse(emailReportCsv(report), {
        headers: { ...noStore, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${filename}"`, "X-Content-Type-Options": "nosniff" },
      });
    }
    return NextResponse.json(report, { headers: noStore });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Reports are not enabled for this workspace.");
    if (error instanceof EmailReportError) {
      if (error.code === "NOT_FOUND") return notFound("Report not found");
      return forbidden("Only workspace admins, or people who can see all records, can open email reports.");
    }
    return serverError("Failed to load the email report", error);
  }
}
