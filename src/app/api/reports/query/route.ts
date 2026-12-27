import { NextResponse } from "next/server";
import { badRequest } from "@/lib/server/http";
import { requireCurrentUser } from "@/lib/server/auth";
import { runCustomReportForTenant } from "@/lib/server/crm";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { reportQueryErrorResponse } from "@/lib/server/report-query-errors";
import {
  executeReportQueryForTenant,
  getReportQueryCatalog,
  type ReportQueryDefinition,
} from "@/lib/server/reporting-query";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
    return NextResponse.json({ objects: getReportQueryCatalog(user) });
  } catch (error) {
    return reportQueryErrorResponse(error, "Failed to fetch report query catalog");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => null);

    // A saved report by its id: someone who can only view it isn't sent its filters.
    if (typeof body?.reportId === "string") return NextResponse.json(await runCustomReportForTenant(user, body.reportId, Number(body.limit) || undefined));

    if (!body?.root || !Array.isArray(body?.fields)) {
      return badRequest("root and fields are required");
    }

    const result = await executeReportQueryForTenant(user, body as ReportQueryDefinition);
    return NextResponse.json(result);
  } catch (error) {
    return reportQueryErrorResponse(error, "Failed to execute report query");
  }
}
