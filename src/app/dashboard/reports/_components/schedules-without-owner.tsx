"use client";

import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { RecordPicker } from "@/components/common/record-picker";
import { StandardDialog } from "@/components/common/standard-dialog";

export type ScheduleWithoutOwner = {
    id: string; reportKey?: string | null; reportName?: string | null; frequency: string; dayOfWeek?: number | null; dayOfMonth?: number | null;
    format?: string | null; recipients?: string[] | null; lastRunAt?: string | null; ownerName?: string | null; ownerEmail?: string | null;
};

// The person who left is taken off the list; everyone else keeps getting the report.
export function remainingRecipients(schedule: Pick<ScheduleWithoutOwner, "recipients" | "ownerEmail">): string[] {
    const left = schedule.ownerEmail?.trim().toLowerCase();
    return (schedule.recipients ?? []).filter((email) => email.trim().toLowerCase() !== left);
}

export function parseRecipients(value: string): { emails: string[]; invalid?: string } {
    const emails = value.split(/[,;\s]+/).filter(Boolean);
    return { emails, invalid: emails.find((email) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) };
}

// Admins only: schedules paused because the person who set them up is no longer active.
export function SchedulesWithoutOwner({ nameOf, when, onHandedOver }: {
    nameOf: (schedule: ScheduleWithoutOwner) => string;
    when: (schedule: ScheduleWithoutOwner) => string;
    onHandedOver: () => void;
}) {
    const confirmDialog = useConfirm();
    const [schedules, setSchedules] = useState<ScheduleWithoutOwner[]>([]);
    const [failed, setFailed] = useState(false);
    const [choosing, setChoosing] = useState<ScheduleWithoutOwner | null>(null);

    const load = () => apiFetch<ScheduleWithoutOwner[]>("/reports/schedules/without-owner")
        .then((data) => { setSchedules(Array.isArray(data) ? data : []); setFailed(false); })
        .catch(() => setFailed(true));
    useEffect(() => { void load(); }, []);

    const remove = async (schedule: ScheduleWithoutOwner) => {
        if (!(await confirmDialog({ title: "Delete this schedule?", description: "It stays off and leaves this list. The report itself is kept.", confirmLabel: "Delete schedule", destructive: true }))) return;
        try {
            await apiFetch(`/reports/schedules/${schedule.id}`, { method: "DELETE" });
            toast.success("Schedule deleted");
            await load();
        } catch (error: any) {
            toast.error(error.message || "The schedule couldn't be deleted");
        }
    };

    if (failed) return <ErrorState description="Paused schedules of people who left could not be loaded." onRetry={() => void load()} />;
    if (!schedules.length) return null;
    return (
        <section aria-labelledby="schedules-without-owner" className="mb-4 space-y-3">
            <div>
                <h2 id="schedules-without-owner" className="text-base font-semibold">Needs a new owner</h2>
                <p className="text-sm text-muted-foreground">Paused because the person who set them up no longer has an active account.</p>
            </div>
            <ul className="divide-y rounded-xl border bg-card">
                {schedules.map((schedule) => (
                    <li key={schedule.id} className="flex min-w-0 flex-wrap items-start justify-between gap-3 p-4">
                        <div className="min-w-0 flex-1 basis-60 space-y-1 text-sm">
                            <p className="break-words font-medium">{nameOf(schedule)}</p>
                            <p className="text-muted-foreground">{when(schedule)} · Set up by {schedule.ownerName || "someone who left"}</p>
                            <p className="break-words text-muted-foreground">To {schedule.recipients?.join(", ") || "nobody yet"}</p>
                            {schedule.lastRunAt ? <p className="text-xs text-muted-foreground">Last: {formatWorkspaceDateTime(schedule.lastRunAt)}</p> : null}
                        </div>
                        <div className="flex items-center gap-2">
                            <Button variant="outline" size="sm" onClick={() => setChoosing(schedule)} aria-label={`Hand over ${nameOf(schedule)}`}>Hand over</Button>
                            <Button variant="ghost" size="icon-sm" onClick={() => remove(schedule)} aria-label={`Delete the schedule for ${nameOf(schedule)}`}><Trash2 className="size-4" /></Button>
                        </div>
                    </li>
                ))}
            </ul>
            {choosing ? <HandOverDialog schedule={choosing} name={nameOf(choosing)} onClose={() => setChoosing(null)} onDone={() => { setChoosing(null); void load(); onHandedOver(); }} /> : null}
        </section>
    );
}

function HandOverDialog({ schedule, name, onClose, onDone }: { schedule: ScheduleWithoutOwner; name: string; onClose: () => void; onDone: () => void }) {
    const [ownerId, setOwnerId] = useState<string | null>(null);
    const [recipients, setRecipients] = useState(() => remainingRecipients(schedule).join(", "));
    const [saving, setSaving] = useState(false);
    const { emails, invalid } = parseRecipients(recipients);
    const isFile = !!schedule.format && schedule.format !== "LINK";

    const save = async () => {
        setSaving(true);
        try {
            await apiFetch(`/reports/schedules/${schedule.id}/hand-over`, { method: "POST", body: JSON.stringify({ ownerId, recipients: isFile ? [] : emails }) });
            toast.success("Schedule handed over and switched on");
            onDone();
        } catch (error: any) {
            toast.error(error.message || "The schedule couldn't be handed over");
        } finally {
            setSaving(false);
        }
    };

    return (
        <StandardDialog open onClose={onClose} title="Hand over schedule" subtitle={name}
            actions={<>
                <Button variant="ghost" onClick={onClose}>Cancel</Button>
                <Button onClick={save} disabled={saving || !ownerId || (!isFile && (!emails.length || !!invalid))}>{saving ? "Handing over…" : "Hand over"}</Button>
            </>}
        >
            <div className="grid gap-4 py-1">
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor="handover-owner">New owner<span aria-hidden className="text-destructive"> *</span></Label>
                    <RecordPicker entity="user" activeOnly id="handover-owner" value={ownerId} onChange={(id) => setOwnerId(id)} placeholder="Choose a person" describedBy="handover-owner-help" className="w-full" />
                    <p id="handover-owner-help" className="text-xs text-muted-foreground">The report will show the records this person can see.</p>
                </div>
                {isFile ? <p className="text-sm text-muted-foreground">This report is sent as a file, so it goes only to the new owner. To send it to other people, they can set up a new schedule with a link.</p> : <div className="min-w-0 space-y-1.5">
                    <Label htmlFor="handover-recipients">Email it to<span aria-hidden className="text-destructive"> *</span></Label>
                    <Input id="handover-recipients" value={recipients} onChange={(event) => setRecipients(event.target.value)} aria-required aria-describedby="handover-recipients-help" aria-invalid={invalid ? true : undefined} />
                    <p id="handover-recipients-help" className={invalid ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{invalid ? `“${invalid}” isn't a full email address yet.` : "Check for personal addresses of people who left."}</p>
                </div>}
            </div>
        </StandardDialog>
    );
}
