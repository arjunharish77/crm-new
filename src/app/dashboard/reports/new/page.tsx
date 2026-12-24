"use client";

import { CustomReportBuilder } from "../_components/report-sections";

// Reports › New report (decision 30): the builder on its own page.
export default function NewReportPage() {
    return (
        <div className="@container/reports min-w-0 pb-5">
            <CustomReportBuilder />
        </div>
    );
}
