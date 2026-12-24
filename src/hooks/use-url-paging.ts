"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { currentSearch, useUrlState } from "@/hooks/use-url-state";

// The page number and page size of a list, kept in the address (?page=3&size=50), so opening a record
// and going back shows the same page. For lists whose search and filters use useUrlState; the Leads
// and Cases lists keep their whole state in one step instead (use-list-url.ts).

const SIZES = ["25", "50", "100"] as const;

/** ?page= counts from 1; the list counts from 0. Anything else is the first page. */
export function pageFromParam(value: string): number {
    const page = Number(value);
    return Number.isInteger(page) && page > 1 ? page - 1 : 0;
}

export function useUrlPaging() {
    const [pageParam, setPageParam] = useUrlState<string>("page", "1");
    const [sizeParam, setSizeParam] = useUrlState<string>("size", "25", { allowed: SIZES });
    // False until the address has been read, so the first request already asks for the right page and filters.
    const [ready, setReady] = useState(false);
    useEffect(() => { setReady(true); }, []);

    const paging = useMemo(() => ({ page: pageFromParam(pageParam), pageSize: Number(sizeParam) }), [pageParam, sizeParam]);
    const firstPage = useCallback(() => {
        if (new URLSearchParams(currentSearch(window.location)).has("page")) setPageParam("1");
    }, [setPageParam]);
    const changePaging = useCallback((next: { pageIndex: number; pageSize: number }) => {
        setPageParam(String(next.pageIndex + 1));
        if (String(next.pageSize) !== sizeParam) setSizeParam(String(next.pageSize));
    }, [setPageParam, setSizeParam, sizeParam]);

    return { paging, ready, firstPage, changePaging };
}
