"use client";

import { useMemo } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { KeyRound, ListFilter, Lock, LogIn, ShieldAlert, UserX } from "lucide-react";
import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { describeDevice } from "@/lib/display/device";
import { formatReportDay } from "@/lib/report-format";
import type { ReportChart as Chart } from "@/lib/report-presentation";
import { SIGN_IN_VIEWS, lockoutSourceNote, signInReasonLabel, signInReasonOptions, type SignInView } from "@/lib/security-activity";
import { useUrlPaging } from "@/hooks/use-url-paging";
import { useUrlState } from "@/hooks/use-url-state";
import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListToolbar, type FilterChip } from "@/components/common/list-toolbar";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { ReportChart } from "@/components/reports/report-chart";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ActivityTiles, PersonText, RangeNote, RangePicker, useActivityFetch, useActivityRange, usePeopleOptions } from "../activity-shared";

type Person = { id: string; name: string; email: string };
type SignInEvent = {
    id: string;
    at: string;
    kind: "failed" | "signed_in" | "changes";
    reason: string;
    newAddress: boolean;
    account: Person | null;
    by: Person | null;
    ip: string | null;
    userAgent: string | null;
    support: boolean;
};
type SignInPage = { data: SignInEvent[]; total: number; totalIsCapped: boolean };
type Summary = {
    range: { from: string; before: string };
    totals: { failed: number; repeated: number; signedIn: number; lockouts: number; lockoutsCapped: boolean; lockedNow: number };
    lockout: { maxAttempts: number; minutes: number; repeatedFrom: number; savedSince: string | null; savedForWholeRange: boolean };
    lockedNow: Array<Person & { minutesLeft: number }>;
    days: Array<{ day: string; failed: number; signedIn: number }>;
    top: Array<Person & { failed: number; lastFailedAt: string; addresses: number; lockouts: number }>;
};

const VIEW_VALUES = SIGN_IN_VIEWS.map((view) => view.value);
const KIND: Record<SignInEvent["kind"], { label: string; tone: "danger" | "neutral" | "info" }> = {
    failed: { label: "Failed", tone: "danger" },
    signed_in: { label: "Signed in", tone: "neutral" },
    changes: { label: "Changed", tone: "info" },
};
const EMPTY_TEXT: Record<SignInView, { title: string; description: string }> = {
    failed: { title: "No failed sign-ins in these dates", description: "Failed attempts on your workspace's accounts show here." },
    signed_in: { title: "No sign-ins in these dates", description: "Each time someone signs in shows here." },
    changes: { title: "No password or two-factor changes in these dates", description: "Password resets and two-factor changes show here." },
    all: { title: "Nothing in these dates", description: "Sign-ins, failed attempts and password changes show here." },
};

// A name that filters the list below, drawn like the links in the audit log.
const LINK_BUTTON = "block max-w-full truncate rounded-sm text-left font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** Where it came from: the address, and the browser when it is known (only a sign-in that worked records one). */
function fromText(event: SignInEvent) {
    const device = event.userAgent ? describeDevice(event.userAgent) : "";
    return [event.ip, device].filter(Boolean).join(" · ") || "Not recorded";
}

function noteText(event: SignInEvent) {
    return [event.by ? `By ${event.by.name}` : "", event.support ? "Support, signed in as this user" : ""].filter(Boolean).join(" · ");
}

// Settings > Security & compliance > Sign-in activity. Read-only: is someone trying to get into our
// accounts, and is anyone locked out? Only this workspace's own accounts are ever shown.
export default function SignInActivityPage() {
    const range = useActivityRange();
    const [view, setView] = useUrlState<SignInView>("view", "failed", { allowed: VIEW_VALUES });
    const [person, setPerson] = useUrlState<string>("person", "");
    const [reason, setReason] = useUrlState<string>("reason", "");
    const { paging, ready, firstPage, changePaging } = useUrlPaging();
    const people = usePeopleOptions(person);
    const reasons = useMemo(() => signInReasonOptions(view), [view]);

    const summary = useActivityFetch<Summary>(ready && range.query ? `/settings/security/sign-in-activity/summary?${range.query}` : null);
    const listQuery = useMemo(() => {
        if (!ready || !range.query) return null;
        const params = new URLSearchParams(range.query);
        params.set("view", view);
        if (person) params.set("person", person);
        if (reason) params.set("reason", reason);
        params.set("page", String(paging.page + 1));
        params.set("limit", String(paging.pageSize));
        return `/settings/security/sign-in-activity?${params.toString()}`;
    }, [ready, range.query, view, person, reason, paging.page, paging.pageSize]);
    const list = useActivityFetch<SignInPage>(listQuery);

    const change = (apply: () => void) => { apply(); firstPage(); };
    const clear = () => change(() => { setPerson(""); setReason(""); });
    const changeView = (next: SignInView) => change(() => {
        setView(next);
        // A reason belongs to its view.
        if (reason && !signInReasonOptions(next).some((option) => option.value === reason)) setReason("");
    });
    const nameOf = (options: Array<{ value: string; label: string }>, value: string) => options.find((option) => option.value === value)?.label ?? value;
    const chips: FilterChip[] = [
        ...(person ? [{ id: "person", label: `Person: ${nameOf(people, person)}`, onRemove: () => change(() => setPerson("")) }] : []),
        ...(reason ? [{ id: "reason", label: signInReasonLabel(reason), onRemove: () => change(() => setReason("")) }] : []),
    ];

    const totals = summary.data?.totals;
    const lockout = summary.data?.lockout;
    const chart = useMemo<Chart | null>(() => (summary.data ? {
        kind: "line", title: "Sign-ins by day", type: "count",
        series: [{ key: "failed", label: "Failed sign-ins", colour: 2 }, { key: "signedIn", label: "Sign-ins", colour: 1 }],
        rows: summary.data.days.map((day) => ({ label: formatReportDay(day.day), failed: day.failed, signedIn: day.signedIn })),
    } : null), [summary.data]);

    const columns = useMemo<ColumnDef<SignInEvent, any>[]>(() => [
        { id: "when", header: "When", size: 175, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums text-muted-foreground">{formatWorkspaceDateTime(row.original.at)}</span> },
        { id: "who", header: "Account", size: 230, cell: ({ row }) => <PersonText name={row.original.account?.name ?? "A removed account"} email={row.original.account?.email} /> },
        { id: "result", header: "Result", size: 100, cell: ({ row }) => <Badge tone={KIND[row.original.kind].tone}>{KIND[row.original.kind].label}</Badge> },
        { id: "what", header: "What happened", size: 245, cell: ({ row }) => { const text = signInReasonLabel(row.original.reason, { newAddress: row.original.newAddress }); return <span className="block truncate" title={text}>{text}</span>; } },
        { id: "from", header: "From", size: 190, cell: ({ row }) => { const text = fromText(row.original); return <span className="block truncate" title={text}>{text}</span>; } },
        { id: "notes", header: "Notes", size: 150, cell: ({ row }) => { const text = noteText(row.original); return text ? <span className="block truncate" title={text}>{text}</span> : null; } },
    ], []);

    return (
        <div className="min-w-0 space-y-4">
            <PageHeader
                title="Sign-in activity"
                description="Failed sign-ins, lockouts and sign-ins on this workspace's accounts."
                actions={<RangePicker range={range} />}
            />
            <RangeNote range={range} usedFrom={summary.data?.range.from} />
            {summary.failed ? <ErrorState variant="inline" description="The figures couldn't be loaded." onRetry={summary.retry} /> : null}
            {summary.data?.lockedNow.length ? (
                <p role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">
                    <Lock aria-hidden className="size-4 shrink-0" />
                    <span className="font-medium">Locked out now:</span>
                    {summary.data.lockedNow.map((entry) => `${entry.name} (${entry.minutesLeft} min left)`).join(", ")}
                </p>
            ) : null}

            <ActivityTiles loading={!summary.data} tiles={[
                { title: "Failed sign-ins", value: totals?.failed ?? 0, icon: <ShieldAlert /> },
                { title: `People with ${lockout?.repeatedFrom ?? 3} or more failures`, value: totals?.repeated ?? 0, icon: <UserX /> },
                { title: "Lockouts", value: totals ? `${totals.lockouts.toLocaleString("en-IN")}${totals.lockoutsCapped ? "+" : ""}` : 0, icon: <Lock /> },
                { title: "Sign-ins", value: totals?.signedIn ?? 0, icon: <LogIn /> },
            ]} />
            {lockout && lockout.maxAttempts > 0 && lockout.minutes > 0 ? (
                <p className="text-xs text-muted-foreground">
                    After {lockout.maxAttempts} wrong passwords, an account is locked for {lockout.minutes} minutes at the place they came from. The person can still sign in from anywhere else. {lockoutSourceNote(lockout.savedSince ? formatWorkspaceDateTime(lockout.savedSince) : null, lockout.savedForWholeRange)}
                </p>
            ) : null}

            <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                <div className="min-w-0 rounded-lg border bg-card p-3">
                    {chart ? <ReportChart chart={chart} /> : <div role="status"><span className="sr-only">Loading the chart</span><Skeleton className="h-[262px] w-full" /></div>}
                </div>
                <section aria-labelledby="most-failed" className="min-w-0 space-y-2">
                    <h2 id="most-failed" className="text-sm font-semibold">Accounts with the most failed sign-ins</h2>
                    {!summary.data ? <div role="status"><span className="sr-only">Loading</span><Skeleton className="h-[218px] w-full rounded-xl" /></div> : summary.data.top.length ? (
                        <div className="overflow-hidden rounded-xl border bg-card">
                            <Table exportName="Most failed sign-ins" data-phone-cards>
                                <TableHeader>
                                    <TableRow><TableHead>Account</TableHead><TableHead className="text-right">Failed</TableHead><TableHead className="text-right">Lockouts</TableHead><TableHead className="text-right">Addresses</TableHead><TableHead>Last failed</TableHead></TableRow>
                                </TableHeader>
                                <TableBody>
                                    {summary.data.top.map((entry) => (
                                        <TableRow key={entry.id}>
                                            <TableCell className="max-w-56" data-export={entry.email ? `${entry.name} (${entry.email})` : entry.name}>
                                                <button type="button" className={LINK_BUTTON} title={`Show ${entry.name} in the list`} onClick={() => change(() => { setView("failed"); setReason(""); setPerson(entry.id); })}>{entry.name}</button>
                                            </TableCell>
                                            <TableCell className="text-right tabular-nums">{entry.failed.toLocaleString("en-IN")}</TableCell>
                                            <TableCell className="text-right tabular-nums">{entry.lockouts.toLocaleString("en-IN")}</TableCell>
                                            <TableCell className="text-right tabular-nums">{entry.addresses.toLocaleString("en-IN")}</TableCell>
                                            <TableCell className="whitespace-nowrap text-muted-foreground" title={formatWorkspaceDateTime(entry.lastFailedAt)}>{formatWorkspaceDate(entry.lastFailedAt)}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    ) : <EmptyState variant="inline" title="No failed sign-ins in these dates" />}
                </section>
            </div>

            <div className="space-y-2">
                <DataTable
                    columns={columns}
                    data={list.data?.data ?? []}
                    getRowId={(event) => event.id}
                    loading={list.loading}
                    error={list.failed ? "We couldn't load the list." : null}
                    onRetry={list.retry}
                    manualPagination
                    totalItems={list.data?.total ?? 0}
                    pageIndex={paging.page}
                    pageSize={paging.pageSize}
                    pageSizeOptions={[25, 50, 100]}
                    onPaginationChange={changePaging}
                    storageKey="sign-in-activity"
                    fixedLayout
                    exportName="Sign-in activity"
                    toolbarActions={
                        <ListToolbar
                            quickFilters={SIGN_IN_VIEWS}
                            quickFilter={view}
                            onQuickFilterChange={changeView}
                            chips={chips}
                            onClearAll={clear}
                            actions={
                                <Popover>
                                    <PopoverTrigger asChild>
                                        <Button variant="outline" size="sm"><ListFilter className="size-4" />Filters{chips.length ? <span className="rounded-full bg-muted px-1.5 text-xs tabular-nums">{chips.length}</span> : null}</Button>
                                    </PopoverTrigger>
                                    <PopoverContent align="end" className="w-[min(30rem,calc(100vw-2rem))] p-3">
                                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                            <div className="space-y-1"><Label htmlFor="sign-in-filter-person">Account</Label><OptionSelect id="sign-in-filter-person" emptyLabel="Anyone" value={person} onValueChange={(next) => change(() => setPerson(next))} options={people} /></div>
                                            {view === "signed_in" ? null : <div className="space-y-1"><Label htmlFor="sign-in-filter-reason">What happened</Label><OptionSelect id="sign-in-filter-reason" emptyLabel="Anything" value={reason} onValueChange={(next) => change(() => setReason(next))} options={reasons} /></div>}
                                        </div>
                                    </PopoverContent>
                                </Popover>
                            }
                        />
                    }
                    mobileCard={(event) => (
                        <span className="block space-y-1 text-sm">
                            <span className="flex flex-wrap items-center gap-2"><Badge tone={KIND[event.kind].tone}>{KIND[event.kind].label}</Badge><span className="min-w-0 break-words font-medium">{event.account?.name ?? "A removed account"}</span></span>
                            <span className="block break-words">{signInReasonLabel(event.reason, { newAddress: event.newAddress })}</span>
                            <span className="block break-words text-xs text-muted-foreground">{formatWorkspaceDateTime(event.at)} · {fromText(event)}{noteText(event) ? ` · ${noteText(event)}` : ""}</span>
                        </span>
                    )}
                    emptyState={chips.length ? {
                        title: "Nothing matches", description: "Try another account or reason, or other dates.", kind: "no-match",
                        action: <Button variant="outline" onClick={clear}>Clear filters</Button>,
                    } : { ...EMPTY_TEXT[view], icon: <KeyRound /> }}
                />
                {list.data?.totalIsCapped && !list.loading ? <p className="text-sm text-muted-foreground">Showing the newest {list.data.total.toLocaleString("en-IN")} entries. Choose fewer days to see older ones.</p> : null}
            </div>
        </div>
    );
}
