"use client";

import { useEffect, useRef } from "react";
import { REALTIME_RESYNC_EVENT, RECORD_INVALIDATED_EVENT } from "@/lib/realtime-events";

// Runs `refresh` when the server says something behind `ref` changed, after a reconnect, and when the
// tab is looked at again. The signal carries no content: refreshing goes through the normal API.
export function useChatSignal(ref: string | null, refresh: () => void) {
    const latest = useRef(refresh);
    useEffect(() => { latest.current = refresh; }, [refresh]);
    useEffect(() => {
        if (!ref) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const soon = () => { clearTimeout(timer); timer = setTimeout(() => latest.current(), 250); };
        const onChange = (event: Event) => { if ((event as CustomEvent<{ refs?: string[] }>).detail?.refs?.includes(ref)) soon(); };
        const onVisible = () => { if (document.visibilityState === "visible") soon(); };
        window.addEventListener(RECORD_INVALIDATED_EVENT, onChange);
        window.addEventListener(REALTIME_RESYNC_EVENT, soon);
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            clearTimeout(timer);
            window.removeEventListener(RECORD_INVALIDATED_EVENT, onChange);
            window.removeEventListener(REALTIME_RESYNC_EVENT, soon);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [ref]);
}
