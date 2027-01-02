"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { Plus } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { recordApplicationsPath, recordCasesPath } from "@/lib/record-page-paths";
import { formatWorkspaceDate } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/common/error-state";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { Skeleton } from "@/components/ui/skeleton";

export type LinkedRow = { id: string; href: string; title: string; detail: string; at: string | null };
export type LinkedRecords = { rows: LinkedRow[]; loading: boolean; failed: boolean; denied: boolean; partial: boolean; reload: () => void };
type RecordRef = { entityType: "LEAD" | "OPPORTUNITY"; entityId: string };

function useLinked(enabled: boolean, key: string, fetchRows: (signal: AbortSignal) => Promise<{ rows: LinkedRow[]; partial: boolean }>): LinkedRecords {
    const [state, setState] = useState<Omit<LinkedRecords, "reload">>({ rows: [], loading: true, failed: false, denied: false, partial: false });
    const fetcher = useRef(fetchRows);
    useEffect(() => { fetcher.current = fetchRows; });
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        setState((current) => ({ ...current, loading: true, failed: false }));
        fetcher.current(controller.signal)
            .then((result) => { if (!controller.signal.aborted) setState({ ...result, loading: false, failed: false, denied: false }); })
            .catch((error) => { if (!controller.signal.aborted) setState({ rows: [], loading: false, failed: true, denied: error?.status === 403, partial: false }); });
        return () => controller.abort();
    }, [enabled, key, attempt]);
    const reload = useCallback(() => setAttempt((value) => value + 1), []);
    return { ...state, reload };
}

// The server picks this record's applications and cases, including those of records merged into it.

export function useLinkedApplications(record: RecordRef, enabled: boolean): LinkedRecords {
    return useLinked(enabled, `${record.entityType}:${record.entityId}`, async (signal) => {
        const result = await apiFetch<{ data?: any[]; total?: number }>(recordApplicationsPath(record.entityType, record.entityId), { signal });
        const all = result?.data ?? [];
        return {
            partial: Number(result?.total ?? 0) > all.length,
            rows: all.map((row) => ({
                id: row.id, href: `/dashboard/applications/${row.id}`, title: [row.applicationNumber, row.programName].filter(Boolean).join(" · ") || "Application",
                detail: [row.stageName, row.ownerName].filter(Boolean).join(" · "), at: row.createdAt ?? null,
            })),
        };
    });
}

export function useLinkedCases(record: RecordRef, enabled: boolean): LinkedRecords {
    return useLinked(enabled, `${record.entityType}:${record.entityId}`, async (signal) => {
        const result = await apiFetch<{ data?: any[]; meta?: { total?: number } }>(recordCasesPath(record.entityType, record.entityId), { signal });
        const all = result?.data ?? [];
        // Status names only when there is a case to show. Open to every internal user; the /case-statuses list is for admins only.
        const options = all.length ? await apiFetch<{ statuses?: any[] }>("/cases/options", { signal }).catch(() => null) : null;
        const names = new Map<string, string>((options?.statuses ?? []).map((status: any) => [status.id, status.name]));
        return {
            partial: Number(result?.meta?.total ?? 0) > all.length,
            rows: all.map((row) => ({
                id: row.id, href: `/dashboard/cases/${row.id}`, title: row.caseNumber ? `#${row.caseNumber} · ${row.subject}` : row.subject,
                detail: names.get(row.statusId) ?? "", at: row.createdAt ?? null,
            })),
        };
    });
}

/** "Tasks (3)"; just "Tasks" when there are none, so the row of tabs stays short. */
export const tabCountLabel = (name: string, count: number) => (count > 0 ? `${name} (${count})` : name);

/** "Cases (2)" once the count is known; just "Cases" while it loads, or when not every record could be checked. */
export function linkedTabLabel(name: string, linked: Pick<LinkedRecords, "loading" | "failed" | "partial" | "rows">) {
    return (linked.loading && !linked.rows.length) || linked.failed || linked.partial ? name : tabCountLabel(name, linked.rows.length);
}

export function LinkedRecordsPanel({ linked, noun, nouns, createLabel, onCreate }: { linked: LinkedRecords; noun: string; nouns: string; createLabel: string; onCreate?: () => void }) {
    // A page at a time, so a record with many of them isn't a long scroll.
    const pages = usePagedList(linked.rows, 10);
    return (
        <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{nouns}</h3>
                {onCreate ? <Button variant="outline" size="sm" onClick={onCreate}><Plus className="size-4" />{createLabel}</Button> : null}
            </div>
            {linked.failed ? (
                <ErrorState variant="inline" description={`The ${nouns.toLowerCase()} couldn't be loaded.`} onRetry={linked.reload} />
            ) : linked.loading && !linked.rows.length ? (
                <div className="space-y-2" aria-busy="true"><Skeleton className="h-12" /><Skeleton className="h-12" /></div>
            ) : linked.rows.length ? (
                <ul className="divide-y rounded-lg border">
                    {pages.items.map((row) => (
                        <li key={row.id}>
                            <HoverLink href={row.href} className="flex items-center justify-between gap-4 px-3 py-2.5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                                <span className="min-w-0">
                                    <span className="block truncate font-medium">{row.title}</span>
                                    {row.detail ? <span className="block truncate text-sm text-muted-foreground">{row.detail}</span> : null}
                                </span>
                                {row.at ? <span className="shrink-0 text-sm text-muted-foreground">{formatWorkspaceDate(row.at)}</span> : null}
                            </HoverLink>
                        </li>
                    ))}
                </ul>
            ) : (
                <p className="py-4 text-center text-sm text-muted-foreground">No {nouns.toLowerCase()} yet.</p>
            )}
            <ListPager paging={pages} label={nouns} />
            {linked.partial ? <p className="text-xs text-muted-foreground">Only the newest {nouns.toLowerCase()} are shown, so an older {noun} may be missing here. Search the {nouns} page for the rest.</p> : null}
        </div>
    );
}
