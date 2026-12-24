"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { DialogsContext, type Dialogs } from "@/components/common/dialogs-context";

// Whether the editor can close now. With unsaved changes it asks in the app's own dialog and answers
// "not yet"; on Discard it runs `retry`, the same close request, which then goes through.
export type DismissGuard = (retry: () => void) => boolean;

export const EditorDismissContext = createContext<((guard: DismissGuard) => () => void) | null>(null);

const QUESTION = "Discard your unsaved changes?";

type GuardState = { dirty: boolean; pending: boolean; onDiscard?: () => void; confirm?: Dialogs["confirm"] };

// An editor drawn outside DialogsProvider has no app dialog to ask through. It asks with the browser's
// own question instead, and where even that is missing the close goes through: a window that can
// never be closed is worse than a lost draft (review 24 Dec 2026: the Disposition window).
function askInBrowser(): boolean {
    return typeof window === "undefined" || typeof window.confirm !== "function" || window.confirm(QUESTION);
}

/** The guard itself, apart from React so its rules can be tested: `read` gives the editor's state now. */
export function createDismissGuard(read: () => GuardState): DismissGuard {
    let phase: "idle" | "asking" | "discarding" = "idle";
    return (retry) => {
        const state = read();
        if (state.pending) return false;
        if (!state.dirty || phase === "discarding") return true;
        if (phase === "asking") return false;
        if (!state.confirm) {
            if (!askInBrowser()) return false;
            state.onDiscard?.();
            return true;
        }
        phase = "asking";
        state.confirm({ title: QUESTION, confirmLabel: "Discard", cancelLabel: "Keep editing", destructive: true }).then((discard) => {
            phase = discard ? "discarding" : "idle";
            if (!discard) return;
            read().onDiscard?.();
            try { retry(); } finally { phase = "idle"; }
        }, () => { phase = "idle"; });
        return false;
    };
}

/** Opt-in guard for dialog dismissal and document unload; does not intercept SPA routing. */
export function useEditorDismissGuard(dirty: boolean, pending: boolean, onDiscard?: () => void): DismissGuard {
    const register = useContext(EditorDismissContext);
    const confirm = useContext(DialogsContext)?.confirm;
    const state = useRef<GuardState>({ dirty, pending, onDiscard, confirm });
    useLayoutEffect(() => { state.current = { dirty, pending, onDiscard, confirm }; }, [dirty, pending, onDiscard, confirm]);
    const canDismiss = useMemo(() => createDismissGuard(() => state.current), []);
    useEffect(() => register?.(canDismiss), [register, canDismiss]);
    useEffect(() => {
        if (!dirty && !pending) return;
        const unload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
        window.addEventListener("beforeunload", unload);
        return () => window.removeEventListener("beforeunload", unload);
    }, [dirty, pending]);
    return canDismiss;
}
