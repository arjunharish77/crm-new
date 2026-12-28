"use client";

import { useEffect } from "react";
import { useAuth } from "@/providers/auth-provider";
import { sharedGet } from "@/lib/shared-lists";
import { isPartnerUser } from "@/lib/navigation-access";
import { saveDisplaySettings } from "@/lib/date-format";
import { savePersonalizationCache } from "@/lib/personalization-cache";

export function GeneralSettingsProvider({ children }: { children: React.ReactNode }) {
    const { user, isAuthenticated, isLoading } = useAuth();
    // The workspace's settings are for its own people: a Super Admin outside a workspace has none and a
    // partner is refused, so neither asks (UI review 23 Dec 2026, B10). Their own preferences still load.
    const hasWorkspace = !!(user as { tenantId?: string | null } | null)?.tenantId;
    const readsWorkspaceSettings = hasWorkspace && !isPartnerUser(user as any);

    useEffect(() => {
        let mounted = true;
        if (isLoading || !isAuthenticated) return;

        // The workspace's general settings are the base; only the time zone can be overridden
        // per person. Amounts always use the workspace currency.
        Promise.all([
            readsWorkspaceSettings ? sharedGet<any>("/settings/general").catch(() => null) : null,
            sharedGet<any>("/settings/personalization").catch(() => null),
        ]).then(([tenantSettings, personalization]) => {
            if (!mounted) return;
            savePersonalizationCache(personalization);
            if (!tenantSettings) {
                // Only the person's own time zone is known; the rest stays as it is.
                if (personalization?.timezoneOverride) saveDisplaySettings({ timezone: personalization.timezoneOverride });
                return;
            }
            saveDisplaySettings({
                timezone: personalization?.timezoneOverride || tenantSettings.timezone,
                dateFormat: tenantSettings.dateFormat,
                language: tenantSettings.language,
                currency: tenantSettings.currency,
                phoneDisplayFormat: tenantSettings.phoneDisplayFormat,
            });
        });

        return () => {
            mounted = false;
        };
    }, [isAuthenticated, isLoading, readsWorkspaceSettings]);

    // No key here: AuthProvider already starts a clean tree when the signed-in person changes.
    // Keying on sign-in state remounted the whole app on every full page load (round-2 plan P1),
    // and a display settings change doesn't remount either (UI/UX plan B4).
    return <>{children}</>;
}
