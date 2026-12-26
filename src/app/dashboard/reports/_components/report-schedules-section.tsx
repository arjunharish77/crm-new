"use client";

import { useEffect, useMemo, useState } from "react";
import { CalendarClock, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { statusDisplay } from "@/lib/display/status";
import { inbuiltReportOption, openInbuiltReports } from "@/lib/report-catalog";
import { designFilterSupport, designOf } from "@/lib/designed-report";
import { SCHEDULE_COVERS, scheduleFollowsDates } from "@/lib/report-filter-support";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectGroup, SelectItem, SelectLabel } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { PageHeader } from "@/components/layout/page-header";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { useAuth } from "@/providers/auth-provider";
import { useModuleAccess } from "@/hooks/use-module-access";
import { ApprovedSchedules } from "./approved-schedules";
import { SchedulesWithoutOwner } from "./schedules-without-owner";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const FREQUENCIES: Record<string, string> = { DAILY: "Every day", WEEKLY: "Every week", MONTHLY: "Every month" };
const FORMATS: Record<string, string> = { LINK: "A link to the report", CSV: "CSV file", XLSX: "Excel file", PDF: "PDF file" };

type Schedule = {
    id: string; reportKey?: string | null; frequency: string; dayOfWeek?: number | null; dayOfMonth?: number | null; format: string;
    recipients?: string[] | null; isActive: boolean; nextRunAt?: string | null; lastRunAt?: string | null; lastStatus?: string | null;
};
type SavedReport = { id: string; name: string; config?: { queryDefinition?: unknown } | null };

export function scheduleWhen(schedule: Pick<Schedule, "frequency" | "dayOfWeek" | "dayOfMonth">): string {
    if (schedule.frequency === "WEEKLY") return `Every ${WEEKDAYS[Number(schedule.dayOfWeek ?? 1)] ?? "week"}`;
    if (schedule.frequency === "MONTHLY") return `Day ${schedule.dayOfMonth ?? 1} of every month`;
    return FREQUENCIES[schedule.frequency] ?? "On a schedule";
}

export function scheduleReportName(reportKey: string | null | undefined, savedReports: SavedReport[]): string {
    const key = String(reportKey ?? "");
    if (key.startsWith("custom:")) return savedReports.find((report) => report.id === key.slice(7))?.name ?? "A saved report";
    return inbuiltReportOption(key)?.label ?? "A report that no longer exists";
}

/** A file holds what its owner can see, so it only goes to them; the server pauses any other (reports/calls/email.ts). */
export function fileGoesToOthers(schedule: Pick<Schedule, "format" | "recipients">, ownerEmail?: string | null): boolean {
    const own = ownerEmail?.trim().toLowerCase();
    return schedule.format !== "LINK" && (schedule.recipients ?? []).some((email) => email.trim().toLowerCase() !== own);
}

// Reports › Schedules (R21): what is scheduled now, and "New schedule" in a dialog.
export function ReportSchedulesSection() {
    const confirmDialog = useConfirm();
    const { user } = useAuth();
    const can = useModuleAccess();
    const canChange = can("reports", "write");
    const [schedules, setSchedules] = useState<Schedule[]>([]);
    const [savedReports, setSavedReports] = useState<SavedReport[]>([]);
    const [state, setState] = useState<"loading" | "error" | "ready">("loading");
    const [creating, setCreating] = useState(false);

    const load = () => apiFetch<Schedule[]>("/reports/schedules")
        .then((data) => { setSchedules(Array.isArray(data) ? data : []); setState("ready"); })
        .catch(() => setState("error"));
    useEffect(() => {
        void load();
        apiFetch<SavedReport[]>("/reports/custom").then((data) => setSavedReports(Array.isArray(data) ? data : [])).catch(() => undefined);
    }, []);

    // After a change here, the approved schedules below are read again too.
    const [changes, setChanges] = useState(0);
    const reloadBoth = async () => { await load(); setChanges((value) => value + 1); };

    const setActive = async (schedule: Schedule, isActive: boolean) => {
        try {
            await apiFetch(`/reports/schedules/${schedule.id}`, { method: "PATCH", body: JSON.stringify({ isActive }) });
            await reloadBoth();
        } catch (error: any) {
            toast.error(error.message || "The schedule couldn't be changed");
        }
    };
    const sendAsLink = async (schedule: Schedule) => {
        try {
            await apiFetch(`/reports/schedules/${schedule.id}`, { method: "PATCH", body: JSON.stringify({ format: "LINK", isActive: true }) });
            toast.success("It's now sent as a link");
            await reloadBoth();
        } catch (error: any) {
            toast.error(error.message || "The schedule couldn't be changed");
        }
    };
    const remove = async (schedule: Schedule) => {
        if (!(await confirmDialog({ title: "Delete this schedule?", description: "The report stops being emailed. The report itself is kept.", confirmLabel: "Delete schedule", destructive: true }))) return;
        try {
            await apiFetch(`/reports/schedules/${schedule.id}`, { method: "DELETE" });
            toast.success("Schedule deleted");
            await reloadBoth();
        } catch (error: any) {
            toast.error(error.message || "The schedule couldn't be deleted");
        }
    };

    const newButton = canChange ? <Button onClick={() => setCreating(true)}><Plus className="size-4" />New schedule</Button> : undefined;
    return (
        <>
            <PageHeader title="Report schedules" description="Reports emailed to people on a schedule." backHref="/dashboard/reports" backLabel="Reports" primaryAction={newButton} />
            {user?.isTenantAdmin ? <SchedulesWithoutOwner nameOf={(schedule) => schedule.reportName || scheduleReportName(schedule.reportKey, savedReports)} when={scheduleWhen} onHandedOver={() => void load()} /> : null}
            {state === "loading" ? <Skeleton className="h-40 rounded-xl" />
                : state === "error" ? <ErrorState description="Report schedules could not be loaded." onRetry={() => { setState("loading"); void load(); }} />
                    : schedules.length === 0 ? <EmptyState icon={<CalendarClock />} title="You haven't scheduled any reports" description={canChange ? "Choose a report, how often to send it and who gets it." : "Your role can't schedule reports. Ask an admin if you need one emailed."} />
                        : (
                            <ul className="divide-y rounded-xl border bg-card">
                                {schedules.map((schedule) => {
                                    const name = scheduleReportName(schedule.reportKey, savedReports);
                                    const last = statusDisplay("delivery", schedule.lastStatus);
                                    return (
                                        <li key={schedule.id} className="flex min-w-0 flex-wrap items-start justify-between gap-3 p-4">
                                            <div className="min-w-0 flex-1 basis-60 space-y-1 text-sm">
                                                <p className="flex flex-wrap items-center gap-2 break-words font-medium">{name}{schedule.isActive ? null : <Badge variant="secondary">Paused</Badge>}</p>
                                                <p className="text-muted-foreground">{scheduleWhen(schedule)} · {FORMATS[schedule.format] ?? "File"}</p>
                                                <p className="break-words text-muted-foreground">To {schedule.recipients?.join(", ") || "nobody yet"}</p>
                                                {fileGoesToOthers(schedule, user?.email) ? (
                                                    <div role="note" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-muted px-3 py-2">
                                                        <p className="min-w-0 flex-1 basis-60">A file holds what you can see, so it isn&apos;t sent to other people. A link opens with each person&apos;s own access.</p>
                                                        {canChange ? <Button variant="outline" size="sm" onClick={() => sendAsLink(schedule)}>Send as a link</Button> : null}
                                                    </div>
                                                ) : null}
                                                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                                                    {schedule.isActive && schedule.nextRunAt ? <span>Next: {formatWorkspaceDateTime(schedule.nextRunAt)}</span> : null}
                                                    {schedule.lastRunAt ? <span className="inline-flex items-center gap-1.5">Last: {formatWorkspaceDateTime(schedule.lastRunAt)}{schedule.lastStatus ? <StatusBadge kind="delivery" value={schedule.lastStatus}>{last.label}</StatusBadge> : null}</span> : null}
                                                </p>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <Switch checked={schedule.isActive} disabled={!canChange} onCheckedChange={(checked) => setActive(schedule, checked)} aria-label={`Send ${name} on schedule`} />
                                                {can("reports", "full") ? <Button variant="ghost" size="icon-sm" onClick={() => remove(schedule)} aria-label={`Delete the schedule for ${name}`}><Trash2 className="size-4" /></Button> : null}
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
            {user?.isTenantAdmin ? <ApprovedSchedules nameOf={(schedule) => schedule.reportName || scheduleReportName(schedule.reportKey, savedReports)} when={scheduleWhen} refreshKey={changes} onChanged={() => void load()} /> : null}
            {creating ? <NewScheduleDialog savedReports={savedReports} onClose={() => setCreating(false)} onCreated={() => { setCreating(false); void load(); }} /> : null}
        </>
    );
}

function NewScheduleDialog({ savedReports, onClose, onCreated }: { savedReports: SavedReport[]; onClose: () => void; onCreated: () => void }) {
    const { user } = useAuth();
    const inbuilt = useMemo(() => openInbuiltReports(user), [user]);
    const [reportKey, setReportKey] = useState("");
    const [frequency, setFrequency] = useState("WEEKLY");
    const [dayOfWeek, setDayOfWeek] = useState("1");
    const [dayOfMonth, setDayOfMonth] = useState("1");
    const [format, setFormat] = useState("LINK");
    const [recipients, setRecipients] = useState("");
    const [saving, setSaving] = useState(false);
    const emails = recipients.split(/[,;\s]+/).filter(Boolean);
    const invalid = emails.find((email) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email));
    const isFile = format !== "LINK";
    // A report an AI app designed has dates and every kind of file; one from the report builder has its own filters and a CSV.
    const designOfKey = (key: string) => designOf(savedReports.find((report) => `custom:${report.id}` === key)?.config);
    const design = designOfKey(reportKey);
    const onlyCsv = (key: string) => key.startsWith("custom:") && !designOfKey(key);
    const ready = isFile ? !!user?.email : !!emails.length && !invalid;

    const create = async () => {
        setSaving(true);
        try {
            const saved = reportKey.startsWith("custom:") ? savedReports.find((report) => `custom:${report.id}` === reportKey) : null;
            await apiFetch("/reports/schedules", {
                method: "POST",
                body: JSON.stringify({
                    reportKey,
                    queryDefinition: saved?.config?.queryDefinition ?? null,
                    frequency,
                    dayOfWeek: frequency === "WEEKLY" ? Number(dayOfWeek) : null,
                    dayOfMonth: frequency === "MONTHLY" ? Number(dayOfMonth) : null,
                    format,
                    recipients: isFile ? [user?.email] : emails,
                    isActive: true,
                }),
            });
            toast.success("Schedule created");
            onCreated();
        } catch (error: any) {
            toast.error(error.message || "The schedule couldn't be created");
        } finally {
            setSaving(false);
        }
    };

    return (
        <StandardDialog open onClose={onClose} title="New schedule" subtitle="The report is emailed with the figures at the time it is sent."
            actions={<>
                <Button variant="ghost" onClick={onClose}>Cancel</Button>
                <Button onClick={create} disabled={saving || !reportKey || !ready}>{saving ? "Creating…" : "Create schedule"}</Button>
            </>}
        >
            <div className="grid gap-4 py-1 sm:grid-cols-2">
                <SelectField id="schedule-report" label="Report" required value={reportKey} onValueChange={(key) => { setReportKey(key); if (onlyCsv(key) && format !== "LINK") setFormat("CSV"); }} placeholder="Choose a report" className="sm:col-span-2">
                    {savedReports.length ? <SelectGroup><SelectLabel>Saved reports</SelectLabel>{savedReports.map((report) => <SelectItem key={report.id} value={`custom:${report.id}`}>{report.name}</SelectItem>)}</SelectGroup> : null}
                    <SelectGroup><SelectLabel>Standard reports</SelectLabel>{inbuilt.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectGroup>
                </SelectField>
                <SelectField id="schedule-frequency" label="How often" help={(design ? designFilterSupport(design).dates : scheduleFollowsDates(reportKey)) ? SCHEDULE_COVERS[frequency] : undefined} value={frequency} onValueChange={setFrequency}>
                    {Object.entries(FREQUENCIES).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                </SelectField>
                {frequency === "WEEKLY" ? (
                    <SelectField id="schedule-weekday" label="Day" value={dayOfWeek} onValueChange={setDayOfWeek}>
                        {WEEKDAYS.map((day, index) => <SelectItem key={day} value={String(index)}>{day}</SelectItem>)}
                    </SelectField>
                ) : frequency === "MONTHLY" ? (
                    <SelectField id="schedule-month-day" label="Day of the month" value={dayOfMonth} onValueChange={setDayOfMonth}>
                        {Array.from({ length: 28 }, (_, index) => <SelectItem key={index + 1} value={String(index + 1)}>{index + 1}</SelectItem>)}
                    </SelectField>
                ) : null}
                <SelectField id="schedule-format" label="Send as" value={format} onValueChange={setFormat}>
                    {Object.entries(FORMATS).filter(([value]) => !onlyCsv(reportKey) || value === "LINK" || value === "CSV").map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                </SelectField>
                {isFile ? (
                    <p className="min-w-0 break-words text-sm text-muted-foreground sm:col-span-2">Goes only to you ({user?.email}), because a file holds what you can see. To send it to other people, choose a link: it opens with each person&apos;s own access.</p>
                ) : <div className="min-w-0 space-y-1.5 sm:col-span-2">
                    <Label htmlFor="schedule-recipients">Email it to<span aria-hidden className="text-destructive"> *</span></Label>
                    <Input id="schedule-recipients" value={recipients} onChange={(event) => setRecipients(event.target.value)} placeholder="name@company.com, another@company.com" aria-required aria-describedby="schedule-recipients-help" aria-invalid={invalid ? true : undefined} />
                    <p id="schedule-recipients-help" className={invalid ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{invalid ? `“${invalid}” isn't a full email address yet.` : "Separate addresses with commas. Each person sees what their own access allows."}</p>
                </div>}
            </div>
        </StandardDialog>
    );
}
