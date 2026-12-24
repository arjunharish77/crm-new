"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { fetchCached } from "@/lib/views-metadata-cache";

// The sources in use on the leads this person can see, the most used first, for Source pick lists.
// There is no list of sources in the CRM (it is free text), so typing a new one is always allowed.
export function useLeadSources(enabled = true): string[] {
    const [sources, setSources] = useState<string[]>([]);
    useEffect(() => {
        if (!enabled) return;
        let active = true;
        fetchCached("lead-sources", () => apiFetch<{ sources?: string[] }>("/leads/sources"))
            .then((result) => { if (active) setSources(result?.sources ?? []); })
            .catch(() => undefined);
        return () => { active = false; };
    }, [enabled]);
    return sources;
}
