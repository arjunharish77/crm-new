"use client";

import { useEffect, useRef } from "react";
import { whenChanged } from "@/lib/when-changed";

// Runs `refresh` when the server says something behind `ref` changed, in a tab that is looked at (lib/when-changed.ts).
// Several signals at once make one refresh.
export function useChatSignal(ref: string | null, refresh: () => void) {
    const latest = useRef(refresh);
    useEffect(() => { latest.current = refresh; }, [refresh]);
    useEffect(() => {
        if (!ref) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const end = whenChanged(ref, () => { clearTimeout(timer); timer = setTimeout(() => latest.current(), 250); });
        return () => { clearTimeout(timer); end(); };
    }, [ref]);
}
