"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateInput, workspaceDateTimeInputToIso, workspaceDayStart } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useAuth } from "@/providers/auth-provider";

// The daily summary email (owner decision, 23 Dec 2026): off until a manager or an admin turns it on
// here, with the time and who gets it. It is an ordinary daily schedule of the counsellor day
// report; the server works the figures out for each person, who only gets their own team.

/** The next time the clock shows this time in the workspace, as an exact time. */
export function nextDailyRun(time: string, now = new Date()): string | null {
    for (const day of [formatWorkspaceDateInput(now), formatWorkspaceDateInput(workspaceDayStart({ days: 1 }))]) {
        const at = /^\d{2}:\d{2}$/.test(time) ? workspaceDateTimeInputToIso(`${day}T${time}`) : null;
        if (at && new Date(at) > now) return at;
    }
    return null;
}

export function DailySummaryDialog({ reportKey, onClose }: { reportKey: string; onClose: () => void }) {
    const { user } = useAuth();
    const [time, setTime] = useState("08:00");
    const [recipients, setRecipients] = useState(user?.email ?? "");
    const [existing, setExisting] = useState<string[] | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    useEffect(() => {
        apiFetch<Array<{ reportKey?: string | null; frequency?: string; isActive?: boolean; recipients?: string[] }>>("/reports/schedules")
            .then((schedules) => setExisting(schedules.find((schedule) => schedule.reportKey === reportKey && schedule.frequency === "DAILY" && schedule.isActive)?.recipients ?? null))
            .catch(() => setExisting(null));
    }, [reportKey]);
    const emails = recipients.split(/[,;\s]+/).filter(Boolean);
    const invalid = emails.find((email) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email));
    const nextRunAt = nextDailyRun(time);
    const save = async () => {
        setSaving(true);
        setProblem(null);
        try {
            await apiFetch("/reports/schedules", { method: "POST", body: JSON.stringify({ reportKey, frequency: "DAILY", format: "LINK", recipients: emails, nextRunAt, isActive: true }) });
            toast.success("The daily summary is on");
            onClose();
        } catch (error: any) {
            setProblem(error?.message || "The daily summary couldn't be turned on");
        } finally {
            setSaving(false);
        }
    };
    return (
        <StandardDialog open onClose={onClose} title="Daily summary email" subtitle="Sent every day with the figures of the day before." maxWidth="xs"
            actions={<>
                <Button variant="ghost" onClick={onClose}>Cancel</Button>
                <Button onClick={save} disabled={saving || !emails.length || !!invalid || !nextRunAt}>{saving ? "Turning on…" : "Turn on"}</Button>
            </>}
        >
            <div className="space-y-4 py-1">
                {existing ? <p className="rounded-lg border bg-muted/50 p-3 text-sm">You already send this summary to {existing.join(", ")}. To change or stop it, open <Link href="/dashboard/reports/schedules" className="font-medium text-primary underline-offset-4 hover:underline">Schedules</Link>. Turning it on here adds another one.</p> : null}
                <FormField id="daily-summary-time" label="Time" required error={nextRunAt ? null : "Choose a time"}>
                    <Input type="time" className="w-32" value={time} onChange={(event) => setTime(event.target.value)} />
                </FormField>
                <FormField id="daily-summary-recipients" label="Email it to" required error={problem ?? (invalid ? `“${invalid}” isn't a full email address yet.` : null)} help="People with an account here, separated with commas. Each one gets only the figures they can see.">
                    <Input value={recipients} onChange={(event) => { setRecipients(event.target.value); setProblem(null); }} placeholder="name@company.com, another@company.com" />
                </FormField>
            </div>
        </StandardDialog>
    );
}
