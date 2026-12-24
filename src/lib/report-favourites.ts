// Starred reports follow the person to every device (owner decision, 23 Dec 2026): the server keeps
// them with their preferences. Other favourites (leads, tasks, views) stay in the browser.
// Pure, so the screens (hooks/use-report-favourites.ts) and the server share it.

/** A standard report's key, or "custom:<id>" for a saved report. */
export const REPORT_KEY = /^(custom:[A-Za-z0-9-]{1,64}|[a-z0-9_]{1,80})$/;

export type ReportFavourites = { standard: string[]; saved: Array<{ id: string; name: string }> };
export const NO_REPORT_FAVOURITES: ReportFavourites = { standard: [], saved: [] };
