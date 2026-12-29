"use client";

import { useCallback, useEffect, useState } from "react";
import { X } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateInput, workspaceDayStart } from "@/lib/date-format";
import { hourName, weekdayName } from "@/lib/call-report-presentation";
import { storageGet, storageSet, userScopedKey } from "@/lib/storage";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { REPORT_FILTER_SUPPORT, REPORT_RANGE_KEYS, type ReportFilterSupport, type ReportRangeKey } from "@/lib/report-filter-support";

// Round-2 plan wave 3, C9 (decisions 2026-10-26): one filter bar for the standard reports -- a date
// range, an owner and a team. It opens on "Everyone I can see, last 30 days", remembers each
// person's last choice per report, and keeps it in the address so a shared link opens the same
// view. The server still applies each person's record access underneath (report-scope.ts).

export { REPORT_FILTER_SUPPORT, type ReportFilterSupport };

export const RANGE_LABELS: Record<ReportRangeKey, string> = {
    TODAY: "Today",
    YESTERDAY: "Yesterday",
    LAST_7_DAYS: "Last 7 days",
    LAST_30_DAYS: "Last 30 days",
    LAST_90_DAYS: "Last 90 days",
    THIS_MONTH: "This month",
    LAST_MONTH: "Last month",
    THIS_YEAR: "This year",
    ALL_TIME: "All time",
    CUSTOM: "Custom dates",
};

// The call and disposition reports can be narrowed further. An hour, a weekday and a number of calls
// only come from a link in the report; `list` and `show` are the records open under it.
const MORE_KEYS = ["direction", "outcome", "source", "type", "hour", "weekday", "attempts"] as const;
const VIEW_KEYS = ["list", "show"] as const;
type ExtraKey = (typeof MORE_KEYS)[number] | (typeof VIEW_KEYS)[number];

export type ReportFilterState = { range: ReportRangeKey; from: string; to: string; owner: string; team: string } & Partial<Record<ExtraKey, string>>;
export const DEFAULT_REPORT_FILTERS: ReportFilterState = { range: "LAST_30_DAYS", from: "", to: "", owner: "", team: "" };
/** The day summary opens on today; every other report on the last 30 days. */
export const defaultReportFilters = (reportKey: string): ReportFilterState => (reportKey === "counsellor_day_summary" ? { ...DEFAULT_REPORT_FILTERS, range: "TODAY" } : DEFAULT_REPORT_FILTERS);

const URL_KEYS = ["range", "from", "to", "owner", "team", ...MORE_KEYS, ...VIEW_KEYS] as const;
const storageKey = (reportKey: string) => userScopedKey(`report-filters:${reportKey}`);

function isRange(value: unknown): value is ReportRangeKey {
    return REPORT_RANGE_KEYS.some((key) => key === value);
}

// The dates a range stands for, as YYYY-MM-DD in the workspace's time zone (inclusive).
export function reportFilterDates(state: ReportFilterState): { from: string; to: string } {
    const today = formatWorkspaceDateInput(new Date());
    const daysAgo = (days: number) => formatWorkspaceDateInput(workspaceDayStart({ days: -days }));
    switch (state.range) {
        case "TODAY": return { from: today, to: today };
        case "YESTERDAY": return { from: daysAgo(1), to: daysAgo(1) };
        case "LAST_7_DAYS": return { from: daysAgo(6), to: today };
        case "LAST_30_DAYS": return { from: daysAgo(29), to: today };
        case "LAST_90_DAYS": return { from: daysAgo(89), to: today };
        case "THIS_MONTH": return { from: formatWorkspaceDateInput(workspaceDayStart({ months: 0 })), to: today };
        case "LAST_MONTH": return {
            from: formatWorkspaceDateInput(workspaceDayStart({ months: -1 })),
            to: formatWorkspaceDateInput(new Date(workspaceDayStart({ months: 0 }).getTime() - 1)),
        };
        case "THIS_YEAR": return { from: `${today.slice(0, 4)}-01-01`, to: today };
        case "CUSTOM": return { from: state.from, to: state.to };
        default: return { from: "", to: "" };
    }
}

// The query parameters the report endpoints read (from, to, owner, team), for what this report supports.
export function reportFilterParams(state: ReportFilterState, support: ReportFilterSupport | undefined) {
    const params: Record<string, string> = {};
    if (!support) return params;
    if (support.dates) {
        const { from, to } = reportFilterDates(state);
        if (from) params.from = from;
        if (to) params.to = to;
    }
    if (support.owner) {
        if (state.owner) params.owner = state.owner;
        if (state.team) params.team = state.team;
    }
    if (support.more) for (const key of MORE_KEYS) if (state[key]) params[key] = state[key];
    return params;
}

const extras = (read: (key: ExtraKey) => string | null | undefined, keys: readonly ExtraKey[]) =>
    Object.fromEntries(keys.flatMap((key) => { const value = read(key); return value ? [[key, value]] : []; })) as Partial<Record<ExtraKey, string>>;

/** The filters an address carries, or null when it has none. */
export function reportFiltersFromAddress(search: string): ReportFilterState | null {
    const params = new URLSearchParams(search);
    if (!URL_KEYS.some((key) => params.has(key))) return null;
    const range = params.get("range");
    const from = params.get("from") ?? "";
    const to = params.get("to") ?? "";
    return {
        range: isRange(range) ? range : from || to ? "CUSTOM" : "ALL_TIME",
        from,
        to,
        owner: params.get("owner") ?? "",
        team: params.get("team") ?? "",
        ...extras((key) => params.get(key), [...MORE_KEYS, ...VIEW_KEYS]),
    };
}

/** An address with these filters in it; everything else in it stays. */
export function addressWithReportFilters(search: string, state: ReportFilterState, support: ReportFilterSupport | undefined): string {
    const params = new URLSearchParams(search);
    for (const key of URL_KEYS) params.delete(key);
    if (support) {
        params.set("range", state.range);
        if (state.range === "CUSTOM") {
            if (state.from) params.set("from", state.from);
            if (state.to) params.set("to", state.to);
        }
        if (state.owner) params.set("owner", state.owner);
        if (state.team) params.set("team", state.team);
        if (support.more) for (const key of [...MORE_KEYS, ...VIEW_KEYS]) if (state[key]) params.set(key, state[key]);
    }
    return params.toString();
}

// The address this page last wrote itself. Any other change of address (a link in the report, Back
// or Forward) is a new view, and the page starts again from it (standard/[key]/page.tsx).
let written: string | null = null;
export const isOwnReportAddress = (search: string) => new URLSearchParams(search).toString() === written;

function readStoredState(reportKey: string): ReportFilterState | null {
    try {
        const parsed = JSON.parse(storageGet(storageKey(reportKey)) ?? "null");
        if (!parsed || !isRange(parsed.range)) return null;
        return { ...DEFAULT_REPORT_FILTERS, ...parsed };
    } catch {
        return null;
    }
}

// The filter state for one report: from the link if it carries filters, else what this person
// chose last time for this report, else the default. A choice is remembered and put in the link;
// opening someone's link, or a row of the report, doesn't replace what this person chose.
/** `own`: what a saved report takes and opens on; an inbuilt one is looked up by its key. */
export function useReportFilters(reportKey: string, address?: string, own?: { support: ReportFilterSupport; initial: ReportFilterState }) {
    const support = own?.support ?? REPORT_FILTER_SUPPORT[reportKey];
    const { dates, owner } = support ?? {};
    const [state, setState] = useState<ReportFilterState>(() => reportFiltersFromAddress(address ?? (typeof window === "undefined" ? "" : window.location.search)) ?? readStoredState(reportKey) ?? own?.initial ?? defaultReportFilters(reportKey));
    const [loadedKey, setLoadedKey] = useState(reportKey);
    if (loadedKey !== reportKey) {
        setLoadedKey(reportKey);
        setState(readStoredState(reportKey) ?? own?.initial ?? defaultReportFilters(reportKey));
    }
    useEffect(() => {
        const url = new URL(window.location.href);
        written = addressWithReportFilters(url.search, state, support);
        url.search = written;
        window.history.replaceState(window.history.state, "", url);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- what a report takes goes with its key; these two can change with a new design
    }, [reportKey, state, dates, owner]);
    const choose = useCallback((next: ReportFilterState) => {
        setState(next);
        const kept = { ...next };
        for (const key of ["hour", "weekday", "attempts", ...VIEW_KEYS] as const) delete kept[key];
        storageSet(storageKey(reportKey), JSON.stringify(kept));
    }, [reportKey]);
    return [state, choose] as const;
}

type Option = { id: string; name: string };
const listOf = (response: any): any[] => (Array.isArray(response) ? response : Array.isArray(response?.data) ? response.data : []);

type CallOptions = { outcomes: Option[]; sources: Option[] | null; types: Option[] };
const NO_OPTIONS: CallOptions = { outcomes: [], sources: null, types: [] };

/** `names` puts a name to a person chosen by a link when the user list can't. */
export function ReportFilterBar({ support, value, onChange, names }: { support: ReportFilterSupport; value: ReportFilterState; onChange: (next: ReportFilterState) => void; names?: Record<string, string> }) {
    const [users, setUsers] = useState<Option[]>([]);
    const [teams, setTeams] = useState<Option[]>([]);
    useEffect(() => {
        if (!support.owner) return;
        // A person without access to the user or team list still gets "Everyone I can see" and "My records".
        apiFetch("/users").then((response) => setUsers(listOf(response).map((user) => ({ id: String(user.id), name: String(user.name || user.email || "Unnamed") })))).catch(() => setUsers([]));
        apiFetch("/teams").then((response) => setTeams(listOf(response).map((team) => ({ id: String(team.id), name: String(team.name || "Unnamed") })))).catch(() => setTeams([]));
    }, [support.owner]);
    const [options, setOptions] = useState<CallOptions>(NO_OPTIONS);
    const hasMore = !!support.more;
    useEffect(() => {
        if (!hasMore) return;
        apiFetch<CallOptions>("/reports/inbuilt/calls/options").then((response) => setOptions({ outcomes: response.outcomes ?? [], sources: response.sources ?? null, types: response.types ?? [] })).catch(() => setOptions(NO_OPTIONS));
    }, [hasMore]);

    const set = (patch: Partial<ReportFilterState>) => onChange({ ...value, ...patch });
    const dates = reportFilterDates(value);
    const everyone = value.owner && value.owner !== "me" && !users.some((user) => user.id === value.owner) ? [{ id: value.owner, name: value.owner.includes(",") ? "Several people" : names?.[value.owner] ?? "The chosen person" }, ...users] : users;
    const offers = (name: "direction" | "outcome" | "source" | "type") => !!support.more?.includes(name);
    const chips: Array<{ key: "hour" | "weekday" | "attempts"; text: string }> = support.more ? [
        ...(value.hour ? [{ key: "hour" as const, text: hourName(Number(value.hour)) }] : []),
        ...(value.weekday ? [{ key: "weekday" as const, text: weekdayName(Number(value.weekday)) }] : []),
        ...(value.attempts ? [{ key: "attempts" as const, text: Number(value.attempts) >= 6 ? "6 or more calls made" : value.attempts === "1" ? "1 call made" : `${value.attempts} calls made` }] : []),
    ] : [];
    // Two in a row on phones, so a report with many filters still shows its figures on the first screen.
    return (
        <div className="grid w-full min-w-0 grid-cols-2 items-end gap-3 sm:flex sm:w-auto sm:flex-wrap" role="group" aria-label="Report filters">
            {support.dates ? (
                <div className="grid min-w-0 gap-1">
                    <Label htmlFor="report-filter-range" className="text-xs text-muted-foreground">Dates</Label>
                    <Select
                        value={value.range}
                        onValueChange={(range) => set(range === "CUSTOM" ? { range: range as ReportRangeKey, from: dates.from, to: dates.to } : { range: range as ReportRangeKey })}
                    >
                        <SelectTrigger id="report-filter-range" className="h-8 w-full sm:w-[160px]"><SelectValue /></SelectTrigger>
                        <SelectContent>{REPORT_RANGE_KEYS.map((key) => <SelectItem key={key} value={key}>{RANGE_LABELS[key]}</SelectItem>)}</SelectContent>
                    </Select>
                </div>
            ) : null}
            {support.dates && value.range === "CUSTOM" ? (
                <>
                    <div className="grid min-w-0 gap-1">
                        <Label htmlFor="report-filter-from" className="text-xs text-muted-foreground">From</Label>
                        <Input id="report-filter-from" type="date" className="h-8 w-full sm:w-[150px]" value={value.from} max={value.to || undefined} onChange={(event) => set({ from: event.target.value })} />
                    </div>
                    <div className="grid min-w-0 gap-1">
                        <Label htmlFor="report-filter-to" className="text-xs text-muted-foreground">To</Label>
                        <Input id="report-filter-to" type="date" className="h-8 w-full sm:w-[150px]" value={value.to} min={value.from || undefined} onChange={(event) => set({ to: event.target.value })} />
                    </div>
                </>
            ) : null}
            {support.owner ? (
                <>
                    <div className="grid min-w-0 gap-1">
                        <Label htmlFor="report-filter-owner" className="text-xs text-muted-foreground">{support.person ?? (support.more || support.whatsapp ? "Person" : "Owner")}</Label>
                        <Select value={value.owner || "__all"} onValueChange={(owner) => set({ owner: owner === "__all" ? "" : owner })}>
                            <SelectTrigger id="report-filter-owner" className="h-8 w-full sm:w-[200px]"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value="__all">Everyone I can see</SelectItem>
                                <SelectItem value="me">My records</SelectItem>
                                {everyone.map((user) => <SelectItem key={user.id} value={user.id}>{user.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                    {teams.length ? (
                        <div className="grid min-w-0 gap-1">
                            <Label htmlFor="report-filter-team" className="text-xs text-muted-foreground">Team</Label>
                            <Select value={value.team || "__all"} onValueChange={(team) => set({ team: team === "__all" ? "" : team })}>
                                <SelectTrigger id="report-filter-team" className="h-8 w-full sm:w-[180px]"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="__all">All teams</SelectItem>
                                    {teams.map((team) => <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                    ) : null}
                </>
            ) : null}
            {offers("direction") ? (
                <MoreFilter id="report-filter-direction" label="Direction" value={value.direction || (support.madeByDefault ? "OUTBOUND" : "")} onChange={(direction) => set({ direction })}
                    all={support.madeByDefault ? null : "Made and received"} options={[{ id: "OUTBOUND", name: "Calls made" }, { id: "INBOUND", name: "Calls received" }]} />
            ) : null}
            {offers("outcome") && (options.outcomes.length || value.outcome) ? <MoreFilter id="report-filter-outcome" label="Outcome" value={value.outcome ?? ""} onChange={(outcome) => set({ outcome })} all="All outcomes" options={options.outcomes} /> : null}
            {offers("source") && options.sources ? <MoreFilter id="report-filter-source" label="Lead source" value={value.source ?? ""} onChange={(source) => set({ source })} all="All sources" options={options.sources} /> : null}
            {offers("type") && (options.types.length > 1 || value.type) ? <MoreFilter id="report-filter-type" label="Opportunity type" value={value.type ?? ""} onChange={(type) => set({ type })} all="All types" options={options.types} /> : null}
            {chips.map((chip) => (
                <Button key={chip.key} type="button" size="sm" variant="secondary" aria-label={`Remove the filter: ${chip.text}`} onClick={() => set({ [chip.key]: "" })}>{chip.text}<X className="size-3.5" aria-hidden /></Button>
            ))}
        </div>
    );
}

// One more dropdown. A value the list no longer has still shows, so the filter can be seen and cleared.
function MoreFilter({ id, label, value, onChange, all, options }: { id: string; label: string; value: string; onChange: (value: string) => void; all: string | null; options: Option[] }) {
    const shown = value && !options.some((option) => option.id === value) ? [{ id: value, name: "No longer in the list" }, ...options] : options;
    return (
        <div className="grid min-w-0 gap-1">
            <Label htmlFor={id} className="text-xs text-muted-foreground">{label}</Label>
            <Select value={value || "__all"} onValueChange={(next) => onChange(next === "__all" ? "" : next)}>
                <SelectTrigger id={id} className="h-8 w-full sm:w-[180px]"><SelectValue /></SelectTrigger>
                <SelectContent>
                    {all ? <SelectItem value="__all">{all}</SelectItem> : null}
                    {shown.map((option) => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}
                </SelectContent>
            </Select>
        </div>
    );
}
