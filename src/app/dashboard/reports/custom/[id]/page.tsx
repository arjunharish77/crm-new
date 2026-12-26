"use client";

import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { designOf } from "@/lib/designed-report";
import { DesignedReport, type SavedReport } from "../../_components/designed-report";
import { ReportSkeleton } from "../../_components/inbuilt-reports-section";
import { isOwnReportAddress } from "../../_components/report-filter-bar";
import { CustomReportBuilder } from "../../_components/report-sections";

// Reports › a saved report (decision 30): open it, run it, change it and save. One an AI app designed (27 Dec
// 2026) opens as a report page of its own; one from the report builder opens there, as before.
export default function SavedReportPage() {
    const { id } = useParams<{ id: string }>();
    const [restored, setRestored] = useState(0);
    const [found, setFound] = useState<{ id: string; at: number; report: SavedReport | null } | null>(null);
    useEffect(() => {
        let live = true;
        // The builder has its own words for a report that is missing or can't be loaded.
        apiFetch<SavedReport>(`/reports/custom/${encodeURIComponent(id)}`)
            .then((report) => { if (live) setFound({ id, at: restored, report: designOf(report?.config) ? report : null }); })
            .catch(() => { if (live) setFound({ id, at: restored, report: null }); });
        return () => { live = false; };
    }, [id, restored]);
    // Changing a filter writes the address itself. When it changes any other way (Back, or a link to the same
    // report), the report starts again from the new address, as standard/[key]/page.tsx does.
    const address = useSearchParams().toString();
    const [opened, setOpened] = useState({ address, count: 0 });
    if (opened.address !== address) setOpened({ address, count: opened.count + (isOwnReportAddress(address) ? 0 : 1) });
    return (
        <div className="@container/reports min-w-0 pb-5">
            {found?.id !== id || found.at !== restored ? <ReportSkeleton /> : found.report ? <DesignedReport key={`${id}:${opened.count}`} report={found.report} address={address} onRestored={() => setRestored(restored + 1)} /> : <CustomReportBuilder key={id} reportId={id} />}
        </div>
    );
}
