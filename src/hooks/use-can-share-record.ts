"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { useRecordAccess } from "@/hooks/use-record-access";
import { useAuth } from "@/providers/auth-provider";

/**
 * Whether to offer Share on a lead or an opportunity, by the server's rule (lib/server/record-sharing.ts). What the
 * browser knows answers for most people. Whether the owner reports to this person, directly or through others, only
 * the server knows, so it is asked for managers alone.
 */
export function useCanShareRecord(recordType: "leads" | "opportunities", record: { id: string; ownerId?: string | null; opportunityTypeId?: string | null } | null | undefined): boolean {
    const { user } = useAuth();
    const { can } = useRecordAccess();
    const [managed, setManaged] = useState<string | null>(null);
    const permissions = typeof user?.role === "object" && user?.role ? (user.role as any).permissions : null;
    const known = !!user && !!record && (record.ownerId === user.id || permissions?.recordAccess === "TEAM" || permissions?.recordAccess === "ALL");
    const mayEdit = !!record && can(recordType, "edit", record.opportunityTypeId);
    const key = record ? `${record.id}:${record.ownerId ?? ""}` : null;
    const ask = !!key && mayEdit && !known && !!(user as any)?.hasReports && !!record?.ownerId;
    const recordId = record?.id;

    useEffect(() => {
        if (!ask) return;
        let current = true;
        apiFetch<{ canManage?: boolean }>(`/${recordType}/${recordId}/share`)
            .then((share) => { if (current) setManaged(share.canManage ? key : null); })
            .catch(() => { if (current) setManaged(null); });
        return () => { current = false; };
    }, [ask, key, recordId, recordType]);

    return mayEdit && (known || (ask && managed === key));
}
