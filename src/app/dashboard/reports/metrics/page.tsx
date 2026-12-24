"use client";

import { ErrorState } from "@/components/common/error-state";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { canViewMetrics } from "@/lib/navigation-access";
import { useAuth } from "@/providers/auth-provider";
import { CalculatedMetricsSection, MetricsSection } from "../_components/report-sections";

export default function ReportMetricsPage() {
    const { user } = useAuth();
    return (
        <div className="@container/reports min-w-0 pb-5">
            <PageHeader title="Metrics" description="Figures you define once and use in dashboards." backHref="/dashboard/reports" backLabel="Reports" />
            {user && !canViewMetrics(user) ? <ErrorState kind="permission" /> : <SettingsSections label="Metric section" urlKey="metric" sections={[
                { id: "metrics", label: "Metrics", content: <MetricsSection /> },
                { id: "calculated", label: "Calculated metrics", content: <CalculatedMetricsSection /> },
            ]} />}
        </div>
    );
}
