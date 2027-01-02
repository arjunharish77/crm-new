"use client";

import { useSyncExternalStore } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { ChevronRight, Star } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { REPORT_GROUPS, type ReportGroup } from "@/lib/report-catalog";
import { storageGet, storageSet } from "@/lib/storage";
import { cn } from "@/lib/utils";

export type LibraryReport = { value: string; label: string; description: string; category: ReportGroup; href: string };

export type LibraryGroup = { name: string; reports: LibraryReport[] };

const FAVOURITES = "Favourites";

/** Every group the library can show, in order. */
export const LIBRARY_GROUP_NAMES: readonly string[] = [FAVOURITES, ...REPORT_GROUPS];

/** Favourites first (in the order they were starred), then the fixed groups; a starred report isn't listed twice. */
export function libraryGroups(reports: LibraryReport[], favourites: string[], search = ""): LibraryGroup[] {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matching = reports.filter((report) => {
        const text = `${report.label} ${report.category} ${report.description}`.toLowerCase();
        return words.every((word) => text.includes(word));
    });
    const starred = favourites.map((key) => matching.find((report) => report.value === key)).filter((report): report is LibraryReport => !!report);
    return [
        { name: FAVOURITES, reports: starred },
        ...REPORT_GROUPS.map((name) => ({ name, reports: matching.filter((report) => report.category === name && !favourites.includes(report.value)) })),
    ].filter((group) => group.reports.length > 0);
}

// Groups fold (owner, 24 Dec 2026: less scrolling), and this browser remembers which ones the
// person left open. Until they choose, the starred reports and the first group are open, so the
// whole library is about one screen. Read while rendering, like the table row height, so the list
// never opens one way and then changes.
const OPEN_KEY = "reports-library-open-groups";
const DEFAULT_OPEN: readonly string[] = [FAVOURITES, REPORT_GROUPS[0]];
// A choice made where browser storage is blocked still holds for the session.
let unsavedOpen: string | null = null;
let openCache: { raw: string | null; open: readonly string[] } = { raw: null, open: DEFAULT_OPEN };
const openListeners = new Set<() => void>();

function subscribeOpenGroups(onChange: () => void) {
    openListeners.add(onChange);
    window.addEventListener("storage", onChange);
    return () => {
        openListeners.delete(onChange);
        window.removeEventListener("storage", onChange);
    };
}

function readOpenGroups(): readonly string[] {
    const raw = unsavedOpen ?? storageGet(OPEN_KEY);
    if (raw !== openCache.raw) {
        let open = DEFAULT_OPEN;
        try {
            const saved: unknown = raw ? JSON.parse(raw) : null;
            if (Array.isArray(saved)) open = saved.filter((name): name is string => typeof name === "string");
        } catch {
            // Unreadable: the default.
        }
        openCache = { raw, open };
    }
    return openCache.open;
}

const defaultOpenGroups = () => DEFAULT_OPEN;

/** The names of the groups that are open. */
export function useOpenReportGroups(): readonly string[] {
    return useSyncExternalStore(subscribeOpenGroups, readOpenGroups, defaultOpenGroups);
}

export function setOpenReportGroups(names: readonly string[]) {
    const raw = JSON.stringify(names);
    unsavedOpen = storageSet(OPEN_KEY, raw) ? null : raw;
    openListeners.forEach((listener) => listener());
}

// Two-line rows (name, then what it shows) in columns wide enough to read the second line.
const LIST = "space-y-2";
const GROUP = "rounded-lg border bg-card";
const HEAD = "flex h-8 w-full items-center gap-2 px-3 text-sm font-semibold";
const GRID = "grid gap-x-3 border-t px-1.5 py-1 md:grid-cols-2 2xl:grid-cols-3";
const ROW = "relative flex h-11 min-w-0 items-center gap-2 rounded-md px-1.5";

/**
 * Stands in for the library until the person's starred reports are known. Starred reports go first
 * and leave their own group, so showing the list before then made every row move when the stars
 * arrived (UI review 23 Dec 2026, S2). Same groups, open or folded, and the same rows as the real list.
 */
export function ReportLibrarySkeleton({ groups, search }: { groups: LibraryGroup[]; search?: string }) {
    const open = useOpenReportGroups();
    const searching = !!search?.trim();
    return (
        <div className={LIST} role="status">
            <span className="sr-only">Loading reports</span>
            {groups.map((group) => (
                <div key={group.name} className={GROUP} aria-hidden>
                    <div className={HEAD}><Skeleton className="h-4 w-32" /></div>
                    {searching || open.includes(group.name) ? (
                        <ul className={GRID}>
                            {group.reports.map((report) => (
                                <li key={report.value} className={ROW}>
                                    <span className="min-w-0 flex-1">
                                        <Skeleton className="my-0.5 h-4 w-2/5" />
                                        <Skeleton className="my-0.5 h-3 w-4/5" />
                                    </span>
                                </li>
                            ))}
                        </ul>
                    ) : null}
                </div>
            ))}
        </div>
    );
}

export function ReportLibrary({ groups, favourites, onToggleFavourite, search }: { groups: LibraryGroup[]; favourites: string[]; onToggleFavourite: (key: string) => void; search?: string }) {
    const openGroups = useOpenReportGroups();
    // A search shows what it found in every group; the folds come back when the box is cleared.
    const searching = !!search?.trim();
    if (!groups.length) {
        return searching
            ? <EmptyState kind="no-match" title="No reports found" description={`Nothing matches “${search!.trim()}”.`} />
            : <EmptyState title="No standard reports" description="Your role doesn't include any standard reports. Ask an admin if you need one." />;
    }
    return (
        <div className={LIST}>
            {groups.map((group) => {
                const id = `reports-${group.name.toLowerCase().replace(/\s+/g, "-")}`;
                const open = searching || openGroups.includes(group.name);
                const count = <span className="text-xs font-normal text-muted-foreground tabular-nums">{group.reports.length}<span className="sr-only">{group.reports.length === 1 ? " report" : " reports"}</span></span>;
                return (
                    <section key={group.name} aria-labelledby={id} className={GROUP}>
                        <h2 id={id}>
                            {searching ? <span className={HEAD}>{group.name}{count}</span> : (
                                <button
                                    type="button"
                                    aria-expanded={open}
                                    aria-controls={`${id}-list`}
                                    onClick={() => setOpenReportGroups(open ? openGroups.filter((name) => name !== group.name) : [...openGroups, group.name])}
                                    className={cn(HEAD, "rounded-lg text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", open && "rounded-b-none")}
                                >
                                    <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} aria-hidden />
                                    {group.name}
                                    {count}
                                </button>
                            )}
                        </h2>
                        {open ? (
                            <ul id={`${id}-list`} className={GRID}>
                                {group.reports.map((report) => {
                                    const starred = favourites.includes(report.value);
                                    return (
                                        <li key={report.value} className={cn(ROW, "transition-colors focus-within:ring-2 focus-within:ring-ring hover:bg-muted")}>
                                            <span className="min-w-0 flex-1">
                                                {/* The link covers the row, so it carries the full second line as its tooltip; the star sits above it. */}
                                                <HoverLink href={report.href} title={report.description} className="block truncate text-sm font-medium after:absolute after:inset-0 after:rounded-md focus-visible:outline-none">{report.label}</HoverLink>
                                                <span className="block truncate text-xs text-muted-foreground">{report.description}</span>
                                            </span>
                                            <button type="button" aria-pressed={starred} aria-label={`Favourite: ${report.label}`} title={starred ? "Remove from favourites" : "Add to favourites"} onClick={() => onToggleFavourite(report.value)} className="relative z-[1] flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                                <Star className={cn("size-4", starred ? "fill-amber-500 text-amber-500" : "text-muted-foreground")} aria-hidden />
                                            </button>
                                        </li>
                                    );
                                })}
                            </ul>
                        ) : null}
                    </section>
                );
            })}
        </div>
    );
}
