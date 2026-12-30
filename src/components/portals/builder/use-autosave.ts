"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { portalApi, saidBy } from "../portal-api";
import { createAutosave } from "./autosave";
import type { BuilderStore } from "./store";

export function useAutosave(store: BuilderStore, portalId: string, savedAt: string, readOnly: boolean) {
    const [autosave] = useState(() => createAutosave(store, { save: (input) => portalApi.saveDraft(portalId, input), load: () => portalApi.get(portalId).then((answer) => answer.portal) }, savedAt, readOnly));
    const info = useSyncExternalStore(autosave.subscribe, autosave.get, autosave.get);
    useEffect(() => {
        const stop = autosave.start();
        // Somebody going to another tab or closing this one: what is there goes now.
        const away = () => { if (window.document.visibilityState === "hidden") void autosave.saveNow(); };
        window.document.addEventListener("visibilitychange", away);
        return () => { window.document.removeEventListener("visibilitychange", away); stop(); };
    }, [autosave]);
    return useMemo(() => ({ ...info, saveNow: autosave.saveNow, settle: (keep: "mine" | "theirs") => autosave.settle(keep).catch((error) => { toast.error(saidBy(error)); }) }), [info, autosave]);
}

/**
 * A link pressed before the last change is saved: it is saved first, then the page changes, without a question. Only
 * when that doesn't work the press goes on to useUnsavedChangesGuard, which asks. The window comes before the document
 * the guard listens on.
 */
export function useSaveBeforeLeaving(dirty: boolean, saveNow: () => Promise<boolean>) {
    const router = useRouter(), state = useRef({ busy: false, asked: false });
    useEffect(() => {
        if (!dirty) return;
        const press = async (event: MouseEvent) => {
            const now = state.current;
            if (now.asked || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
            if (!anchor || anchor.target === "_blank" || anchor.hasAttribute("download") || anchor.closest("[data-canvas-page]")) return;
            const url = new URL(anchor.href, window.location.href);
            if (url.origin !== window.location.origin || (url.pathname === window.location.pathname && url.search === window.location.search)) return;
            event.preventDefault(); event.stopPropagation();
            if (now.busy) return;
            now.busy = true;
            const saved = await saveNow().catch(() => false);
            now.busy = false;
            if (saved) router.push(url.pathname + url.search + url.hash);
            else { now.asked = true; anchor.click(); now.asked = false; }
        };
        window.addEventListener("click", press, true);
        return () => window.removeEventListener("click", press, true);
    }, [dirty, saveNow, router]);
}
