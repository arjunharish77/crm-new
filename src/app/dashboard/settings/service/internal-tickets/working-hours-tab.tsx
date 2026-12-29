"use client";

import { useState } from "react";
import Link from "next/link";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/common/form-field";
import { SaveBar } from "@/components/common/save-bar";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useUnsavedChangesGuard } from "@/hooks/use-unsaved-changes-guard";
import { apiFetch } from "@/lib/api";
import { workingHoursSchema, type WorkingHours } from "@/lib/internal-tickets/category";
import { differs } from "../../components/unsaved-guard";
import { type FieldErrors, plainErrors } from "./category-draft";
import { ErrorLine } from "./parts";

const DAYS = [[1, "Monday"], [2, "Tuesday"], [3, "Wednesday"], [4, "Thursday"], [5, "Friday"], [6, "Saturday"], [0, "Sunday"]] as const;
const MOST_HOLIDAYS = 200;
/** A holiday is a calendar day, not a moment: no time zone may move it. */
const dayText = (date: string) => date.split("-").reverse().join("/");

export function WorkingHoursTab({ saved, timeZone, onSaved }: { saved: WorkingHours; timeZone: string; onSaved: (hours: WorkingHours) => void }) {
    const [draft, setDraft] = useState(saved);
    const [errors, setErrors] = useState<FieldErrors>({});
    const [saving, setSaving] = useState(false);
    const [holiday, setHoliday] = useState("");
    const [holidayError, setHolidayError] = useState<string | null>(null);
    const dirty = differs(draft, saved);
    useUnsavedChangesGuard(dirty, "the changes to the working hours");
    const change = (patch: Partial<WorkingHours>) => { setDraft((current) => ({ ...current, ...patch })); setErrors({}); };

    const addHoliday = () => {
        if (!holiday) return setHolidayError("Choose a date.");
        if (draft.holidays.includes(holiday)) return setHolidayError("This date is already in the list.");
        if (draft.holidays.length >= MOST_HOLIDAYS) return setHolidayError(`The list can hold ${MOST_HOLIDAYS} dates. Remove old ones first.`);
        change({ holidays: [...draft.holidays, holiday].sort() });
        setHoliday("");
        setHolidayError(null);
    };
    const save = async () => {
        const parsed = workingHoursSchema.safeParse(draft);
        if (!parsed.success) return setErrors(plainErrors(Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.map(String).join("."), issue.message]))));
        setSaving(true);
        try {
            const hours = await apiFetch<WorkingHours>("/internal-tickets/settings/hours", { method: "PUT", body: JSON.stringify(parsed.data) });
            setDraft(hours);
            onSaved(hours);
            toast.success("Working hours saved");
        } catch (error: any) {
            setErrors(plainErrors(error?.body?.fieldErrors ?? {}));
            toast.error(error?.message || "The working hours couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="max-w-4xl">
            <Card className="gap-0 px-4 py-1">
                <Section layout="split" id="ticket-days" title="Working days and hours" description="Deadlines run only in these hours, unless a category counts day and night.">
                    <fieldset className="space-y-1.5" aria-describedby={errors.workingDays ? "ticket-days-error" : undefined}>
                        <legend className="text-sm font-medium">Working days</legend>
                        <div className="flex flex-wrap gap-x-4 gap-y-2">
                            {DAYS.map(([day, name]) => (
                                <Label key={day} className="cursor-pointer font-normal">
                                    <Checkbox checked={draft.workingDays.includes(day)} onCheckedChange={(on) => change({ workingDays: on === true ? [...draft.workingDays, day].sort() : draft.workingDays.filter((entry) => entry !== day) })} />
                                    {name}
                                </Label>
                            ))}
                        </div>
                        <ErrorLine id="ticket-days-error">{errors.workingDays}</ErrorLine>
                    </fieldset>
                    <div className="flex flex-wrap items-start gap-3">
                        <FormField id="ticket-day-start" label="Starts at" error={errors.dayStart} className="w-36"><Input type="time" value={draft.dayStart} onChange={(event) => change({ dayStart: event.target.value })} /></FormField>
                        <FormField id="ticket-day-end" label="Ends at" error={errors.dayEnd} className="w-36"><Input type="time" value={draft.dayEnd} onChange={(event) => change({ dayEnd: event.target.value })} /></FormField>
                    </div>
                    <p className="text-xs text-muted-foreground">
                        In the workspace&apos;s time zone, {timeZone} (<Link href="/dashboard/settings/workspace" className="underline underline-offset-2">Workspace profile</Link>). Tickets that already have a deadline keep it.
                    </p>
                </Section>
                <Section layout="split" id="ticket-holidays" title="Holidays" description="Deadlines stand still on these days.">
                    {draft.holidays.length ? (
                        <ul className="max-h-72 divide-y overflow-y-auto rounded-lg border">
                            {draft.holidays.map((date) => (
                                <li key={date} className="flex items-center justify-between gap-3 px-3 py-1">
                                    <span className="text-sm tabular-nums">{dayText(date)}</span>
                                    <IconButton label={`Remove ${dayText(date)}`} onClick={() => change({ holidays: draft.holidays.filter((entry) => entry !== date) })}><Trash2 className="size-4" /></IconButton>
                                </li>
                            ))}
                        </ul>
                    ) : <p className="text-sm text-muted-foreground">No holidays yet.</p>}
                    <form className="flex flex-wrap items-start gap-3" onSubmit={(event) => { event.preventDefault(); addHoliday(); }}>
                        <FormField id="ticket-holiday" label="Date" error={holidayError} className="w-44"><Input type="date" value={holiday} onChange={(event) => { setHoliday(event.target.value); setHolidayError(null); }} /></FormField>
                        <Button type="submit" variant="outline" className="mt-[1.125rem]"><Plus className="size-4" />Add holiday</Button>
                    </form>
                </Section>
            </Card>
            <SaveBar dirty={dirty} saving={saving} onSave={save} onDiscard={() => { setDraft(saved); setErrors({}); }} />
        </div>
    );
}
