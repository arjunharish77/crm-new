"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";

// Whether My account shows "AI apps": the module is on and an admin opened it for this person. Asked once
// per page load, kept per person, dropped on sign-out; any failure means hidden. The page and its API check
// for themselves, so this only decides what the menu and the search offer.
let cached: { scope: string; answer: Promise<boolean> } | null = null;
registerSessionCache(() => { cached = null; });

function ask(): Promise<boolean> {
    const scope = sessionCacheScope();
    if (cached?.scope === scope) return cached.answer;
    const entry = {
        scope,
        answer: fetch("/api/account/ai-apps?only=available", { credentials: "same-origin" })
            .then(async (response) => {
                if (response.status >= 500) throw new Error("UNAVAILABLE");
                return response.ok && (await response.json())?.available === true;
            })
            // Not an answer: the next page asks again.
            .catch(() => { if (cached === entry) cached = null; return false; }),
    };
    cached = entry;
    return entry.answer;
}

/** `when` false (the search box while it is closed) waits. */
export function useMyAiApps(when = true) {
    const { user } = useAuth();
    const status = (user as { moduleEntitlements?: Record<string, string> } | null)?.moduleEntitlements?.MCP;
    const possible = !!user?.tenantId && !user.isImpersonating && !user.isPlatformAdmin && (status === "ENABLED" || status === "TRIAL");
    const scope = sessionCacheScope();
    const [available, setAvailable] = useState(false);
    useEffect(() => {
        if (!possible) { setAvailable(false); return; }
        if (!when) return;
        let active = true;
        void ask().then((value) => { if (active) setAvailable(value); });
        return () => { active = false; };
    }, [possible, scope, when]);
    return available;
}
