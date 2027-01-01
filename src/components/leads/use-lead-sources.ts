"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { fetchCached, SHORT_AGE_MS } from "@/lib/views-metadata-cache";

// The sources of the leads this person can see, the most used first, and the ones an admin added, for Source pick lists.
// The list makes itself from the leads, so typing a new one is always allowed.
export function useLeadSources(enabled = true): string[] {
    const [sources, setSources] = useState<string[]>([]);
    useEffect(() => {
        if (!enabled) return;
        let active = true;
        fetchCached("lead-sources", () => apiFetch<{ sources?: string[] }>("/leads/sources"), SHORT_AGE_MS)
            .then((result) => { if (active) setSources(result?.sources ?? []); })
            .catch(() => undefined);
        return () => { active = false; };
    }, [enabled]);
    return sources;
}
