// Where the keyboard focus goes when a window closes: back to what opened it. A window opened from a
// menu item (Create › Task, a row's menu) can't go back to the item, which is gone with its menu, so
// it goes to the button that opened the menu. Without this the focus fell to the top of the page
// (review 24 Dec 2026).

type FocusTarget = { isConnected: boolean; focus: () => void };
type OpenerLike = FocusTarget & { closest?: (selector: string) => { getAttribute: (name: string) => string | null } | null };

/**
 * Taken when the window opens: the element that had the focus and, when that is an item of a menu,
 * the menu's own button (a menu names it with aria-labelledby).
 */
export function focusReturnTargets(active: OpenerLike | null, byId: (id: string) => FocusTarget | null): FocusTarget[] {
    if (!active) return [];
    const menuButtonId = active.closest?.('[role="menu"]')?.getAttribute("aria-labelledby");
    const menuButton = menuButtonId ? byId(menuButtonId) : null;
    return menuButton ? [active, menuButton] : [active];
}

/** Used when the window closes: focuses the first target still on the page. False when none is. */
export function returnFocus(targets: readonly FocusTarget[]): boolean {
    const target = targets.find((item) => item.isConnected);
    if (!target) return false;
    target.focus();
    return true;
}

/** `focusReturnTargets` for the page as it is now. */
export function currentFocusReturnTargets(): FocusTarget[] {
    if (typeof document === "undefined") return [];
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return focusReturnTargets(active, (id) => document.getElementById(id));
}
