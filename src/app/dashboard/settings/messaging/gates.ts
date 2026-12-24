"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { loadEmailDomainsEnabled } from "@/hooks/use-communications-email-domains";

// The gates the Settings menu applied to the separate messaging pages (src/hooks/use-settings-pages.ts),
// for the tabs those pages became: a tab whose gate is off is not shown.

/** A module's tab shows unless the module is disabled or suspended; a Super Admin sees it always. */
export function useModuleTabShown(moduleKey: string): boolean {
    const { user } = useAuth();
    if (user?.isPlatformAdmin) return true;
    const status = (user as { moduleEntitlements?: Record<string, string> } | null)?.moduleEntitlements?.[moduleKey];
    return status !== "DISABLED" && status !== "SUSPENDED";
}

/**
 * The Email domains switch (off unless a Super Admin turned it on for this workspace): null until the
 * answer is known (at most 2.5 seconds), so a link to a tab behind it doesn't open another tab first.
 * Workspace admins only, and any error means off, like the menu's own check.
 */
export function useEmailDomainsTabShown(): boolean | null {
    const { user } = useAuth();
    const tenantId = (user as { tenantId?: string | null } | null)?.tenantId ?? null;
    const isAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
    const [shown, setShown] = useState<boolean | null>(null);
    useEffect(() => {
        if (!tenantId || !isAdmin) { setShown(false); return; }
        let active = true;
        loadEmailDomainsEnabled().then((value) => { if (active) setShown(value); }).catch(() => { if (active) setShown(false); });
        // A slow answer never holds the page back: the other tabs show, and these join them when it arrives.
        const giveUp = setTimeout(() => { if (active) setShown((current) => current ?? false); }, 2500);
        return () => { active = false; clearTimeout(giveUp); };
    }, [tenantId, isAdmin]);
    return shown;
}
