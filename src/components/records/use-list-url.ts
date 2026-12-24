"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useUrlState } from "@/hooks/use-url-state";

// A list's whole state in the URL, so opening a record and going back shows the same search, filters
// and page (P1). Several values often change together (a new filter also goes back to page 1), so they
// are written in one step; useUrlState writes one value per call and would lose the first of two.

export const LIST_PAGE_SIZES = [25, 50, 100] as const;
export type ListUrl<View extends string> = { q: string; view: View; sort: string; owner: string; filters: string; page: number; size: number };

export function parseListUrl<View extends string>(search: string, views: readonly View[]): ListUrl<View> {
    const params = new URLSearchParams(search);
    const view = params.get("view") as View | null;
    const page = Number(params.get("page"));
    const size = Number(params.get("size"));
    return {
        q: params.get("q") ?? "",
        view: view && views.includes(view) ? view : views[0],
        sort: params.get("sort") ?? "",
        owner: params.get("owner") ?? "",
        filters: params.get("filters") ?? "",
        page: Number.isInteger(page) && page > 1 ? page - 1 : 0,
        size: (LIST_PAGE_SIZES as readonly number[]).includes(size) ? size : LIST_PAGE_SIZES[0],
    };
}

/** The new query string: defaults are left out, and parameters that aren't the list's stay. */
export function listUrlSearch<View extends string>(current: string, next: ListUrl<View>, views: readonly View[]): string {
    const params = new URLSearchParams(current);
    const put = (key: string, value: string, isDefault: boolean) => { if (isDefault) params.delete(key); else params.set(key, value); };
    put("q", next.q, !next.q);
    put("view", next.view, next.view === views[0]);
    put("sort", next.sort, !next.sort);
    put("owner", next.owner, !next.owner);
    put("filters", next.filters, !next.filters);
    put("page", String(next.page + 1), next.page === 0);
    put("size", String(next.size), next.size === LIST_PAGE_SIZES[0]);
    const text = params.toString();
    return text ? `?${text}` : "";
}

/** Anything that changes which rows match goes back to page 1, unless the change names a page. */
export function nextListUrl<View extends string>(current: ListUrl<View>, patch: Partial<ListUrl<View>>): ListUrl<View> {
    return { ...current, page: 0, ...patch };
}

const sameUrl = (a: ListUrl<string>, b: ListUrl<string>) => (Object.keys(a) as Array<keyof ListUrl<string>>).every((key) => a[key] === b[key]);

export function useListUrl<View extends string>(views: readonly View[]) {
    const pathname = usePathname();
    // Announces links that change only the query of the open page ("app:locationchange").
    useUrlState("q", "");
    const [state, setState] = useState<ListUrl<View>>(() => parseListUrl("", views));
    // False until the URL has been read, so the first request already uses its filters.
    const [ready, setReady] = useState(false);
    const latest = useRef(state);
    const viewsRef = useRef(views);

    useEffect(() => {
        const read = () => {
            // A navigation to another page is announced before this one unmounts.
            if (window.location.pathname !== pathname) return;
            const next = parseListUrl(window.location.search, viewsRef.current);
            if (!sameUrl(latest.current, next)) { latest.current = next; setState(next); }
            setReady(true);
        };
        read();
        window.addEventListener("popstate", read);
        window.addEventListener("app:locationchange", read);
        return () => {
            window.removeEventListener("popstate", read);
            window.removeEventListener("app:locationchange", read);
        };
    }, [pathname]);

    const update = useCallback((patch: Partial<ListUrl<View>>) => {
        const next = nextListUrl(latest.current, patch);
        latest.current = next;
        setState(next);
        window.history.replaceState(null, "", `${window.location.pathname}${listUrlSearch(window.location.search, next, viewsRef.current)}${window.location.hash}`);
    }, []);

    return { state, ready, update };
}

// Where each list was scrolled to when it was left, by address. Going back shows the list again while
// its rows are still loading, so the browser's own scroll restore finds a short page and gives up.
const positions = new Map<string, number>();
let poppedAt = 0;
if (typeof window !== "undefined") window.addEventListener("popstate", () => { poppedAt = Date.now(); });

export function rememberListScroll(address: string, y: number) { positions.set(address, y); }
/** The position to go back to: only right after Back or Forward, and only once. */
export function takeListScroll(address: string, sinceBack: number): number | null {
    const y = positions.get(address);
    positions.delete(address);
    return y !== undefined && y > 0 && sinceBack >= 0 && sinceBack < 5000 ? y : null;
}

export function useListScrollRestore(rowsShown: boolean) {
    const pathname = usePathname();
    const place = useRef<{ address: string; y: number } | null>(null);
    const target = useRef<number | null>(null);

    useLayoutEffect(() => {
        const address = () => `${window.location.pathname}${window.location.search}`;
        target.current = takeListScroll(address(), Date.now() - poppedAt);
        const track = () => { if (window.location.pathname === pathname) place.current = { address: address(), y: window.scrollY }; };
        window.addEventListener("scroll", track, { passive: true });
        // A new filter changes the address without scrolling.
        window.addEventListener("app:locationchange", track);
        return () => {
            window.removeEventListener("scroll", track);
            window.removeEventListener("app:locationchange", track);
            if (place.current) rememberListScroll(place.current.address, place.current.y);
        };
    }, [pathname]);

    useEffect(() => {
        if (!rowsShown || target.current === null) return;
        const y = target.current;
        target.current = null;
        const frame = window.requestAnimationFrame(() => window.scrollTo(0, y));
        return () => window.cancelAnimationFrame(frame);
    }, [rowsShown]);
}
