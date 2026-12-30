"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Mail, RefreshCw, Timer } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { isCallReportKey } from "@/lib/call-report-keys";
import { CALL_REPORT_PATH, callReportLists, REPORT_HOURS_SETTING, usesClockHours } from "@/lib/call-report-presentation";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { reportExportRequest } from "@/lib/drilldown";
import { canFilterByOwnerTeam } from "@/lib/owner-team-filter";
import { canOpenInbuiltReport, reportStatus, type InbuiltReportOption } from "@/lib/report-catalog";
import { formatReportDay, presentReport } from "@/lib/report-presentation";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { PageHeader, type PageHeaderMenuItem } from "@/components/layout/page-header";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { EmailReportGroupBySelect, emailReportParams } from "@/components/communications/reports/email-report-panel";
import { WhatsAppReportFilters, whatsAppReportParams, type WhatsAppReportChoice } from "@/components/whatsapp/reports/report-filters";
import { ResultsFilters, type ResultsChoice } from "@/components/portals/results/results-filters";
import { useDrilldown } from "@/components/reports/drilldown";
import { ReportView } from "@/components/reports/report-view";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useRecordAccess } from "@/hooks/use-record-access";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { cn } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";
import { canUseModule } from "@/lib/module-access";
import { DailySummaryDialog } from "./daily-summary-dialog";
import { reportFilterSupport } from "@/lib/report-filter-support";
import { ReportFilterBar, reportFilterDates, reportFilterParams, useReportFilters } from "./report-filter-bar";

// One page for every inbuilt report (UI review 23 Dec 2026, R13–R19). It loads the report for the
// chosen dates and people, and src/lib/report-presentation.ts decides what to show from it.

type Choice = { param: string; label: string; initial: string; options: Array<[value: string, label: string]> };

const CREDIT_RULES: Choice["options"] = [
    ["FIRST_TOUCH", "All to the first touch"], ["LAST_TOUCH", "All to the last touch"], ["LINEAR", "Shared equally"], ["U_SHAPED", "Most to the first and last"],
    ["W_SHAPED", "Most to the first, middle and last"], ["TIME_DECAY", "More to recent touches"], ["CAMPAIGN_SOURCE_OVERRIDE", "Shared equally, by campaign"],
];

/** The one extra choice some reports have, besides dates and people. */
export const REPORT_CHOICES: Record<string, Choice> = {
    marketing_attribution_summary: { param: "model", label: "Credit goes", initial: "FIRST_TOUCH", options: CREDIT_RULES },
    attribution_explorer: { param: "model", label: "Credit goes", initial: "LINEAR", options: CREDIT_RULES },
    period_comparison: { param: "preset", label: "Compare", initial: "THIS_MONTH_VS_LAST", options: [["THIS_WEEK_VS_LAST", "This week and last week"], ["THIS_MONTH_VS_LAST", "This month and last month"], ["THIS_QUARTER_VS_LAST", "This quarter and last quarter"]] },
    cohort_funnel_progression: { param: "dimension", label: "Group leads by", initial: "CREATED_DATE", options: [["CREATED_DATE", "Month created"], ["SOURCE", "Source"], ["CAMPAIGN", "Campaign"], ["SCORE_BAND", "Score band"], ["OWNER", "Owner"], ["SALES_GROUP", "Sales group"], ["TEAM", "Team"]] },
    funnel_explorer: { param: "segment", label: "Compare by", initial: "SOURCE", options: [["SOURCE", "Source"], ["OWNER", "Owner"], ["OPPORTUNITY_TYPE", "Opportunity type"], ["PARTNER", "Partner"]] },
    activity_call_volume_trends: { param: "grain", label: "Show by", initial: "day", options: [["day", "Day"], ["week", "Week"], ["month", "Month"]] },
};

const ALL = "__all";

type RefreshState = { reportKey: string; scopeType: string; scopeId: string | null; status: string; lastSuccessfulAt: string | null; error: string | null; refreshIntervalMinutes: number };

export { reportExportRequest };

export function StandardReport({ option, address }: { option: InbuiltReportOption; address?: string }) {
    const { user } = useAuth();
    const { can } = useRecordAccess();
    const key = option.value;
    const support = useMemo(() => reportFilterSupport(key, user), [key, user]);
    const [filters, setFilters] = useReportFilters(key, address);
    const [choice, setChoice] = useState(REPORT_CHOICES[key]?.initial ?? "");
    const [opportunityType, setOpportunityType] = useState(ALL);
    const [ticketCategory, setTicketCategory] = useState(ALL);
    const [emailGroupBy, setEmailGroupBy] = useState<string | null>(null);
    const [portalChoice, setPortalChoice] = useState<ResultsChoice>({});
    const [whatsApp, setWhatsApp] = useState<WhatsAppReportChoice>({});
    const [report, setReport] = useState<any>(null);
    const [problem, setProblem] = useState<{ status?: number; message: string } | null>(null);
    const [loading, setLoading] = useState(true);
    const [attempt, setAttempt] = useState(0);
    const [autoRefresh, setAutoRefresh] = useState(0);
    const [refreshOpen, setRefreshOpen] = useState(false);
    const [emailOpen, setEmailOpen] = useState(false);
    const scoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    const account = user as any;
    const isAdmin = !!(account?.isTenantAdmin || account?.isPlatformAdmin || isTenantAdminPermissions(account?.role?.permissions));

    const filterParams = useMemo(() => reportFilterParams(filters, support), [filters, support]);
    const query = useMemo(() => new URLSearchParams({
        ...(REPORT_CHOICES[key] ? { [REPORT_CHOICES[key].param]: choice } : {}),
        ...(key === "funnel_conversion_by_stage" && opportunityType !== ALL ? { opportunityType } : {}),
        ...(key === "portal_results" ? portalChoice : {}),
        ...(key === "internal_tickets" && ticketCategory !== ALL ? { categoryId: ticketCategory } : {}),
        ...emailReportParams(key, emailGroupBy),
        ...whatsAppReportParams(key, whatsApp),
        ...filterParams,
    }).toString(), [key, choice, opportunityType, ticketCategory, portalChoice, emailGroupBy, whatsApp, filterParams]);

    // Runs on opening and again whenever a filter or choice changes; an answer to an older question
    // is dropped. The figures on screen stay until the new ones arrive.
    useEffect(() => {
        let live = true;
        setLoading(true);
        apiFetch<any>(query ? `${option.endpoint}?${query}` : option.endpoint)
            .then((data) => { if (live) { setReport(data); setProblem(null); } })
            .catch((error: any) => { if (live) setProblem({ status: error?.status, message: (error?.status === 403 && error?.originalMessage) || error?.message || "Try again in a moment." }); })
            .finally(() => { if (live) setLoading(false); });
        return () => { live = false; };
    }, [option.endpoint, query, attempt]);
    const reload = useCallback(() => setAttempt((value) => value + 1), []);
    useVisibleInterval(reload, autoRefresh ? autoRefresh * 60_000 : null);

    const dates = reportFilterDates(filters);
    const view = useMemo(() => (report ? presentReport(key, report, {
        from: filterParams.from, to: filterParams.to, teamId: filterParams.team, teamLists: canFilterByOwnerTeam(account),
        ownerId: filterParams.owner === "me" ? account?.id : filterParams.owner,
    }) : null), [key, report, filterParams, account]);

    // The records behind the figures open in a window, as they do from a figure or a row. An address that
    // names them (a figure opened in a new tab) opens it straight away.
    const drilldown = useDrilldown();
    const openRecords = (list: string, show: string, label: string) => {
        const { from, to } = filterParams;
        drilldown?.open(`${CALL_REPORT_PATH}/${key}?${new URLSearchParams({ range: from || to ? "CUSTOM" : "ALL_TIME", ...filterParams, list, show })}`, label);
    };
    const asked = useRef(false);
    useEffect(() => {
        if (asked.current || !filters.list || !isCallReportKey(key)) return;
        asked.current = true;
        openRecords(filters.list, filters.show ?? "all", callReportLists(key).find((item) => item.list === filters.list)?.label ?? "Records");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the address the page was opened with
    }, []);

    const definition = REPORT_CHOICES[key];
    const available: string[] | null = Array.isArray(report?.availableDimensions) ? report.availableDimensions : null;
    const choices = definition?.options.filter(([value]) => (value !== "SCORE_BAND" || scoringOn) && (key !== "cohort_funnel_progression" || !available || available.includes(value)));
    const types: Array<{ id: string; name: string }> = Array.isArray(report?.opportunityTypes) ? report.opportunityTypes : [];
    const ticketCategories: Array<{ id: string; name: string }> = key === "internal_tickets" && Array.isArray(report?.categories) ? report.categories : [];
    const denied = problem?.status === 403;
    const names = useMemo(() => Object.fromEntries((Array.isArray(report?.people) ? report.people : []).filter((row: any) => row?.personId).map((row: any) => [row.personId, String(row.person)])) as Record<string, string>, [report]);

    const menuItems: PageHeaderMenuItem[] = [
        { label: "Refresh", icon: <RefreshCw className="size-4" />, onSelect: reload, disabled: loading },
        { label: "Automatic refresh", icon: <Timer className="size-4" />, onSelect: () => setRefreshOpen(true) },
        ...(key === "counsellor_day_summary" && report?.manager && canUseModule(account as any, "reports", "write") ? [{ label: "Daily summary email", icon: <Mail className="size-4" />, onSelect: () => setEmailOpen(true) }] : []),
    ];
    const period = support?.dates ? (dates.from || dates.to ? `${dates.from ? formatReportDay(dates.from) : "The start"} to ${dates.to ? formatReportDay(dates.to) : "today"}` : "All dates") : null;

    return (
        <>
            <PageHeader
                title={option.label}
                description={option.description}
                backHref="/dashboard/reports"
                backLabel="Reports"
                meta={denied ? undefined : <span>{[period, report?.generatedAt ? `Updated ${formatWorkspaceDateTime(report.generatedAt)}` : null, autoRefresh ? `Refreshes every ${autoRefresh} min` : null].filter(Boolean).join(" · ")}</span>}
                menuItems={denied ? undefined : menuItems}
                primaryAction={denied || (["call_log", "disposition_log"].includes(key) && !can("leads", "export")) ? undefined : <QueueExportButton moduleName="REPORTS" filters={reportExportRequest(key, query)} disabled={!report} />}
            />
            {denied ? <ErrorState kind="permission" description={problem.message} action={<Button variant="outline" asChild><Link href="/dashboard/reports">All reports</Link></Button>} /> : (
                <div className="space-y-4">
                    {support || choices || emailReportParams(key, null).groupBy ? (
                        <div className="flex min-w-0 flex-wrap items-end gap-3">
                            {support ? <ReportFilterBar support={support} value={filters} onChange={setFilters} names={names} /> : null}
                            {definition && choices ? <ChoiceSelect id="report-choice" label={definition.label} value={choice} onChange={setChoice} options={choices} /> : null}
                            {key === "funnel_conversion_by_stage" && types.length > 1 ? <ChoiceSelect id="report-type" label="Opportunity type" value={opportunityType} onChange={setOpportunityType} options={[[ALL, "All types"], ...types.map((type): [string, string] => [type.id, type.name])]} /> : null}
                            {ticketCategories.length > 1 ? <ChoiceSelect id="report-ticket-category" label="Category" value={ticketCategory} onChange={setTicketCategory} options={[[ALL, "All categories"], ...ticketCategories.map((item): [string, string] => [item.id, item.name])]} /> : null}
                            {key === "portal_results" ? <ResultsFilters report={report} value={portalChoice} onChange={setPortalChoice} withPortal /> : null}
                            <EmailReportGroupBySelect reportKey={key} value={emailGroupBy} onChange={setEmailGroupBy} />
                            <WhatsAppReportFilters reportKey={key} value={whatsApp} onChange={setWhatsApp} />
                        </div>
                    ) : null}
                    {problem ? <ErrorState variant={view ? "inline" : "page"} title="This report couldn't be loaded" description={problem.message} onRetry={reload} /> : null}
                    {view ? <div aria-busy={loading} className={cn("transition-opacity", loading && "opacity-60")}>
                        <ReportView view={view} emptyHint={support?.dates ? (support.owner ? `Try other dates or another ${support.more || support.whatsapp || support.person ? "person" : "owner"}.` : "Try other dates.") : "Figures appear here once there is something to count."}>
                            {isCallReportKey(key) ? (
                                <section aria-label="Records" className="flex flex-wrap items-center gap-2">
                                    <span className="text-sm text-muted-foreground">See the records:</span>
                                    {callReportLists(key).map((item) => <Button key={item.list} type="button" variant="outline" size="sm" aria-haspopup="dialog" onClick={() => openRecords(item.list, "all", item.label)}>{item.label}</Button>)}
                                </section>
                            ) : null}
                        </ReportView>
                        {isAdmin && usesClockHours(report) ? <p className="mt-2 text-sm text-muted-foreground"><Link href={REPORT_HOURS_SETTING} className="font-medium text-primary underline-offset-4 hover:underline">Set working hours for reports</Link> so that nights and days off aren&apos;t counted.</p> : null}
                    </div>
                        : loading ? <ReportSkeleton /> : null}
                </div>
            )}
            {emailOpen ? <DailySummaryDialog reportKey={key} onClose={() => setEmailOpen(false)} /> : null}
            <RefreshDialog open={refreshOpen} onClose={() => setRefreshOpen(false)} reportKey={key} isAdmin={isAdmin} minutes={autoRefresh} onMinutes={setAutoRefresh} />
        </>
    );
}

function ChoiceSelect({ id, label, value, onChange, options }: { id: string; label: string; value: string; onChange: (value: string) => void; options: Array<[value: string, label: string]> }) {
    return (
        <div className="grid min-w-0 gap-1">
            <Label htmlFor={id} className="text-xs text-muted-foreground">{label}</Label>
            <Select value={value} onValueChange={onChange}>
                <SelectTrigger id={id} className="h-8 w-[220px] max-w-full"><SelectValue /></SelectTrigger>
                <SelectContent>{options.map(([option, text]) => <SelectItem key={option} value={option}>{text}</SelectItem>)}</SelectContent>
            </Select>
        </div>
    );
}

export function ReportSkeleton() {
    return (
        <div role="status" className="space-y-4">
            <span className="sr-only">Loading the report</span>
            <Skeleton className="h-24 rounded-xl" />
            <Skeleton className="h-64 rounded-xl" />
            <Skeleton className="h-64 rounded-xl" />
        </div>
    );
}

const SCREEN_MINUTES = [0, 5, 15, 30, 60];
const COPY_MINUTES = [15, 30, 60, 240, 720, 1440];
const minutesLabel = (minutes: number) => (minutes === 0 ? "Off" : minutes < 60 ? `Every ${minutes} minutes` : minutes === 60 ? "Every hour" : minutes === 1440 ? "Once a day" : minutes % 60 === 0 ? `Every ${minutes / 60} hours` : `Every ${minutes} minutes`);
const COPY_STATUS: Record<string, string> = { FRESH: "Up to date", STALE: "Due for an update", REFRESHING: "Updating now", ERROR: "The last update failed" };

// The page's own refresh for everyone, and for admins the workspace's stored copy of the report.
function RefreshDialog({ open, onClose, reportKey, isAdmin, minutes, onMinutes }: { open: boolean; onClose: () => void; reportKey: string; isAdmin: boolean; minutes: number; onMinutes: (minutes: number) => void }) {
    const [states, setStates] = useState<RefreshState[] | null>(null);
    const [busy, setBusy] = useState(false);
    const load = useCallback(() => apiFetch<{ states?: RefreshState[] }>("/reports/rollups/status").then((data) => setStates(data.states ?? [])).catch(() => setStates(null)), []);
    useEffect(() => { if (open && isAdmin) void load(); }, [open, isAdmin, load]);
    const state = states?.find((item) => item.reportKey === reportKey && item.scopeType === "ORG" && !item.scopeId);
    const interval = state?.refreshIntervalMinutes ?? 15;
    const save = async (path: string, method: string, body: Record<string, unknown>, done: string) => {
        setBusy(true);
        try {
            await apiFetch(path, { method, body: JSON.stringify({ reportKey, ...body }) });
            toast.success(done);
        } catch (error: any) {
            toast.error(error?.message || "That couldn't be saved");
        } finally {
            await load();
            setBusy(false);
        }
    };
    return (
        <StandardDialog open={open} onClose={onClose} title="Automatic refresh" maxWidth="xs" actions={<Button variant="outline" onClick={onClose}>Done</Button>}>
            <div className="space-y-4 py-2">
                <ChoiceSelect id="report-auto-refresh" label="Refresh this page while it is open" value={String(minutes)} onChange={(value) => onMinutes(Number(value))} options={SCREEN_MINUTES.map((value) => [String(value), minutesLabel(value)])} />
                {isAdmin && states ? (
                    <div className="space-y-3 border-t pt-4">
                        <div className="text-sm">
                            <p className="font-medium">Stored copy for the workspace</p>
                            <p className="text-muted-foreground">
                                {state ? `${COPY_STATUS[state.status] ?? "Not known"}${state.lastSuccessfulAt ? `, last updated ${formatWorkspaceRelativeTime(state.lastSuccessfulAt)}` : ""}.` : "Nothing stored yet."}
                            </p>
                        </div>
                        <ChoiceSelect id="report-copy-interval" label="Update the stored copy" value={String(interval)} onChange={(value) => void save("/reports/rollups/policy", "PATCH", { refreshIntervalMinutes: Number(value) }, "Saved")} options={[...new Set([...COPY_MINUTES, interval])].sort((a, b) => a - b).map((value) => [String(value), minutesLabel(value)])} />
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => void save("/reports/rollups/refresh", "POST", { runNow: true }, "Stored copy updated")}><RefreshCw className="size-4" />{busy ? "Updating…" : "Update now"}</Button>
                    </div>
                ) : null}
            </div>
        </StandardDialog>
    );
}

// Opens a report by its key, or says plainly why it can't be opened.
export function InbuiltReportsSection({ option, address }: { option: InbuiltReportOption; address?: string }) {
    const { user } = useAuth();
    if (!user) return <ReportSkeleton />;
    const back = <Button variant="outline" asChild><Link href="/dashboard/reports">All reports</Link></Button>;
    const status = reportStatus(user, option.value);
    if (status === "denied" || !canOpenInbuiltReport(user, option.value)) return <ErrorState kind="permission" description={`Your role can't open ${option.label}. Ask an admin if you need it.`} action={back} />;
    if (status === "off") return <ErrorState kind="module" description={`${option.label} needs a module that is switched off in this workspace.`} action={back} />;
    return <StandardReport option={option} address={address} />;
}
