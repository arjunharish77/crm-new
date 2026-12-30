import { findNode } from "@/lib/portals/edit";
import type { PortalDocument } from "@/lib/portals/document";

// What the builder is working on: the document, its history and what is selected. A plain reducer and a tiny store
// around it, so it can be tested without a page and handlers always read what is current.

/** What the canvas shows: a page, or a shared part by itself. */
export type OpenPlace = { pageId: string; partId?: undefined } | { partId: string; pageId?: undefined };
type Step = { document: PortalDocument; place: OpenPlace; selectedId: string | null };
export type BuilderState = Step & {
    past: Step[]; future: Step[];
    /** Changes of the same group within a moment (typing in one field) are one step back. */
    group: string | null; groupAt: number;
    /** What the server has, and which revision that was. */
    saved: PortalDocument; revision: number;
    /** The page that was open before a shared part, to go back to. */
    cameFrom?: string;
};
export type BuilderAction =
    | { type: "change"; document: PortalDocument; group?: string; select?: string | null; place?: OpenPlace; at?: number }
    | { type: "undo" } | { type: "redo" }
    | { type: "select"; id: string | null }
    | { type: "open"; place: OpenPlace; select?: string | null }
    /** The server took `sent`; `document` is what it kept (its cleaned form). */
    | { type: "saved"; sent: PortalDocument; document: PortalDocument; revision: number }
    /** Theirs instead of ours, after somebody else changed the portal. */
    | { type: "load"; document: PortalDocument; revision: number };

export const HISTORY = 100, GROUP_MS = 1500;

export const firstPlace = (document: PortalDocument): OpenPlace => ({ pageId: (document.pages.find((page) => page.path === "") ?? document.pages[0]).id });
export const startState = (document: PortalDocument, revision: number, place?: OpenPlace): BuilderState => settled({ document, place: place ?? firstPlace(document), selectedId: null, past: [], future: [], group: null, groupAt: 0, saved: document, revision });

/** The page or part shown and the block selected are always ones that exist. */
function settled(state: BuilderState): BuilderState {
    const { document, place } = state;
    const there = place.partId !== undefined ? document.parts.some((part) => part.id === place.partId) : document.pages.some((page) => page.id === place.pageId);
    const nextPlace = there ? place : firstPlace(document);
    const selected = state.selectedId ? findNode(document, state.selectedId) : null;
    const selectedId = selected && (nextPlace.partId !== undefined ? selected.partId === nextPlace.partId : selected.pageId === nextPlace.pageId) ? state.selectedId : null;
    return nextPlace === place && selectedId === state.selectedId ? state : { ...state, place: nextPlace, selectedId };
}
const stepOf = ({ document, place, selectedId }: BuilderState): Step => ({ document, place, selectedId });

export function reduce(state: BuilderState, action: BuilderAction): BuilderState {
    switch (action.type) {
        case "change": {
            if (action.document === state.document) return action.select === undefined && !action.place ? state : settled({ ...state, place: action.place ?? state.place, selectedId: action.select === undefined ? state.selectedId : action.select });
            const at = action.at ?? Date.now();
            const together = !!action.group && action.group === state.group && at - state.groupAt < GROUP_MS && state.past.length > 0;
            return settled({
                ...state, document: action.document, place: action.place ?? state.place, selectedId: action.select === undefined ? state.selectedId : action.select,
                past: together ? state.past : [...state.past.slice(-(HISTORY - 1)), stepOf(state)], future: [], group: action.group ?? null, groupAt: at,
            });
        }
        case "undo": {
            const back = state.past.at(-1);
            return back ? settled({ ...state, ...back, past: state.past.slice(0, -1), future: [stepOf(state), ...state.future].slice(0, HISTORY), group: null }) : state;
        }
        case "redo": {
            const next = state.future[0];
            return next ? settled({ ...state, ...next, past: [...state.past, stepOf(state)].slice(-HISTORY), future: state.future.slice(1), group: null }) : state;
        }
        case "select": return action.id === state.selectedId ? state : settled({ ...state, selectedId: action.id, group: null });
        case "open": return settled({ ...state, cameFrom: state.place.pageId ?? state.cameFrom, place: action.place, selectedId: action.select ?? null, group: null });
        case "saved": {
            // Cleaned text only comes in when nothing was typed since; otherwise the next save brings it.
            const untouched = state.document === action.sent, kept = keepSame(action.sent, action.document);
            return settled({ ...state, revision: action.revision, saved: untouched ? kept : action.sent, document: untouched ? kept : state.document });
        }
        case "load": return settled({ ...startState(action.document, action.revision, state.place), selectedId: state.selectedId });
    }
}
export const isDirty = (state: BuilderState) => state.document !== state.saved;

export type BuilderStore = { get: () => BuilderState; dispatch: (action: BuilderAction) => void; subscribe: (listener: () => void) => () => void };
export function createBuilderStore(start: BuilderState): BuilderStore {
    let state = start;
    const listeners = new Set<() => void>();
    return {
        get: () => state,
        dispatch(action) { const next = reduce(state, action); if (next === state) return; state = next; for (const listener of [...listeners]) listener(); },
        subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
}

/** `next`, with every part that is the same as before still the very same object, so only what differs is drawn again. */
export function keepSame<T>(before: T, next: T): T {
    if (before === next || !before || !next || typeof before !== "object" || typeof next !== "object" || Array.isArray(before) !== Array.isArray(next)) return next;
    if (Array.isArray(next)) {
        const old = before as unknown[], out = next.map((entry, at) => at < old.length ? keepSame(old[at], entry) : entry);
        return (out.length === old.length && out.every((entry, at) => entry === old[at]) ? before : out) as T;
    }
    const old = before as Record<string, unknown>, now = next as Record<string, unknown>, out: Record<string, unknown> = {};
    let same = true;
    for (const name of Object.keys(now)) { out[name] = Object.hasOwn(old, name) ? keepSame(old[name], now[name]) : now[name]; if (out[name] !== old[name]) same = false; }
    return (same && Object.keys(old).every((name) => old[name] === undefined || Object.hasOwn(now, name)) ? before : out) as T;
}

/** The selected block and everything around it: the tab or question that holds it is the one that shows. */
export function trailOf(document: PortalDocument, id: string | null): ReadonlySet<string> {
    const place = id ? findNode(document, id) : null;
    return new Set(place ? [...place.trail.map((node) => node.id), place.node.id] : []);
}

/**
 * The document for everything that isn't a block (theme, menus, forms, addresses): the older one as long as only
 * blocks on pages changed, so a letter typed in one block doesn't draw all the others again.
 */
export function stableDocument(older: PortalDocument | null, next: PortalDocument): PortalDocument {
    if (!older || older === next) return next;
    for (const key of Object.keys(next) as Array<keyof PortalDocument>) if (key !== "pages" && older[key] !== next[key]) return next;
    if (older.pages.length !== next.pages.length) return next;
    const same = next.pages.every((page, at) => {
        const before = older.pages[at] as Record<string, unknown>;
        if (before === page) return true;
        const names = new Set([...Object.keys(before), ...Object.keys(page)]);
        names.delete("sections");
        return [...names].every((name) => before[name] === (page as Record<string, unknown>)[name]);
    });
    return same ? older : next;
}
