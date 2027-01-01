"use client";

import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";

interface ExternalPushBadgeProps {
    leadId?: string | null;
    opportunityId?: string | null;
    /** Bump this to force a refetch after a new push (e.g. from the push dialog's onPushed). */
    refreshKey?: number;
}

/**
 * One push as the server gives it to anyone who can open the record: that it was sent, when, to which
 * system and how it went. What was sent and what came back are only for people who manage integrations,
 * and the badge needs neither. A record the person can't open gives an empty list.
 */
type PushAttempt = {
    id: string;
    status: string;
    createdAt: string;
    integrationName: string | null;
    responseStatusCode?: number | null;
    errorMessage?: string | null;
};

// Not gated by the "integrations" permission -- anyone who can view this record can see its
// push status, same as any other metadata on the page (see plan's permission-scope decision).
function ExternalPushBadgeContent({ leadId, opportunityId, refreshKey }: ExternalPushBadgeProps) {
    const [lastAttempt, setLastAttempt] = useState<PushAttempt | null>(null);

    useEffect(() => {
        if (!leadId && !opportunityId) return;
        const params = new URLSearchParams();
        if (leadId) params.set("leadId", leadId);
        if (opportunityId) params.set("opportunityId", opportunityId);
        apiFetch<PushAttempt[]>(`/external-integrations/attempts?${params.toString()}`)
            .then((data) => setLastAttempt(Array.isArray(data) && data.length > 0 ? data[0] : null))
            .catch(() => setLastAttempt(null));
    }, [leadId, opportunityId, refreshKey]);

    if (!lastAttempt) return null;

    return (
        <Badge variant={lastAttempt.status === "SUCCESS" ? "default" : "destructive"} className="whitespace-nowrap">
            {lastAttempt.status === "SUCCESS" ? "Pushed" : "Push failed"} to {lastAttempt.integrationName || "external system"} · {formatWorkspaceDateTime(lastAttempt.createdAt)}
        </Badge>
    );
}

// Hidden while the tenant's Data Platform module is off (external pushes are refused server-side).
export function ExternalPushBadge(props: ExternalPushBadgeProps) {
    const dataPlatformEnabled = useModuleEnabled("DATA_PLATFORM");
    if (!dataPlatformEnabled) return null;
    return <ExternalPushBadgeContent {...props} />;
}
