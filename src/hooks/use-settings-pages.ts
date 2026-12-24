"use client";

import { useAuth } from "@/providers/auth-provider";
import { useFeature } from "@/components/auth/feature-gate";
import { SETTINGS_PAGES, type SettingsPage } from "@/lib/settings-pages";
import { useCommunicationsEmailDomainsEnabled } from "@/hooks/use-communications-email-domains";

// A page shows when its module is on (useModuleEnabled's rule), or its feature flag for the
// few non-module items (useFeature).
// `when` false holds back the one request this makes (the Email domains switch) until it turns true.
export function useVisibleSettingsPages(when = true) {
    const { user } = useAuth();
    const features: Record<string, boolean> = {
        payoutsEnabled: useFeature("payoutsEnabled"),
        gamificationEnabled: useFeature("gamificationEnabled"),
        apiAccessEnabled: useFeature("apiAccessEnabled"),
        // Communications P2: off unless a Super Admin turned Email domains on for this workspace.
        communicationsEmailDomains: useCommunicationsEmailDomainsEnabled(when),
    };
    const entitlements = (user as any)?.moduleEntitlements ?? {};
    const isPlatformAdmin = !!user?.isPlatformAdmin;
    const visible = (page: SettingsPage) => {
        if (page.gate?.module && !isPlatformAdmin) {
            const status = entitlements[page.gate.module];
            if (status === "DISABLED" || status === "SUSPENDED") return false;
        }
        if (page.gate?.feature && !features[page.gate.feature]) return false;
        return true;
    };
    return SETTINGS_PAGES.filter(visible);
}
