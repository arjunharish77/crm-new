// Whether the page before this one, in this tab, is a CRM page: decides what the Back arrow on a record
// does (UI review 23 Dec 2026). history.length can't tell: a new tab and an outside site count in it too.

const APP_ROOT = "/dashboard";
let pagesSeen = 0;
let lastPathname: string | null = null;

/** Called by the dashboard shell on every page; used only where the browser can't list its history. */
export function noteAppPage(pathname: string) {
    if (pathname === lastPathname) return;
    lastPathname = pathname;
    pagesSeen += 1;
}

type HistoryEntry = { url?: string | null };
type NavigationLike = { entries: () => HistoryEntry[]; currentEntry?: { index: number } | null };

export function previousPageIsApp(navigation: NavigationLike | undefined, seen: number): boolean {
    if (!navigation?.currentEntry) return seen > 1;
    const url = navigation.entries()[navigation.currentEntry.index - 1]?.url;
    if (!url) return false;
    try {
        const { pathname } = new URL(url);
        return pathname === APP_ROOT || pathname.startsWith(`${APP_ROOT}/`);
    } catch {
        return false;
    }
}

export function cameFromApp(): boolean {
    return previousPageIsApp((window as unknown as { navigation?: NavigationLike }).navigation, pagesSeen);
}
