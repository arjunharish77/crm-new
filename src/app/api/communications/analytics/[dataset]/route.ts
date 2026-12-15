import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { campaignErrorResponse } from "@/lib/server/communication-campaigns-http";
import { ANALYTICS_ERROR_MESSAGES, AnalyticsError, getAnalyticsDataset } from "@/lib/server/comm-analytics-datasets";
import { datasetCsv } from "@/lib/communication-analytics/metrics";
import { writeAuditRow } from "@/lib/server/audit-write";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { safeContentDispositionFilename } from "@/lib/server/http";

// Communications P3 WP-3L: one campaign analytics dataset (comm_campaign_summary | _runs | _variants |
// _links | _financial | _attribution). ?from=&to= (YYYY-MM-DD, workspace time zone, by send date; default
// the last 30 days, at most 400), ?campaignId=, ?runId=, ?windowDays= (attribution, 1-30, default 7).
// ?format=csv downloads it: every cell through csv-safe's formula neutraliser, N/A written as "N/A",
// caveats (incl. "attributed, not caused") appended as notes; the export is audited.
// Access: an email campaign right (Manage or Approve), the feature key and MARKETING; the financial
// dataset needs a Tenant Admin. The workspace comes from the session only. no-store.
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request, context: { params: Promise<{ dataset: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { dataset } = await context.params;
    const params = new URL(request.url).searchParams;
    const format = params.get("format");
    if (format !== null && format !== "json" && format !== "csv") throw new AnalyticsError("INVALID_INPUT", "format");
    if (format === "csv") {
      const limit = await checkRateLimit({ key: `comm-analytics-export:${user.id}`, limit: 30, windowSeconds: 3600 });
      if (!limit.allowed) return NextResponse.json({ code: "USER_MESSAGE", message: "Too many exports. Try again later." }, { status: 429, headers: NO_STORE });
    }
    const result = await getAnalyticsDataset(user, dataset, params);
    if (format !== "csv") return NextResponse.json(result, { headers: NO_STORE });
    await writeAuditRow(user, {
      action: "EXPORT", entityType: "COMMUNICATION_ANALYTICS", entityId: result.key,
      extraMetadata: { rows: result.rows.length, from: result.meta.from, to: result.meta.to, campaignId: params.get("campaignId"), runId: params.get("runId") },
    });
    const csv = datasetCsv(result.columns, result.rows, result.meta.caveats);
    const filename = safeContentDispositionFilename(`${result.key}-${result.meta.from}-${result.meta.to}.csv`, "campaign-analytics.csv");
    return new Response(csv, { status: 200, headers: { ...NO_STORE, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${filename}"`, "X-Content-Type-Options": "nosniff" } });
  } catch (error) {
    if (error instanceof AnalyticsError) {
      return NextResponse.json({ code: "USER_MESSAGE", errorCode: error.code, message: ANALYTICS_ERROR_MESSAGES[error.code], ...(error.field ? { field: error.field } : {}) }, { status: error.status, headers: NO_STORE });
    }
    return campaignErrorResponse(error, "Failed to load the campaign report");
  }
}
