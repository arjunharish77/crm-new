"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useParams } from "next/navigation";
import { CircleCheck, Hash } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { SegmentedControl } from "@/components/common/page-tabs";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { PageHeader } from "@/components/layout/page-header";
import { TargetBar } from "@/components/targets/progress-bar";
import { TargetRecordsDialog } from "@/components/targets/records-dialog";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import type { ResultRow, TargetPage } from "@/lib/server/targets/progress";
import { formatTargetValue } from "@/lib/target-words";
import type { TargetPeriodType } from "@/lib/targets";
import { useAuth } from "@/providers/auth-provider";

/** One target in one week or month: a person sees their own result, a manager their people's, an admin everybody's. */
export default function TargetResultsPage() {
    const { id } = useParams<{ id: string }>();
    const { user } = useAuth();
    const [period, setPeriod] = useUrlState<TargetPeriodType | "">("period", "", { allowed: ["WEEK", "MONTH"] });
    const [start, setStart] = useUrlState<string>("start", "");
    const [page, setPage] = useState<TargetPage | null>(null);
    const [failed, setFailed] = useState<{ message: string; gone: boolean } | null>(null);
    const [loading, setLoading] = useState(true);
    const [open, setOpen] = useState<ResultRow | null>(null);
    const nextSignal = useAbortableRequest();
    // False until the address has been read, so a link asks once, with its week or month.
    const [ready, setReady] = useState(false);
    useEffect(() => { setReady(true); }, []);

    const load = useCallback(async () => {
        if (!ready) return;
        const signal = nextSignal();
        setLoading(true);
        setFailed(null);
        try {
            const query = new URLSearchParams({ ...(period ? { period } : {}), ...(start ? { start } : {}) });
            setPage(await apiFetch<TargetPage>(`/targets/${id}/progress?${query}`, { signal }));
        } catch (error: any) {
            if (!signal.aborted) setFailed({ message: error?.message || "The results couldn't be loaded.", gone: error?.status === 404 });
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    }, [id, ready, period, start, nextSignal]);
    useEffect(() => { void load(); }, [load]);

    if (failed) return <><PageHeader title="Target" backHref="/dashboard" backLabel="Home" />{failed.gone ? <EmptyState title="This target can't be shown" description={failed.message} /> : <ErrorState description={failed.message} onRetry={load} />}</>;
    if (!page) return <><PageHeader title="Target" backHref="/dashboard" backLabel="Home" /><TableSkeleton rows={6} columns={4} /></>;

    const { target } = page;
    const word = page.periodType === "WEEK" ? "week" : "month";
    const withNumber = page.people.filter((row) => row.goal !== null);
    const reached = withNumber.filter((row) => row.reached).length;
    const admin = Boolean((user as any)?.isTenantAdmin);
    const single = page.people.length === 1 && !page.teams.length;
    const table = (rows: ResultRow[], head: string, name: string) => (
        <div className="overflow-hidden rounded-lg border bg-card">
            <Table exportName={`${target.name} ${name} ${page.label}`}>
                <TableHeader><TableRow><TableHead>{head}</TableHead>{head === "Person" ? <TableHead className="hidden sm:table-cell">Team</TableHead> : null}<TableHead className="text-right">Result</TableHead><TableHead className="text-right">Target</TableHead><TableHead className="max-sm:text-right sm:w-[30%] sm:min-w-36">Reached</TableHead></TableRow></TableHeader>
                <TableBody>
                    {rows.map((row) => (
                        <TableRow key={row.id}>
                            <TableCell className="font-medium whitespace-normal" data-export={row.name}>{row.name}{row.kind === "PERSON" && row.id === user?.id ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">You</span> : null}{head === "Person" ? <span className="block text-xs font-normal text-muted-foreground sm:hidden">{row.team ?? "No team"}</span> : null}</TableCell>
                            {head === "Person" ? <TableCell className="hidden sm:table-cell">{row.team ?? <span className="text-muted-foreground">No team</span>}</TableCell> : null}
                            <TableCell className="text-right tabular-nums" data-export={formatTargetValue(row.value, row.unit)}>
                                {row.value ? <button type="button" className="rounded-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`${formatTargetValue(row.value, row.unit)}: records behind the result of ${row.name}`} onClick={() => setOpen(row)}>{formatTargetValue(row.value, row.unit)}</button> : formatTargetValue(row.value, row.unit)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">{row.goal === null ? <span className="text-muted-foreground">No number</span> : formatTargetValue(row.goal, row.unit)}</TableCell>
                            <TableCell data-export={row.share === null ? "" : `${row.share}%`}>
                                {row.share === null ? null : (
                                    <div className="flex items-center gap-2">
                                        <TargetBar share={row.share} label={`${row.name}: share reached`} className="min-w-16 flex-1 max-sm:hidden" />
                                        <span className="flex w-16 shrink-0 items-center justify-end gap-1 tabular-nums">{row.reached ? <CircleCheck className="size-4 text-status-success-foreground" aria-label="Reached" /> : null}{formatCount(row.share)}%</span>
                                    </div>
                                )}
                            </TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </div>
    );

    return (
        <div className="min-w-0 max-w-[1080px]">
            <PageHeader
                title={target.name} description={target.note || target.counts} backHref="/dashboard" backLabel="Home"
                meta={<>{target.archived ? <StatusBadge tone="neutral">Deleted</StatusBadge> : page.closed ? <StatusBadge tone="neutral">Final</StatusBadge> : <StatusBadge tone="info">Running</StatusBadge>}</>}
                secondaryActions={admin && !target.archived ? <Button variant="outline" asChild><HoverLink href={`/dashboard/settings/rewards/targets/${id}`}><Hash className="size-4" />Numbers</HoverLink></Button> : undefined}
            />
            <div className="mb-3 flex flex-wrap items-center gap-2">
                {target.weekly && target.monthly ? <SegmentedControl label="Weeks or months" options={[{ value: "WEEK", label: "Week" }, { value: "MONTH", label: "Month" }]} value={page.periodType} onChange={(value) => { setStart(""); setPeriod(value); }} /> : null}
                <Select value={page.periodStart} onValueChange={setStart}>
                    <SelectTrigger className="w-52" aria-label={`Choose a ${word}`}><SelectValue placeholder={page.label} /></SelectTrigger>
                    <SelectContent>{page.periods.map((item) => <SelectItem key={item.start} value={item.start}>{item.label}</SelectItem>)}</SelectContent>
                </Select>
                <p className="text-sm text-muted-foreground" aria-live="polite">
                    {loading ? "Loading…" : [withNumber.length > 1 ? `${formatCount(reached)} of ${formatCount(withNumber.length)} people reached it` : null, page.closed ? page.countedAt ? "Doesn't change any more" : page.problem ? null : "Not counted: the target was off then" : page.countedAt ? `Counted ${formatWorkspaceDateTime(page.countedAt)}` : null].filter(Boolean).join(" · ")}
                </p>
            </div>
            {page.problem ? <p role="alert" className="mb-3 rounded-lg border border-status-warning bg-status-warning/40 px-3 py-2 text-sm">This can&apos;t be counted now: {page.problem}</p> : null}
            {target.note && target.counts !== target.name ? <p className="mb-3 text-sm text-muted-foreground">{target.counts}</p> : null}
            {!page.people.length && !page.teams.length ? (
                <EmptyState title={`Nothing for ${page.label} yet`} description={admin ? "Give people a number first. Results are counted every five minutes." : "Results appear here once there is a number for you."} action={admin && !target.archived ? <Button variant="outline" asChild><HoverLink href={`/dashboard/settings/rewards/targets/${id}`}>Set numbers</HoverLink></Button> : undefined} />
            ) : (
                <div className="space-y-4">
                    {page.teams.length ? <section aria-labelledby="target-teams"><h2 id="target-teams" className="mb-2 text-sm font-semibold">Teams</h2>{table(page.teams, "Team", "teams")}</section> : null}
                    {page.people.length ? <section aria-labelledby="target-people">{single ? <h2 id="target-people" className="sr-only">Result</h2> : <h2 id="target-people" className="mb-2 text-sm font-semibold">People</h2>}{table(page.people, "Person", "people")}</section> : null}
                </div>
            )}
            {open ? <TargetRecordsDialog row={open} onClose={() => setOpen(null)} /> : null}
        </div>
    );
}
