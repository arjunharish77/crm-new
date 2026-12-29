// "Do this to all the ticked rows", shared by the server and the screens (components/bulk-actions/bulk-window.tsx).

/** The most rows one run may change, also with "Select all matching". */
export const BULK_MOST = 1000;
/** The most rows in one request. The server may do fewer: it stops in time and gives the others back as `rest`. */
export const BULK_AT_ONCE = 100;

/** `label` is the record's number, or null for one this person can't open. */
export type BulkRefusal = {
    id: string; label: string | null; reason: string;
    /** Nothing is wrong with the record: trying again may do it. */
    again?: boolean;
};
export type BulkAnswer = {
    changed: number;
    /** Were already as asked, so nothing was done. */
    same: number;
    refused: BulkRefusal[];
    /** Not reached in the time of one request: to be sent again. */
    rest: string[];
};

/** "IT-1, IT-2, IT-3 and 37 more" */
export function shortList(items: readonly string[], total = items.length, most = 3): string {
    const shown = items.slice(0, most), more = total - shown.length;
    return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0] ?? "";
}
