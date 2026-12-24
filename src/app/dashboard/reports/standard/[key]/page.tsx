"use client";

import { useState } from "react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { inbuiltReportOption } from "@/lib/report-catalog";
import { isOwnReportAddress } from "../../_components/report-filter-bar";
import { InbuiltReportsSection } from "../../_components/report-sections";

// Reports › a standard report (decision 30): the report on its own page, run when it opens.
export default function StandardReportPage() {
    const { key } = useParams<{ key: string }>();
    // Changing a filter writes the address itself. When it changes any other way (a row or figure was
    // opened, or Back was pressed), the report starts again from the new address.
    const address = useSearchParams().toString();
    const [opened, setOpened] = useState({ address, count: 0 });
    if (opened.address !== address) setOpened({ address, count: opened.count + (isOwnReportAddress(address) ? 0 : 1) });
    const option = inbuiltReportOption(key);
    if (!option) {
        return <ErrorState title="Report not found" description="It may have been renamed or removed." action={<Button variant="outline" asChild><Link href="/dashboard/reports">All reports</Link></Button>} />;
    }
    return (
        <div className="@container/reports min-w-0 pb-5">
            <InbuiltReportsSection key={`${key}:${opened.count}`} option={option} address={address} />
        </div>
    );
}
