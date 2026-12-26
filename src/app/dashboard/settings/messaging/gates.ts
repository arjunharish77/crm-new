"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { loadEmailDomainsEnabled } from "@/hooks/use-communications-email-domains";

// The gates the Settings menu applied to the separate messaging pages (src/hooks/use-settings-pages.ts),
// for the tabs those pages became: a tab whose gate is off stays, and says so (part-off.tsx).

/** Whether the workspace has the module, whoever asks: the server refuses its API to a Super Admin too. */
export function useModuleOn(moduleKey: string): boolean {
    const { user } = useAuth();
    const status = (user as { moduleEntitlements?: Record<string, string> } | null)?.moduleEntitlements?.[moduleKey];
    return status !== "DISABLED" && status !== "SUSPENDED";
}

/** A module's tab shows unless the module is disabled or suspended; a Super Admin sees it always. */
export function useModuleTabShown(moduleKey: string): boolean {
    const { user } = useAuth();
    if (user?.isPlatformAdmin) return true;
    const status = (user as { moduleEntitlements?: Record<string, string> } | null)?.moduleEntitlements?.[moduleKey];
    return status !== "DISABLED" && status !== "SUSPENDED";
}

/**
 * The Email domains switch (off unless a Super Admin turned it on for this workspace). "loading" until
 * the answer is known, and "failed" when it couldn't be read: a tab never says the part is off when it
 * may be on. Workspace admins only.
 */
export function useEmailDomainsSwitch(): { state: "loading" | "on" | "off" | "failed"; retry: () => void } {
    const { user } = useAuth();
    const tenantId = (user as { tenantId?: string | null } | null)?.tenantId ?? null;
    const isAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
    const [state, setState] = useState<"loading" | "on" | "off" | "failed">("loading");
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        if (!tenantId || !isAdmin) { setState("off"); return; }
        let active = true;
        setState("loading");
        loadEmailDomainsEnabled().then((on) => { if (active) setState(on ? "on" : "off"); }).catch(() => { if (active) setState("failed"); });
        return () => { active = false; };
    }, [tenantId, isAdmin, attempt]);
    return { state, retry: useCallback(() => setAttempt((value) => value + 1), []) };
}
