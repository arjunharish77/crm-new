"use client";

import { createContext, useContext } from "react";
import { Loader2, Search } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

// Search is downloaded when it is first needed (lazy-window). Ctrl/Cmd+K is followed by typing
// straight away, so while the code is on its way this box stands in for it: the same window with
// the same search field, focused at once. What is typed stays in the field and is handed to the
// real search when it arrives; none of it reaches the page's single-key shortcuts (review
// 24 Dec 2026: "c" opened the Create menu, and on Leads "a" selected every lead).

type SearchOpeningState = {
    /** Search was asked for and has not been closed. */
    open: boolean;
    text: string;
    onText: (text: string) => void;
    onClose: () => void;
};

export const SearchOpeningContext = createContext<SearchOpeningState | null>(null);

/** When to fetch search after the page has loaded: once the browser is idle, at the latest after this long. */
export const SEARCH_PRELOAD_AT_MOST_MS = 1500;

/** Runs `work` when the browser is idle; returns how to call it off. */
export function whenIdle(work: () => void, atMostMs: number = SEARCH_PRELOAD_AT_MOST_MS): () => void {
    if (typeof window === "undefined") return () => undefined;
    if (typeof window.requestIdleCallback === "function") {
        const id = window.requestIdleCallback(work, { timeout: atMostMs });
        return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(work, Math.min(atMostMs, 200));
    return () => window.clearTimeout(id);
}

/** Shown in place of search while its code is fetched. Draws nothing once search is closed. */
export function SearchOpening() {
    const state = useContext(SearchOpeningContext);
    if (!state?.open) return null;
    return (
        <Dialog open onOpenChange={(next) => { if (!next) state.onClose(); }}>
            <DialogContent showCloseButton={false} className="max-w-2xl overflow-hidden bg-popover p-0 text-popover-foreground">
                <DialogTitle className="sr-only">Search</DialogTitle>
                <DialogDescription className="sr-only">Search is opening. What you type is kept.</DialogDescription>
                <div className="flex items-center border-b px-3">
                    <Search className="mr-2 h-4 w-4 shrink-0 opacity-50" aria-hidden />
                    <input
                        autoFocus
                        aria-label="Search records, pages and commands"
                        className="flex h-12 w-full rounded-md bg-transparent py-3 text-sm outline-none placeholder:text-muted-foreground"
                        placeholder="Search leads, cases, applications… or type a command"
                        value={state.text}
                        onChange={(event) => state.onText(event.target.value)}
                    />
                    <Loader2 className="mr-2 h-4 w-4 animate-spin text-muted-foreground" aria-hidden />
                </div>
                <p role="status" className="px-4 py-3 text-sm text-muted-foreground">Opening search…</p>
            </DialogContent>
        </Dialog>
    );
}
