"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";

// Communications P2 domain setup: whether Settings shows "Email domains". The switch is per
// workspace and off unless a Super Admin turned it on (COMMUNICATIONS_EMAIL_DOMAINS, missing means
// off), so only a workspace admin asks, once per page load, and any error means hidden.
// Kept per workspace and person (the session scope) and dropped on sign-out, like every other
// in-memory answer; a request that fails outright isn't kept, so the next page asks again.
let cached: { scope: string; enabled: boolean } | null = null;
let asking: { scope: string; answer: Promise<boolean> } | null = null;
registerSessionCache(() => { cached = null; asking = null; });

// The menu and the settings page ask at the same moment, so they share one request.
export function loadEmailDomainsEnabled(): Promise<boolean> {
    const scope = sessionCacheScope();
    if (cached && cached.scope === scope) return Promise.resolve(cached.enabled);
    if (asking && asking.scope === scope) return asking.answer;
    const answer: Promise<boolean> = fetch("/api/communications/domains/settings", { credentials: "same-origin" })
        .then(async (response) => {
            // A server error (5xx) isn't an answer: whoever asked hears that it failed, and the next page asks again.
            if (response.status >= 500) throw new Error("EMAIL_DOMAINS_SWITCH_UNAVAILABLE");
            const body: { enabled?: boolean } | null = response.ok ? await response.json() : null;
            const enabled = body?.enabled === true;
            // An answer that arrives after the person changed is not kept for the next one.
            if (sessionCacheScope() === scope) cached = { scope, enabled };
            return enabled;
        })
        .finally(() => { if (asking?.answer === answer) asking = null; });
    asking = { scope, answer };
    return answer;
}

// `when` false (the search box while it is closed) waits: nothing is asked until it is needed.
export function useCommunicationsEmailDomainsEnabled(when = true) {
    const { user } = useAuth();
    const tenantId = (user as { tenantId?: string | null } | null)?.tenantId ?? null;
    const isAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
    // AuthProvider sets the scope while it renders, so it already names this person here.
    const scope = sessionCacheScope();
    const [enabled, setEnabled] = useState(() => !!tenantId && isAdmin && !!cached && cached.scope === scope && cached.enabled);
    useEffect(() => {
        if (!tenantId || !isAdmin) { setEnabled(false); return; }
        if (!when) return;
        let active = true;
        loadEmailDomainsEnabled().then(value => { if (active) setEnabled(value); }).catch(() => { if (active) setEnabled(false); });
        return () => { active = false; };
    }, [scope, tenantId, isAdmin, when]);
    return enabled;
}
