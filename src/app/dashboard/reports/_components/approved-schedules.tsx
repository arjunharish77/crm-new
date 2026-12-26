"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { fieldLabel } from "@/lib/display/audit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";

export type ApprovedSchedule = {
    id: string; reportKey?: string | null; reportName?: string | null; frequency: string; dayOfWeek?: number | null; dayOfMonth?: number | null;
    isActive: boolean; ownerName?: string | null; columns: string[]; approvedByName?: string | null; approvedAt?: string | null;
};

// Admins only: files with sensitive columns that go out without asking, because an admin approved the schedule once.
export function ApprovedSchedules({ nameOf, when, refreshKey, onChanged }: {
    nameOf: (schedule: ApprovedSchedule) => string;
    when: (schedule: ApprovedSchedule) => string;
    /** Changes when the schedules above were changed, so this list is read again. */
    refreshKey: unknown;
    onChanged: () => void;
}) {
    const confirmDialog = useConfirm();
    const [schedules, setSchedules] = useState<ApprovedSchedule[]>([]);
    const [failed, setFailed] = useState(false);

    const load = () => apiFetch<ApprovedSchedule[]>("/reports/schedules/approved")
        .then((data) => { setSchedules(Array.isArray(data) ? data : []); setFailed(false); })
        .catch(() => setFailed(true));
    useEffect(() => { void load(); }, [refreshKey]);

    const takeBack = async (schedule: ApprovedSchedule) => {
        if (!(await confirmDialog({ title: "Take back this approval?", description: `The next file of "${nameOf(schedule)}" waits until an admin approves it. Files already sent stay available to ${schedule.ownerName || "their owner"}.`, confirmLabel: "Take back approval" }))) return;
        try {
            await apiFetch(`/reports/schedules/${schedule.id}/approval`, { method: "DELETE" });
            toast.success("Approval taken back");
        } catch (error: any) {
            toast.error(error.message || "The approval couldn't be taken back");
        }
        await load();
        onChanged();
    };

    if (failed) return <ErrorState description="Approved schedules could not be loaded." onRetry={() => void load()} />;
    if (!schedules.length) return null;
    return (
        <section aria-labelledby="approved-schedules" className="mt-6 space-y-3">
            <div>
                <h2 id="approved-schedules" className="text-base font-semibold">Approved files with sensitive columns</h2>
                <p className="text-sm text-muted-foreground">These are sent without asking again, until the report or its schedule changes.</p>
            </div>
            <ul className="divide-y rounded-xl border bg-card">
                {schedules.map((schedule) => (
                    <li key={schedule.id} className="flex min-w-0 flex-wrap items-start justify-between gap-3 p-4">
                        <div className="min-w-0 flex-1 basis-60 space-y-1 text-sm">
                            <p className="flex flex-wrap items-center gap-2 break-words font-medium">{nameOf(schedule)}{schedule.isActive ? null : <Badge variant="secondary">Paused</Badge>}</p>
                            <p className="text-muted-foreground">{when(schedule)} · Goes to {schedule.ownerName || "its owner"}</p>
                            <p className="break-words text-muted-foreground">Sensitive columns: {schedule.columns.map(fieldLabel).join(", ") || "none"}</p>
                            <p className="text-xs text-muted-foreground">Approved by {schedule.approvedByName || "an admin"}{schedule.approvedAt ? `, ${formatWorkspaceDateTime(schedule.approvedAt)}` : ""}</p>
                        </div>
                        <Button variant="outline" size="sm" onClick={() => takeBack(schedule)} aria-label={`Take back the approval of ${nameOf(schedule)}`}>Take back</Button>
                    </li>
                ))}
            </ul>
        </section>
    );
}
