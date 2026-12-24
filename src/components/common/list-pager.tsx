"use client";

import { useMemo, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Lists drawn as cards or rows (not tables) show a page at a time (owner, 23 Dec 2026: no list
 * should be a long scroll). Tables page themselves in `ui/table` and `ui/data-table`. On paper every
 * item is drawn and the pager is left out, as for tables. */
export const LIST_PAGE_SIZE = 10;

export type PageRange = {
    /** The page on screen, from 0. */
    page: number;
    pages: number;
    /** Slice bounds into the list: `items.slice(start, end)`. */
    start: number;
    end: number;
    /** "first–last of total", counted from 1; both 0 for an empty list. */
    first: number;
    last: number;
    total: number;
    pageSize: number;
    hasPrevious: boolean;
    hasNext: boolean;
};

/** The page maths. A page that no longer exists (the list got shorter) goes back to the first page. */
export function pageRange(total: number, pageSize: number, page: number): PageRange {
    const size = Math.max(1, Math.floor(pageSize) || 1);
    const count = Math.max(0, Math.floor(total) || 0);
    const pages = Math.max(1, Math.ceil(count / size));
    const current = Number.isInteger(page) && page >= 0 && page < pages ? page : 0;
    const start = current * size;
    const end = Math.min(start + size, count);
    return { page: current, pages, start, end, first: count ? start + 1 : 0, last: end, total: count, pageSize: size, hasPrevious: current > 0, hasNext: current < pages - 1 };
}

// Whether the page is being printed. Paper has no Next button, so a paged list draws every item
// while this is on. The browser says so twice: "beforeprint"/"afterprint", and the print media query
// (which is also what a print preview or a PDF export switches). The list is drawn again inside the
// event itself (flushSync), before the browser lays the paper out.
let printing = false;
const printListeners = new Set<() => void>();
let stopWatchingPrint: (() => void) | null = null;

function setPrinting(next: boolean) {
    if (printing === next) return;
    printing = next;
    const tell = () => printListeners.forEach((listener) => listener());
    try {
        flushSync(tell);
    } catch {
        // Asked for while React was busy: the lists are drawn again a moment later instead.
        tell();
    }
}

function watchPrint() {
    const query = typeof window.matchMedia === "function" ? window.matchMedia("print") : null;
    const before = () => setPrinting(true);
    const after = () => setPrinting(!!query?.matches);
    const changed = (event: { matches: boolean }) => setPrinting(event.matches);
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    query?.addEventListener?.("change", changed);
    printing = !!query?.matches;
    return () => {
        window.removeEventListener("beforeprint", before);
        window.removeEventListener("afterprint", after);
        query?.removeEventListener?.("change", changed);
        printing = false;
    };
}

/** For `useSyncExternalStore`. The window is watched only while a paged list is on screen. */
export function subscribeToPrinting(listener: () => void) {
    printListeners.add(listener);
    if (printListeners.size === 1) stopWatchingPrint = watchPrint();
    return () => {
        printListeners.delete(listener);
        if (!printListeners.size) { stopWatchingPrint?.(); stopWatchingPrint = null; }
    };
}

export const isPrinting = () => printing;
const notPrinting = () => false;

/** The items a paged list draws: its page on screen, everything on paper. */
export function itemsToDraw<T>(items: readonly T[], start: number, end: number, onPaper: boolean): T[] {
    return onPaper ? items.slice() : items.slice(start, end);
}

export type PagedList<T> = PageRange & {
    /** The items of the page on screen; while the page is being printed, every item. */
    items: T[];
    setPage: Dispatch<SetStateAction<number>>;
    previous: () => void;
    next: () => void;
};

/**
 * One page of a list held in memory. A refresh that keeps the list as long keeps the page; a list
 * that got shorter than the page goes back to the first one, and so does a change of `resetKey`
 * (another tab, another record). Printing draws the whole list and comes back to the same page.
 */
export function usePagedList<T>(items: readonly T[], pageSize: number = LIST_PAGE_SIZE, resetKey?: unknown): PagedList<T> {
    const [page, setPage] = useState(0);
    const [key, setKey] = useState(resetKey);
    const keyChanged = !Object.is(key, resetKey);
    const range = pageRange(items.length, pageSize, keyChanged ? 0 : page);
    // Adjusting state while rendering: React renders again at once, before anything is painted.
    if (keyChanged) setKey(resetKey);
    if (range.page !== page) setPage(range.page);
    const { start, end } = range;
    const onPaper = useSyncExternalStore(subscribeToPrinting, isPrinting, notPrinting);
    const pageItems = useMemo(() => itemsToDraw(items, start, end, onPaper), [items, start, end, onPaper]);
    return {
        ...range,
        items: pageItems,
        setPage,
        previous: () => setPage((current) => Math.max(0, current - 1)),
        next: () => setPage((current) => Math.min(range.pages - 1, current + 1)),
    };
}

type Paging = Pick<PagedList<unknown>, "pages" | "first" | "last" | "total" | "hasPrevious" | "hasNext" | "previous" | "next">;

/**
 * The footer of a paged list: "1–10 of 37" with Previous and Next. Nothing when everything fits on
 * one page. `more` is for a list the server hands over in parts: on the last page, Next becomes a
 * button that fetches the next part.
 */
export function ListPager({ paging, label, more, className }: {
    paging: Paging;
    /** What the list holds, for screen readers: "Calls". */
    label: string;
    more?: { label: string; loading?: boolean; onLoad: () => void } | null;
    className?: string;
}) {
    if (paging.pages <= 1 && !more) return null;
    const loadsMore = !!more && !paging.hasNext;
    const range = paging.total ? `${paging.first.toLocaleString()}–${paging.last.toLocaleString()} of ${paging.total.toLocaleString()}${more ? " so far" : ""}` : "";
    // aria-disabled, not disabled: a button at the first or last page keeps the keyboard focus.
    const off = "aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-card";
    const forwardOff = !loadsMore && !paging.hasNext;
    return (
        <nav aria-label={`${label} pages`} className={cn("flex flex-wrap items-center justify-end gap-2 text-sm text-muted-foreground print:hidden", className)}>
            <span className="tabular-nums" aria-live="polite">{range}</span>
            {paging.pages > 1 ? (
                <Button type="button" variant="outline" size="sm" aria-label="Previous page" aria-disabled={!paging.hasPrevious || undefined} onClick={paging.hasPrevious ? paging.previous : undefined} className={off}>
                    Previous
                </Button>
            ) : null}
            <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={loadsMore ? undefined : "Next page"}
                aria-disabled={forwardOff || undefined}
                isLoading={loadsMore && !!more.loading}
                onClick={loadsMore ? more.onLoad : forwardOff ? undefined : paging.next}
                className={off}
            >
                {loadsMore ? more.label : "Next"}
            </Button>
        </nav>
    );
}
