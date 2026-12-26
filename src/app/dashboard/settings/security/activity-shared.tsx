"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateInput, workspaceDateInputToIso, workspaceDayStart } from "@/lib/date-format";
import { ACTIVITY_DEFAULT_DAYS, ACTIVITY_MAX_DAYS } from "@/lib/security-activity";
import { useUrlState } from "@/hooks/use-url-state";
import { StatCard } from "@/components/dashboard/stat-card";
import { Input } from "@/components/ui/input";

// What Sign-in activity and Export activity share: the dates in the address, the requests, the row of
// figures and how a person is written.

/** The start of the day after a yyyy-mm-dd day, so "to" includes that whole day. */
function dayAfterIso(day: string) {
    const next = new Date(`${day}T00:00:00Z`);
    if (Number.isNaN(next.getTime())) return null;
    next.setUTCDate(next.getUTCDate() + 1);
    return workspaceDateInputToIso(next.toISOString().slice(0, 10));
}

/**
 * The dates both pages show: the last 30 days unless the address says otherwise (?from=&to=, as days of
 * the workspace's calendar). `query` is empty until the browser's settings are read, so the first
 * request already asks for the right days.
 */
export function useActivityRange() {
    const [fromParam, setFromParam] = useUrlState<string>("from", "");
    const [toParam, setToParam] = useUrlState<string>("to", "");
    const [defaults, setDefaults] = useState<{ from: string; to: string } | null>(null);
    useEffect(() => {
        setDefaults({ from: formatWorkspaceDateInput(workspaceDayStart({ days: -(ACTIVITY_DEFAULT_DAYS - 1) })), to: formatWorkspaceDateInput(new Date()) });
    }, []);
    const from = fromParam || defaults?.from || "";
    const to = toParam || defaults?.to || "";
    const query = useMemo(() => {
        const fromIso = workspaceDateInputToIso(from);
        const beforeIso = to ? dayAfterIso(to) : null;
        if (!defaults || !fromIso || !beforeIso) return "";
        return new URLSearchParams({ from: fromIso, before: beforeIso }).toString();
    }, [defaults, from, to]);
    return {
        from, to, query,
        fromIso: workspaceDateInputToIso(from),
        setFrom: (day: string) => setFromParam(day === defaults?.from ? "" : day),
        setTo: (day: string) => setToParam(day === defaults?.to ? "" : day),
        changed: !!(fromParam || toParam),
    };
}
export type ActivityRangeState = ReturnType<typeof useActivityRange>;

export function RangePicker({ range }: { range: ActivityRangeState }) {
    return (
        <div className="flex flex-wrap items-center gap-2">
            <Input type="date" aria-label="From" className="w-36" value={range.from} max={range.to || undefined} onChange={(event) => range.setFrom(event.target.value)} />
            <span className="text-sm text-muted-foreground">to</span>
            <Input type="date" aria-label="To" className="w-36" value={range.to} min={range.from || undefined} onChange={(event) => range.setTo(event.target.value)} />
        </div>
    );
}

/** One line when the server looked at fewer days than were asked for. */
export function RangeNote({ range, usedFrom }: { range: ActivityRangeState; usedFrom: string | undefined }) {
    if (!usedFrom || !range.fromIso || new Date(usedFrom).getTime() <= new Date(range.fromIso).getTime()) return null;
    return <p className="text-sm text-muted-foreground">These dates are more than {ACTIVITY_MAX_DAYS} days apart, so only the last {ACTIVITY_MAX_DAYS} days are shown.</p>;
}

/** One answer from the server. The rows already shown stay while the next ones load, and only the newest answer is used. */
export function useActivityFetch<T>(endpoint: string | null) {
    const [data, setData] = useState<T | null>(null);
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        if (!endpoint) return;
        const controller = new AbortController();
        setLoading(true);
        setFailed(false);
        apiFetch<T>(endpoint, { signal: controller.signal })
            .then((answer) => { if (!controller.signal.aborted) setData(answer); })
            .catch(() => { if (!controller.signal.aborted) setFailed(true); })
            .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
    }, [endpoint, attempt]);
    return { data, loading, failed, retry: () => setAttempt((value) => value + 1) };
}

/** The workspace's people, for the Person filter (the audit log's own list). */
export function usePeopleOptions(selected: string) {
    const [people, setPeople] = useState<Array<{ value: string; label: string }>>([]);
    useEffect(() => {
        apiFetch<{ people?: Array<{ id: string; name: string }> }>("/governance/audit-logs/options")
            .then((data) => setPeople((data?.people ?? []).map((person) => ({ value: person.id, label: person.name }))))
            .catch(() => undefined);
    }, []);
    return useMemo(() => (selected && !people.some((person) => person.value === selected) ? [{ value: selected, label: "A former user" }, ...people] : people), [people, selected]);
}

/** Four figures on one row. A dash stands in while the first answer loads, so nothing moves. */
export function ActivityTiles({ tiles, loading }: { tiles: Array<{ title: string; value: number | string; icon: ReactNode }>; loading: boolean }) {
    return (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-busy={loading || undefined}>
            {tiles.map((tile) => <StatCard key={tile.title} title={tile.title} value={loading ? "—" : typeof tile.value === "number" ? tile.value.toLocaleString("en-IN") : tile.value} icon={tile.icon} />)}
        </div>
    );
}

/** A name with the email beside it, on one line. */
export function PersonText({ name, email }: { name: string; email?: string | null }) {
    const second = email && email !== name ? email : "";
    return (
        <span className="block min-w-0 truncate" title={second ? `${name} (${second})` : name}>
            <span className="font-medium">{name}</span>{second ? <span className="text-muted-foreground"> {second}</span> : null}
        </span>
    );
}
