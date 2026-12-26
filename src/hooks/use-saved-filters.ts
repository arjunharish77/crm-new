"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { cleanSavedFilters, withImportedFilters, withSavedFilter, type SavedFilter } from "@/lib/saved-filters";
import { storageGet, storageRemove, userScopedKey } from "@/lib/storage";

type Answer = { filters: SavedFilter[] };
const browserKey = (list: string) => userScopedKey(`advanced-filters.${list}`);

/** The filters this browser kept before they moved to the CRM (Dec 2026). */
export function browserFilters(list: string): SavedFilter[] {
    try {
        return cleanSavedFilters(JSON.parse(storageGet(browserKey(list)) ?? "[]"));
    } catch {
        return [];
    }
}

/** The person's filters for a list. Those kept in this browser are moved to the CRM once. */
export async function loadSavedFilters(list: string): Promise<SavedFilter[]> {
    // Read once: signing out while the answer is on its way changes whose key this is.
    const key = browserKey(list);
    const kept = browserFilters(list);
    if (kept.length) {
        try {
            const moved = await apiFetch<Answer>("/saved-filters", { method: "POST", body: JSON.stringify({ list, import: kept }) });
            storageRemove(key);
            return moved.filters;
        } catch {
            // They stay in this browser, are shown with the others, and are tried again next time.
        }
    }
    const { filters } = await apiFetch<Answer>(`/saved-filters?list=${encodeURIComponent(list)}`);
    return kept.length ? withImportedFilters(filters, kept) : filters;
}

/** `active` false waits (a closed filter window). */
export function useSavedFilters(list: string | undefined, active: boolean) {
    const [filters, setFilters] = useState<SavedFilter[]>([]);
    const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
    const [saving, setSaving] = useState(false);
    // An answer that arrives after a newer request started is not shown.
    const turn = useRef(0);

    const load = useCallback(async () => {
        if (!list) return;
        const mine = ++turn.current;
        setState((shown) => (shown === "ready" ? shown : "loading"));
        try {
            const loaded = await loadSavedFilters(list);
            if (mine !== turn.current) return;
            setFilters(loaded);
            setState("ready");
        } catch {
            if (mine !== turn.current) return;
            setFilters(browserFilters(list));
            setState("failed");
        }
    }, [list]);
    useEffect(() => { if (active) void load(); }, [active, load]);

    // Shown at once, and put back when it couldn't be saved. Resolves to whether it was.
    const change = useCallback(async (shown: SavedFilter[], body: Record<string, unknown>, failedMessage: string) => {
        const mine = ++turn.current;
        const before = filters;
        setFilters(shown);
        setSaving(true);
        try {
            const answer = await apiFetch<Answer>("/saved-filters", { method: "POST", body: JSON.stringify({ list, ...body }) });
            if (mine === turn.current) { setFilters(answer.filters); setState("ready"); }
            return true;
        } catch (error: any) {
            if (mine === turn.current) setFilters(before);
            toast.error(error?.message || failedMessage);
            return false;
        } finally {
            setSaving(false);
        }
    }, [filters, list]);

    const save = (filter: SavedFilter) => change(withSavedFilter(filters, filter), { save: filter }, "The filter couldn't be saved");
    const remove = (name: string) => change(filters.filter((filter) => filter.name !== name), { remove: name }, "The filter couldn't be deleted");
    return { filters, state, saving, retry: load, save, remove };
}
