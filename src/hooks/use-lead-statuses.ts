"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { humanizeEnum, type StatusDisplay } from "@/lib/display/status";
import { getLeadStatusesSnapshot, LEAD_STATUS_FALLBACK, loadLeadStatuses, subscribeLeadStatuses, type LeadStatus } from "@/lib/lead-statuses-store";

export type { LeadStatus };

export function leadStatusKey(value: unknown) {
    return String(value ?? "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
}

// The workspace's lead statuses (see lib/lead-statuses-store.ts). `refresh()` after editing them
// in Settings. `error` is true when the last load failed; the built-in statuses are shown meanwhile
// and the next page that uses this hook tries again.
// Server render: never loaded (a stable object, as useSyncExternalStore requires).
const SERVER_SNAPSHOT = { scope: "server", statuses: LEAD_STATUS_FALLBACK, loaded: false, error: false };

export function useLeadStatuses() {
    const state = useSyncExternalStore(subscribeLeadStatuses, getLeadStatusesSnapshot, () => SERVER_SNAPSHOT);
    useEffect(() => {
        if (!state.loaded || state.error) void loadLeadStatuses();
        // Retry once per mount after a failure; not on every render.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state.scope]);

    const display = useCallback((value: unknown): StatusDisplay & { category: LeadStatus["category"] } => {
        const key = leadStatusKey(value);
        const match = state.statuses.find((status) => status.key === key);
        if (match) return { label: match.label, tone: match.tone, category: match.category };
        return { label: humanizeEnum(value) || "—", tone: "neutral", category: "OPEN" };
    }, [state.statuses]);

    return {
        statuses: state.statuses,
        active: state.statuses.filter((status) => status.isActive),
        loaded: state.loaded,
        error: state.error,
        display,
        refresh: () => loadLeadStatuses(true),
    };
}
