"use client";

import { useEffect, useMemo } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarClock, Plus, Sigma } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { ListToolbar } from "@/components/common/list-toolbar";
import { Button } from "@/components/ui/button";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { LIBRARY_GROUP_NAMES, ReportLibrary, ReportLibrarySkeleton, libraryGroups, setOpenReportGroups, useOpenReportGroups, type LibraryReport } from "@/components/reports/report-library";
import { openInbuiltReports } from "@/lib/report-catalog";
import { canViewMetrics } from "@/lib/navigation-access";
import { canSeeReport } from "@/lib/report-access";
import { useModuleAccess } from "@/hooks/use-module-access";
import { useReportFavourites } from "@/hooks/use-report-favourites";
import { useUrlState } from "@/hooks/use-url-state";
import { useAuth } from "@/providers/auth-provider";
import { CustomReportsSection } from "./_components/report-sections";

const TABS = [
    { value: "standard", label: "Standard reports" },
    { value: "saved", label: "Saved reports" },
] as const;

// Compare segments is a standard report with its own page (decision 30).
const COMPARE: LibraryReport = { value: "segment_comparison", label: "Compare two groups", category: "Sales", description: "Two groups of leads or opportunities side by side, such as two sources or two owners.", href: "/dashboard/reports/compare" };

// Reports › Library (UI/UX plan decision 30): find a standard or saved report and open it on its
// own page. Builder, schedules and metrics have their own pages too.
export default function ReportsLibraryPage() {
    const router = useRouter();
    const { user } = useAuth();
    const [tab, setTab] = usePageTab(TABS, "standard");
    // In the address, so Back from a report finds the same list.
    const [search, setSearch] = useUrlState<string>("q", "");
    const { favourites, setStar, loaded: favouritesLoaded } = useReportFavourites();

    // Old links: scheduled-report emails (?report=<key>, ?report=custom:<id>), global search
    // (?reportId=) and the Create menu (?create=1) open the new pages.
    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        const report = params.get("report");
        const reportId = params.get("reportId");
        if (report?.startsWith("custom:")) router.replace(`/dashboard/reports/custom/${report.slice("custom:".length)}`);
        else if (report) router.replace(`/dashboard/reports/standard/${encodeURIComponent(report)}`);
        else if (reportId) router.replace(`/dashboard/reports/custom/${reportId}`);
        else if (params.get("create") === "1") router.replace("/dashboard/reports/new");
    }, [router]);

    const can = useModuleAccess();
    // Only what this person can open: their role allows it and its module is on.
    const standard = useMemo<LibraryReport[]>(() => [
        ...openInbuiltReports(user).map((option) => ({ ...option, href: `/dashboard/reports/standard/${option.value}` })),
        ...(canSeeReport(user as any, COMPARE.value) ? [COMPARE] : []),
    ], [user]);
    const groups = useMemo(() => libraryGroups(standard, favourites.standard, search), [standard, favourites.standard, search]);
    // Groups fold and this browser remembers which were open; a search shows every match.
    const openGroups = useOpenReportGroups();
    const allOpen = groups.every((group) => openGroups.includes(group.name));

    return (
        <div className="@container/reports min-w-0 pb-5">
            <PageHeader
                title="Reports"
                description="Ready-made reports, and the ones your team has built."
                primaryAction={can("reports", "write") ? <Button asChild><Link href="/dashboard/reports/new"><Plus className="size-4" />New report</Link></Button> : undefined}
                secondaryActions={<>
                    <Button variant="outline" asChild><Link href="/dashboard/reports/schedules"><CalendarClock className="size-4" />Schedules</Link></Button>
                    {canViewMetrics(user) ? <Button variant="outline" asChild><Link href="/dashboard/reports/metrics"><Sigma className="size-4" />Metrics</Link></Button> : null}
                    {/* The list of saved reports; every report has its own Export. */}
                    {tab === "saved" ? <QueueExportButton moduleName="REPORTS" label="Export this list" /> : null}
                </>}
            />
            <PageTabs tabs={TABS} value={tab} onChange={setTab} label="Reports" className="mb-4" />
            <div role="tabpanel" aria-labelledby={`tab-${tab}`}>
                {tab === "saved" ? <CustomReportsSection favourites={favourites.saved} onStar={setStar} /> : (
                    <div className="space-y-3">
                        <ListToolbar
                            search={{ value: search, onChange: setSearch, placeholder: "Search reports", label: "Search standard reports", inputId: "reports-search" }}
                            actions={search.trim() || groups.length < 2 ? undefined : <Button variant="outline" size="sm" onClick={() => setOpenReportGroups(allOpen ? [] : LIBRARY_GROUP_NAMES)}>{allOpen ? "Close all groups" : "Open all groups"}</Button>}
                        />
                        {/* Starred reports go first, so the list waits until they are known (a moment, and
                            only on the first visit) instead of rearranging itself when they arrive. */}
                        {favouritesLoaded || !user
                            ? <ReportLibrary groups={groups} favourites={favourites.standard} onToggleFavourite={(key) => setStar(key, !favourites.standard.includes(key))} search={search} />
                            : <ReportLibrarySkeleton groups={groups} search={search} />}
                    </div>
                )}
            </div>
        </div>
    );
}
