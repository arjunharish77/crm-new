// The page a table that pages itself (ui/table's TableBody, ui/data-table's own paging) shows after
// its rows change. No React here, so the rule can be tested on its own.
//
// The page is kept while every row before it is still there, in the same order: a row edited,
// added or deleted on the page being looked at (or after it) doesn't move the person. Anything
// else is another list (a search, a filter, a new order), and starts on its first page. Before
// this (review 24 Dec 2026) a search typed while on page 4 showed "26–30 of 30": the last page of
// the answer, with the best matches a page back.

export function sameRowIds(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** `pageIndex` counts from 0. Rows without ids of their own are told apart by position ("0", "1", …). */
export function pageAfterRowsChange(previousIds: readonly string[], nextIds: readonly string[], pageIndex: number, pageSize: number): number {
    if (pageIndex <= 0 || pageSize <= 0) return 0;
    const before = pageIndex * pageSize;
    if (nextIds.length < before) return 0;
    for (let index = 0; index < before; index += 1) {
        if (previousIds[index] !== nextIds[index]) return 0;
    }
    // The rows before the page are untouched. The page itself may have emptied (its last row was
    // deleted): then the last page that has rows.
    return Math.min(pageIndex, Math.max(0, Math.ceil(nextIds.length / pageSize) - 1));
}

/** Ids for rows that have none: their positions. */
export function positionIds(count: number): string[] {
    return Array.from({ length: Math.max(0, count) }, (_, index) => String(index));
}

/**
 * For a table that pages itself and lets rows be ticked: the header box ticks one page, so once a
 * whole page is ticked the table offers the rest ("select-all"), and says so when every row is
 * ticked ("all-selected"). Nothing when the rows fit on one page or the page isn't fully ticked.
 */
export function ownSelectionOffer(pageIds: readonly string[], allIds: readonly string[], selectedIds: readonly string[]): "select-all" | "all-selected" | null {
    if (!pageIds.length || allIds.length <= pageIds.length) return null;
    const selected = new Set(selectedIds);
    if (!pageIds.every((id) => selected.has(id))) return null;
    return allIds.every((id) => selected.has(id)) ? "all-selected" : "select-all";
}
