import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { campaignErrorResponse } from "@/lib/server/communication-campaigns-http";
import { datasetCatalogue } from "@/lib/server/comm-analytics-datasets";
import { ATTRIBUTION_MODEL, CAVEATS, METRIC_VERSION } from "@/lib/communication-analytics/metrics";

// Communications P3 WP-3L: the campaign analytics dataset catalogue (keys, labels, columns), the metric
// version, the attribution model and the caveats. Static metadata: reading a dataset checks access.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json({ datasets: datasetCatalogue(user), metricVersion: METRIC_VERSION, attribution: ATTRIBUTION_MODEL, caveats: CAVEATS }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return campaignErrorResponse(error, "Failed to load the campaign report list");
  }
}
