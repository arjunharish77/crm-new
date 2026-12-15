"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/providers/auth-provider";

// Communications P2 domain setup: whether Settings shows "Email domains". The switch is per
// workspace and off unless a Super Admin turned it on (COMMUNICATIONS_EMAIL_DOMAINS, missing means
// off), so only a workspace admin asks, once per page load, and any error means hidden.
let cached: { tenantId: string; enabled: boolean } | null = null;

export function useCommunicationsEmailDomainsEnabled() {
    const { user } = useAuth();
    const tenantId = (user as { tenantId?: string | null } | null)?.tenantId ?? null;
    const isAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
    const [enabled, setEnabled] = useState(() => !!cached && cached.tenantId === tenantId && cached.enabled);
    useEffect(() => {
        if (!tenantId || !isAdmin) { setEnabled(false); return; }
        if (cached && cached.tenantId === tenantId) { setEnabled(cached.enabled); return; }
        let active = true;
        fetch("/api/communications/domains/settings", { credentials: "same-origin" })
            .then(response => (response.ok ? response.json() : { enabled: false }))
            .then((body: { enabled?: boolean }) => {
                cached = { tenantId, enabled: body?.enabled === true };
                if (active) setEnabled(cached.enabled);
            })
            .catch(() => { if (active) setEnabled(false); });
        return () => { active = false; };
    }, [tenantId, isAdmin]);
    return enabled;
}
