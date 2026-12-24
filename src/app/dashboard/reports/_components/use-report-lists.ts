"use client";

import { useEffect, useMemo, useState } from "react";
import { apiFetch } from "@/lib/api";
import { useLeadSources } from "@/components/leads/use-lead-sources";
import type { ReportLists } from "@/lib/report-value-options";

// The workspace's own lists behind the filter pick lists. Each loads on its own; one that can't be
// read (the case lists are for admins) leaves that field as a typed value.
const ENDPOINTS = {
    users: "/users",
    opportunityTypes: "/opportunity-types",
    activityTypes: "/activity-types",
    caseTypes: "/case-types",
    caseStatuses: "/case-statuses",
    casePriorities: "/case-priorities",
} as const;

export function useReportLists({ isAdmin }: { isAdmin: boolean }): ReportLists {
    const sources = useLeadSources();
    const [lists, setLists] = useState<ReportLists>({});
    useEffect(() => {
        let active = true;
        for (const [key, path] of Object.entries(ENDPOINTS)) {
            if (!isAdmin && key.startsWith("case")) continue;
            apiFetch<unknown>(path)
                .then((rows) => { if (active && Array.isArray(rows)) setLists((current) => ({ ...current, [key]: rows })); })
                .catch(() => undefined);
        }
        return () => { active = false; };
    }, [isAdmin]);
    return useMemo(() => ({ ...lists, sources }), [lists, sources]);
}
