"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";

// One query-string value as React state (UI/UX plan Phase 1, useUrlState): tabs, filters and
// views survive reload, can be bookmarked and shared, and Back goes to the previous value.
// Reads window.location instead of useSearchParams, matching the app's pages, which aren't
// wrapped in Suspense. `fallback` is used when the parameter is missing or not allowed.
// Next's router changes the URL through history.pushState/replaceState, which fires no event, so a
// link that changes only the query (Settings › Phone system → ?section=phone-system on the page
// already open) wasn't noticed. Patched once to announce every change as "app:locationchange".
const LOCATION_EVENT = "app:locationchange";
function watchHistory() {
    if (typeof window === "undefined" || (window as any).__appHistoryWatched) return;
    (window as any).__appHistoryWatched = true;
    for (const method of ["pushState", "replaceState"] as const) {
        const original = window.history[method];
        window.history[method] = function patched(this: History, ...args: Parameters<History["pushState"]>) {
            const result = original.apply(this, args);
            queueMicrotask(() => window.dispatchEvent(new Event(LOCATION_EVENT)));
            return result;
        };
    }
}

// The router changes the address a moment after it is asked to. Until then window.location still has
// the old query, so a second value set in that moment (a tab, then a tab inside it) would write the
// first one's old value back. The newest query asked for is kept here until the address has it.
const PENDING_MS = 2000; // given up on after this: another navigation replaced it
let pending: { pathname: string; search: string; at: number } | null = null;

/** The query string as it is, or as it is about to be. */
export function currentSearch(location: { pathname: string; search: string }, now = Date.now()): string {
    if (pending && (pending.pathname !== location.pathname || pending.search === location.search || now - pending.at > PENDING_MS)) pending = null;
    return pending ? pending.search : location.search;
}

/** The query with one value changed, remembered as the one about to be shown. */
export function nextSearch(location: { pathname: string; search: string }, key: string, value: string | null, now = Date.now()): string {
    const params = new URLSearchParams(currentSearch(location, now));
    if (value === null) params.delete(key);
    else params.set(key, value);
    const query = params.toString();
    const search = query ? `?${query}` : "";
    pending = { pathname: location.pathname, search, at: now };
    return search;
}

/** Back and Forward: the address shown is the one meant. */
export function forgetPendingSearch() {
    pending = null;
}

export function useUrlState<T extends string>(key: string, fallback: T, options: { allowed?: readonly T[]; push?: boolean } = {}) {
    const router = useRouter();
    const pathname = usePathname();
    const read = useCallback((): T => {
        if (typeof window === "undefined") return fallback;
        const raw = new URLSearchParams(currentSearch(window.location)).get(key);
        if (raw === null) return fallback;
        return options.allowed && !options.allowed.includes(raw as T) ? fallback : (raw as T);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key, fallback, (options.allowed ?? []).join("|")]);

    const [value, setValue] = useState<T>(fallback);

    useEffect(() => {
        watchHistory();
        setValue(read());
        const onChange = () => setValue(read());
        const onHistory = () => { forgetPendingSearch(); onChange(); };
        window.addEventListener("popstate", onHistory);
        window.addEventListener(LOCATION_EVENT, onChange);
        return () => {
            window.removeEventListener("popstate", onHistory);
            window.removeEventListener(LOCATION_EVENT, onChange);
        };
    }, [read, pathname]);

    const update = useCallback((next: T) => {
        setValue(next);
        const search = nextSearch(window.location, key, next === fallback ? null : next);
        const url = `${window.location.pathname}${search}${window.location.hash}`;
        if (options.push) router.push(url, { scroll: false });
        else router.replace(url, { scroll: false });
    }, [fallback, key, options.push, router]);

    return [value, update] as const;
}
