"use client";

import { useMemo } from "react";
import { useAuth } from "@/providers/auth-provider";
import { useFeature, useModuleEnabled } from "@/components/auth/feature-gate";
import { canUseApplications } from "@/lib/application-access";
import { isPartnerUser } from "@/lib/navigation-access";
import type { SmartViewFeatures } from "@/components/views/smart-view-fields";

/** What this person can put in a view's tabs, and open in them. */
export function useSmartViewFeatures(): SmartViewFeatures {
    const { user } = useAuth();
    const opportunityEnabled = useFeature("opportunityEnabled");
    const advancedReporting = useFeature("advancedReporting");
    const payoutsEnabled = useFeature("payoutsEnabled");
    const serviceDesk = useModuleEnabled("SERVICE_DESK");
    const catalog = useModuleEnabled("PRODUCT_CATALOG");
    const partner = !user || isPartnerUser(user as Parameters<typeof isPartnerUser>[0]);
    const casesEnabled = serviceDesk && !partner;
    const applicationsEnabled = catalog && canUseApplications(user as Parameters<typeof canUseApplications>[0], "read");
    return useMemo(
        () => ({ opportunityEnabled, advancedReporting, payoutsEnabled, casesEnabled, applicationsEnabled }),
        [opportunityEnabled, advancedReporting, payoutsEnabled, casesEnabled, applicationsEnabled],
    );
}
