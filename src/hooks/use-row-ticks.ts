import { useEffect, useMemo, useState } from "react";
import { fetchMatchingIds } from "@/lib/bulk-selection";

// Not part of which rows match, so a change of these keeps the ticks.
const NOT_A_FILTER = ["page", "limit", "sort", "dir"];
export function filtersOnly(request: URLSearchParams | string): string {
    const params = new URLSearchParams(request);
    for (const key of NOT_A_FILTER) params.delete(key);
    return params.toString();
}

/**
 * The ticked rows of a list that is paged by the server, for its table, its selection bar and what is done to them.
 * Ticks stay from page to page and go when the filters change: they belong to the list as it was then.
 */
export function useRowTicks({ rows, total, listPath, request }: { rows: ReadonlyArray<{ id: string }>; total: number; listPath: string; request: URLSearchParams | string }) {
    const [ticked, setTicked] = useState<string[]>([]);
    const [all, setAll] = useState(false);
    const filters = filtersOnly(request);
    const clear = () => { setTicked([]); setAll(false); };
    useEffect(() => { setTicked([]); setAll(false); }, [filters]);
    const here = useMemo(() => rows.map((row) => row.id), [rows]);
    return {
        ids: all ? here : ticked,
        all, clear,
        count: all ? total : ticked.length,
        table: {
            enableRowSelection: true,
            rowSelectionIds: all ? here : ticked,
            onRowSelectionIdsChange: (ids: string[]) => { const shown = new Set(here); setTicked([...(all ? [] : ticked.filter((id) => !shown.has(id))), ...ids]); setAll(false); },
        },
        bar: { count: all ? total : ticked.length, totalMatching: total, allMatchingSelected: all, onSelectAllMatching: () => setAll(true), onClear: clear },
        /** For an export: none means everything the filters match. */
        exportIds: all ? [] : ticked,
        resolveIds: async () => (all ? fetchMatchingIds(listPath, filters) : ticked),
    };
}
