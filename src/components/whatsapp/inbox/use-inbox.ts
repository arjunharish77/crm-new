"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { isAbortError, useAbortableRequest } from "@/hooks/use-abortable-request";
import { apiFetch } from "@/lib/api";
import { latestOnly, type InboxCounts, type InboxPage, type InboxView } from "@/lib/whatsapp/inbox";

// Reading the inbox page's list and its counts. Both follow the address (list, filters, search) and the
// live signal; a late answer never replaces a newer one, and rows already on screen stay there while a
// newer copy is on its way.

export const INBOX_PAGE = 30;
/** A refresh brings back as many rows as were on screen, up to this; past it the person asks for more again. */
const MAX_ROWS = 200;
/** Signals can come several a second in a busy workspace; the counts are read again at most this often. */
const COUNTS_EVERY_MS = 2000;

export type InboxFilter = { view: InboxView; search: string; owner: string; team: string; number: string };

/** The query string for a list or count request: only what is set. */
export function inboxQuery(values: Record<string, string | number | null | undefined>): string {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(values)) if (value !== "" && value !== null && value !== undefined) params.set(name, String(value));
    return params.toString();
}

export function useInboxList(filter: InboxFilter) {
    const key = inboxQuery(filter);
    const [state, setState] = useState<{ key: string; page: InboxPage | null; failed: string | null }>({ key: "", page: null, failed: null });
    const [loadingMore, setLoadingMore] = useState(false);
    const nextSignal = useAbortableRequest();
    const order = useRef(latestOnly());
    const shown = useRef(0);
    const reading = useRef(0);
    const addingMore = useRef(false);
    const readAgain = useRef(false);

    // `keepLength`: a refresh of the list on screen, with as many rows as it has now.
    const load = useCallback(async (keepLength: boolean) => {
        const ticket = order.current.begin();
        const limit = keepLength ? Math.min(MAX_ROWS, Math.max(INBOX_PAGE, shown.current)) : INBOX_PAGE;
        reading.current += 1;
        try {
            const page = await apiFetch<InboxPage>(`/communications/whatsapp/inbox?${key}&limit=${limit}`, { signal: nextSignal() });
            if (!order.current.isLatest(ticket)) return;
            shown.current = page.chats.length;
            setState({ key, page, failed: null });
        } catch (error) {
            if (isAbortError(error) || !order.current.isLatest(ticket)) return;
            // The rows of this same list stay; only a list that never arrived shows the error.
            setState((current) => ({ key, page: current.key === key ? current.page : null, failed: (error as Error)?.message || "The chats couldn't be loaded" }));
        } finally {
            reading.current -= 1;
        }
    }, [key, nextSignal]);
    useEffect(() => { shown.current = 0; void load(false); }, [load]);

    const page = state.key === key ? state.page : null;
    const refresh = useCallback(() => {
        // While older chats are being added the refresh waits, so it asks for the longer list.
        if (addingMore.current) readAgain.current = true;
        else void load(true);
    }, [load]);

    const more = useCallback(async () => {
        if (!page?.next || addingMore.current) return;
        addingMore.current = true;
        setLoadingMore(true);
        // A refresh on its way is overtaken by this request; it is asked again afterwards.
        if (reading.current > 0) readAgain.current = true;
        const ticket = order.current.begin();
        try {
            const next = await apiFetch<InboxPage>(`/communications/whatsapp/inbox?${key}&${inboxQuery({ limit: INBOX_PAGE, after: page.next })}`);
            if (order.current.isLatest(ticket)) {
                const known = new Set(page.chats.map((chat) => chat.id));
                const chats = [...page.chats, ...next.chats.filter((chat) => !known.has(chat.id))];
                shown.current = chats.length;
                setState({ key, page: { ...next, chats }, failed: null });
            }
        } catch {
            if (order.current.isLatest(ticket)) toast.error("More chats couldn't be loaded");
        } finally {
            addingMore.current = false;
            setLoadingMore(false);
            if (readAgain.current) { readAgain.current = false; if (order.current.isLatest(ticket)) void load(true); }
        }
    }, [key, page, load]);

    return { page, failed: state.key === key ? state.failed : null, loadingMore, refresh, more, retry: () => void load(false) };
}

export function useInboxCounts(filter: Pick<InboxFilter, "owner" | "team" | "number">) {
    const key = inboxQuery({ owner: filter.owner, team: filter.team, number: filter.number });
    // The last counts stay on the tabs while newer ones are read, so nothing jumps.
    const [counts, setCounts] = useState<InboxCounts | null>(null);
    const nextSignal = useAbortableRequest();
    const order = useRef(latestOnly());
    const lastAt = useRef(0);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    const load = useCallback(async () => {
        const ticket = order.current.begin();
        lastAt.current = Date.now();
        try {
            const next = await apiFetch<InboxCounts>(`/communications/whatsapp/inbox/counts${key ? `?${key}` : ""}`, { signal: nextSignal() });
            if (order.current.isLatest(ticket)) setCounts(next);
        } catch {
            // A count that couldn't be read keeps its last value; the next signal tries again.
        }
    }, [key, nextSignal]);
    useEffect(() => {
        void load();
        return () => clearTimeout(timer.current);
    }, [load]);

    const refresh = useCallback(() => {
        clearTimeout(timer.current);
        timer.current = setTimeout(() => void load(), Math.max(0, COUNTS_EVERY_MS - (Date.now() - lastAt.current)));
    }, [load]);
    return { counts, refresh };
}
