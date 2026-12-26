import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { getImportJobReportForTenant } from "@/lib/server/crm";
import { recordDirectDownload } from "@/lib/server/download-audit";

// P3 WP-3M: the downloadable report of one CSV import: every row's outcome (created, updated, skipped,
// failed, not processed) with its reason and do-not-contact notes. Every cell is CSV-safe (csv-safe.ts:
// a cell starting with = + - @ is written as text). Admins only, like the other import job routes.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const report = await getImportJobReportForTenant(user, id);
    if (!report) return NextResponse.json({ message: "Import not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
    // Shown in Settings › Security & compliance › Export activity (owner decision 10, 25 Dec 2026).
    await recordDirectDownload(user, "IMPORT_REPORT", report.id);
    const filename = `import-report-${report.module.toLowerCase()}-${report.id.replace(/[^A-Za-z0-9-]/g, "").slice(0, 8)}.csv`;
    return new Response(report.csv, {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    return serverError("Failed to download the import report", error);
  }
}
