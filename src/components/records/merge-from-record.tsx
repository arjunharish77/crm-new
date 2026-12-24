"use client";

import { useCallback, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/providers/auth-provider";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { usePickRecordDialog } from "@/components/common/record-picker";
import { MergeDialog } from "@/app/dashboard/settings/data/duplicates/merge-dialog";

// "Merge with another lead" on a record page (admins, as on the Duplicates page): pick the other
// record, then compare and merge in the same window as there.
export function useMergeFromRecord({ entityType, recordId, onMerged }: { entityType: "LEAD" | "OPPORTUNITY"; recordId: string; onMerged: () => void }): { canMerge: boolean; start: () => void; element: ReactNode } {
    const { user } = useAuth();
    const router = useRouter();
    const dataPlatform = useModuleEnabled("DATA_PLATFORM");
    const [picker, pickRecord] = usePickRecordDialog();
    const [match, setMatch] = useState<{ id: string; created: boolean; otherId: string } | null>(null);
    const noun = entityType === "LEAD" ? "lead" : "opportunity";

    const start = useCallback(async () => {
        const other = await pickRecord({
            entity: noun, title: `Merge with another ${noun}`, label: `The other ${noun}`, confirmLabel: "Compare", excludeId: recordId,
            description: "Next, you choose which one stays and what it keeps.",
        });
        if (!other) return;
        try {
            const result = await apiFetch<{ id: string; created: boolean }>("/dedupe/matches", { method: "POST", body: JSON.stringify({ entityType, recordIds: [recordId, other.id] }) });
            setMatch({ ...result, otherId: other.id });
        } catch (error: any) {
            toast.error(error?.message || "The records couldn't be compared");
        }
    }, [entityType, noun, pickRecord, recordId]);

    // Not merged after all: a pair made only for this doesn't stay in the review list.
    const close = () => {
        if (match?.created) apiFetch(`/dedupe/matches/${match.id}/dismiss`, { method: "POST" }).catch(() => undefined);
        setMatch(null);
    };

    return {
        canMerge: dataPlatform && !!((user as any)?.isTenantAdmin || (user as any)?.isPlatformAdmin),
        start,
        element: <>
            {picker}
            {match ? <MergeDialog matchId={match.id} keepId={recordId} otherId={match.otherId} onClose={close} onMerged={(keptId) => {
                setMatch(null);
                if (keptId === recordId) onMerged();
                else router.push(`/dashboard/${entityType === "LEAD" ? "leads" : "opportunities"}/${keptId}`);
            }} /> : null}
        </>,
    };
}
