"use client";

import { useEffect, useSyncExternalStore } from "react";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import { fetchOrHanded } from "@/lib/handed-answers";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";
import { START_UP_PATHS } from "@/lib/start-up-paths";
import { useAuth } from "@/providers/auth-provider";

// How many AI requests wait for this person, for the menu. One answer for the whole page, asked again every
// few minutes while the tab is in view and after a decision. A failure keeps what was known.
type AiRequests = { show: boolean; waiting: number };
const NONE: AiRequests = { show: false, waiting: 0 };
const AGAIN_MS = 3 * 60_000;

let known: { scope: string; value: AiRequests } | null = null;
let asking: string | null = null;
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((listener) => listener());
registerSessionCache(() => { known = null; asking = null; tell(); });

export async function refreshAiRequests() {
    const scope = sessionCacheScope();
    if (asking === scope) return;
    asking = scope;
    try {
        const response = await fetchOrHanded(START_UP_PATHS.aiRequests);
        const body = response.ok ? await response.json() : null;
        // An answer that arrives after the person changed isn't theirs.
        if (sessionCacheScope() !== scope || (!body && response.status >= 500)) return;
        const value = { show: body?.show === true, waiting: Number(body?.waiting) || 0 };
        if (known?.scope !== scope || known.value.show !== value.show || known.value.waiting !== value.waiting) { known = { scope, value }; tell(); }
    } catch {
        // No network: the next round asks again.
    } finally {
        if (asking === scope) asking = null;
    }
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function useAiRequests(): AiRequests {
    const { user } = useAuth();
    const status = (user as { moduleEntitlements?: Record<string, string> } | null)?.moduleEntitlements?.MCP;
    const possible = !!user?.tenantId && !user.isImpersonating && !user.isPlatformAdmin && (status === "ENABLED" || status === "TRIAL");
    const scope = sessionCacheScope();
    const value = useSyncExternalStore(subscribe, () => (known?.scope === sessionCacheScope() ? known.value : NONE), () => NONE);
    useEffect(() => { if (possible && known?.scope !== scope) void refreshAiRequests(); }, [possible, scope]);
    useVisibleInterval(() => void refreshAiRequests(), AGAIN_MS, possible);
    return possible ? value : NONE;
}
