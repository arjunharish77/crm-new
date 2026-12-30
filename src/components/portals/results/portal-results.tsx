"use client";

import { useMemo, useState } from "react";
import { ReportFilterBar, reportFilterParams, useReportFilters } from "@/app/dashboard/reports/_components/report-filter-bar";
import { TableSkeleton } from "@/components/common/skeletons";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { ReportView } from "@/components/reports/report-view";
import { reportExportRequest } from "@/lib/drilldown";
import type { PortalResults } from "@/lib/portals/results";
import { canSeeReport } from "@/lib/report-access";
import { REPORT_FILTER_SUPPORT } from "@/lib/report-filter-support";
import { presentReport } from "@/lib/report-presentation";
import { cn } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";
import { LoadFailed, useAnswer } from "../payments/shared";
import { ResultsFilters, type ResultsChoice } from "./results-filters";

const KEY = "portal_results", SUPPORT = REPORT_FILTER_SUPPORT[KEY];

/** From a visit to a paid fee, where people stop and who hasn't finished. The report "Portal results" shows the same. */
export function PortalResultsTab({ portalId }: { portalId: string }) {
    const { user } = useAuth(), [filters, setFilters] = useReportFilters(KEY), [choice, setChoice] = useState<ResultsChoice>({});
    const query = useMemo(() => new URLSearchParams({ ...choice, ...reportFilterParams(filters, SUPPORT) }).toString(), [choice, filters]);
    const answer = useAnswer<PortalResults>(`/portals/${encodeURIComponent(portalId)}/results${query ? `?${query}` : ""}`), data = answer.data, view = useMemo(() => (data ? presentReport(KEY, data) : null), [data]);
    return (
        <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-end gap-3">
                <ReportFilterBar support={SUPPORT} value={filters} onChange={setFilters} />
                <ResultsFilters report={data} value={choice} onChange={setChoice} />
                {/* The file is that of the report, so it goes by who may open reports. */}
                {canSeeReport(user as never, KEY) ? <div className="ml-auto"><QueueExportButton moduleName="REPORTS" filters={reportExportRequest(KEY, new URLSearchParams([...new URLSearchParams(query), ["portalId", portalId]]).toString())} disabled={!data} /></div> : null}
            </div>
            {answer.error ? <LoadFailed answer={answer} /> : !view ? <TableSkeleton rows={6} columns={5} hasToolbar={false} />
                : <div aria-busy={answer.loading} className={cn("transition-opacity", answer.loading && "opacity-60")}><ReportView view={view} emptyHint="Figures appear once people open the portal. Try other dates." /></div>}
        </div>
    );
}
