"use client";

import { PageHeader } from "@/components/layout/page-header";
import { SegmentComparisonSection } from "../_components/report-sections";

export default function CompareSegmentsPage() {
    return (
        <div className="@container/reports min-w-0 pb-5">
            <PageHeader title="Compare two groups" description="Two groups of leads or opportunities side by side, such as two sources." backHref="/dashboard/reports" backLabel="Reports" />
            <SegmentComparisonSection />
        </div>
    );
}
