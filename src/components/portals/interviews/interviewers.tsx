"use client";

import { useState } from "react";
import Link from "next/link";
import { CalendarOff, CalendarPlus, Plus, Trash2, UsersRound } from "lucide-react";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { FormField } from "@/components/common/form-field";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";
import { ChoiceList } from "@/components/targets/choice-list";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { getDisplaySettings } from "@/lib/date-format";
import { hoursText, WEEKDAYS, zoneLabel } from "@/lib/portals/interviews";
import { FormWindow, LoadFailed, refuse, useAnswer, useDoing } from "../payments/shared";
import { interviewsApi, minuteOfText, setupPath, timeLines, type Interviewer, type SetupAnswer, type TimeInput } from "./interviews-api";

type Open = { kind: "people" } | { kind: "times" | "off" | "link"; who: Interviewer } | null;

/** Who holds the interviews of a portal, and when each of them can. */
export function Interviewers({ portalId }: { portalId: string }) {
    const answer = useAnswer<SetupAnswer>(setupPath(portalId)), { doing, run } = useDoing(), confirm = useConfirm(), [open, setOpen] = useState<Open>(null), data = answer.data;
    if (answer.error && !data) return <LoadFailed answer={answer} />;
    if (!data) return <TableSkeleton rows={5} columns={3} hasToolbar={false} />;
    const { settings, interviewers, people, can } = data, free = people.filter((person) => !interviewers.some((entry) => entry.userId === person.id)), reload = answer.load;
    const remove = async (who: Interviewer) => {
        if (await confirm({ title: `Remove ${who.name}?`, description: "Their times go too. Interviews that are over stay in the list.", confirmLabel: "Remove", destructive: true })) await run(who.userId, () => interviewsApi.removeInterviewer(portalId, who.userId), "Removed", reload);
    };
    const add = can.manage ? <Button size="sm" onClick={() => setOpen({ kind: "people" })}><Plus className="size-4" />Add interviewers</Button> : null;
    return (
        <>
            {settings.on ? null : <p className="rounded-md bg-status-warning px-2.5 py-1.5 text-xs text-status-warning-foreground">Interviews are off for this portal, so nobody can book a time yet. {can.manage ? <Link className="font-medium underline" href={`/dashboard/portals/${encodeURIComponent(portalId)}?tab=settings`}>Switch them on in Settings, under Interviews.</Link> : "Somebody who manages the portal can switch them on."}</p>}
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2"><p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">People can book {settings.minutes} minutes within these times, at least {hoursText(settings.noticeHours)} ahead. All times are {zoneLabel(getDisplaySettings().timezone)}.</p>{interviewers.length ? add : null}</div>
            {interviewers.length ? (
                <ul className="divide-y rounded-lg border bg-card">
                    {interviewers.map((who) => {
                        const lines = timeLines(who.times);
                        return (
                            <li key={who.userId} className="grid gap-x-5 gap-y-2 px-3 py-2.5 md:grid-cols-[minmax(0,260px)_minmax(0,1fr)_auto]">
                                <div className="min-w-0 space-y-0.5">
                                    <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium"><span className="min-w-0 truncate">{who.name}</span>{who.hasLeft ? <StatusBadge tone="danger">No longer active</StatusBadge> : who.isActive ? null : <StatusBadge tone="neutral">Paused</StatusBadge>}</p>
                                    <p className="text-xs text-muted-foreground">{who.ahead ? `${who.ahead} ${who.ahead === 1 ? "interview" : "interviews"} ahead` : "Nothing booked"}</p>
                                    {who.meetingUrl ? <p className="truncate text-xs"><a className="text-primary hover:underline" href={who.meetingUrl} target="_blank" rel="noopener noreferrer" title={who.meetingUrl}>{who.meetingUrl.replace(/^https:\/\//, "")}</a></p> : <p className="text-xs text-status-warning-foreground">No meeting link yet</p>}
                                </div>
                                <ul className="min-w-0 space-y-0.5 text-sm">
                                    {lines.map((line) => <li key={line.ids[0]} className="flex min-h-7 items-center gap-2">{line.kind === "OFF" ? <StatusBadge tone="neutral">Not free</StatusBadge> : null}<span className="min-w-0">{line.days}<span className="text-muted-foreground">, {line.hours}</span></span>{who.canChange ? <IconButton label={`Remove ${line.days}, ${line.hours}`} disabled={doing === line.ids[0]} onClick={() => void run(line.ids[0], async () => { for (const id of line.ids) await interviewsApi.removeTime(portalId, id); }, "Time removed", reload)}><Trash2 className="size-3.5" /></IconButton> : null}</li>)}
                                    {lines.length ? null : <li className="flex min-h-7 items-center text-muted-foreground">No times yet, so nobody can book them.</li>}
                                </ul>
                                {who.canChange ? <div className="flex items-start gap-1"><Button size="xs" variant="outline" onClick={() => setOpen({ kind: "times", who })}><CalendarPlus className="size-3.5" />Add times</Button><RowActionsMenu label={`Actions for ${who.name}`} actions={[
                                    { key: "off", label: "Add time off", onSelect: () => setOpen({ kind: "off", who }) }, { key: "link", label: "Change the meeting link", onSelect: () => setOpen({ kind: "link", who }) },
                                    { key: "pause", label: who.isActive ? "Pause: no new bookings" : "Take bookings again", onSelect: () => void run(who.userId, () => interviewsApi.saveInterviewer(portalId, { userId: who.userId, isActive: !who.isActive }), who.isActive ? "Paused. What is booked stays" : "Bookings are open again", reload) },
                                    ...(can.manage ? [{ key: "remove", label: "Remove", destructive: true, onSelect: () => void remove(who) }] : []),
                                ]} /></div> : <span />}
                            </li>
                        );
                    })}
                </ul>
            ) : <div className="rounded-lg border bg-card"><EmptyState variant="inline" icon={<UsersRound />} title="No interviewers yet" description={can.manage ? "Add the people who hold interviews. They get a message for every booking." : "Somebody who manages the portal adds them."} action={add} /></div>}
            {open?.kind === "people" ? <PeopleWindow portalId={portalId} people={free} onClose={() => setOpen(null)} onSaved={reload} /> : null}
            {open?.kind === "link" ? <LinkWindow portalId={portalId} who={open.who} onClose={() => setOpen(null)} onSaved={reload} /> : null}
            {open?.kind === "times" || open?.kind === "off" ? <TimesWindow portalId={portalId} who={open.who} isOff={open.kind === "off"} onClose={() => setOpen(null)} onSaved={reload} /> : null}
        </>
    );
}

function PeopleWindow({ portalId, people, onClose, onSaved }: { portalId: string; people: SetupAnswer["people"]; onClose: () => void; onSaved: () => unknown }) {
    const [chosen, setChosen] = useState<string[]>([]);
    return (
        <FormWindow title="Add interviewers" subtitle="They see their own interviews and hear of every booking. To set their own times, their role needs access to Portals." saveLabel="Add" dirty={!!chosen.length} onClose={onClose}
            save={async () => { if (!chosen.length) refuse("Choose at least one person.", { userId: "Choose at least one person" }); for (const userId of chosen) await interviewsApi.saveInterviewer(portalId, { userId }); await onSaved(); }}>
            {(errors) => <div className="space-y-1"><Label>People</Label><ChoiceList label="People" placeholder="Choose people" options={people.map(({ id, name }) => ({ id, label: name }))} value={chosen} onChange={setChosen} invalid={!!errors.userId} />{errors.userId ? <p className="text-xs text-destructive">{errors.userId}</p> : null}</div>}
        </FormWindow>
    );
}
function LinkWindow({ portalId, who, onClose, onSaved }: { portalId: string; who: Interviewer; onClose: () => void; onSaved: () => unknown }) {
    const [link, setLink] = useState(who.meetingUrl ?? "");
    return (
        <FormWindow title="Meeting link" subtitle={who.name} saveLabel="Save" dirty={link !== (who.meetingUrl ?? "")} onClose={onClose} save={async () => { await interviewsApi.saveInterviewer(portalId, { userId: who.userId, meetingUrl: link.trim() || null }); await onSaved(); }}>
            {(errors) => <FormField id="interviewer-link" label="Link" error={errors.meetingUrl} help="Their room in Google Meet, Zoom, Teams or another one. New bookings get it; you can give a single interview its own."><Input type="url" inputMode="url" placeholder="https://" maxLength={1000} value={link} onChange={(event) => setLink(event.target.value)} /></FormField>}
        </FormWindow>
    );
}

const FRESH = { kind: "WEEKLY" as "WEEKLY" | "ONCE", weekdays: [1, 2, 3, 4, 5], from: "", until: "", start: "10:00", end: "13:00", allDay: true };
function TimesWindow({ portalId, who, isOff, onClose, onSaved }: { portalId: string; who: Interviewer; isOff: boolean; onClose: () => void; onSaved: () => unknown }) {
    const [values, setValues] = useState(FRESH), set = (change: Partial<typeof FRESH>) => setValues((now) => ({ ...now, ...change })), weekly = !isOff && values.kind === "WEEKLY", allDay = isOff && values.allDay;
    const save = async () => {
        const startMinute = allDay ? 0 : minuteOfText(values.start), end = allDay ? 1440 : minuteOfText(values.end), endMinute = end === 0 ? 1440 : end;
        const wrong = { ...(startMinute === null ? { startMinute: "Choose a time" } : {}), ...(endMinute === null ? { endMinute: "Choose a time" } : {}), ...(!weekly && !values.from ? { fromDate: "Choose a day" } : {}), ...(weekly && !values.weekdays.length ? { weekdays: "Choose a day" } : {}) };
        if (Object.keys(wrong).length || startMinute === null || endMinute === null) refuse("Check the marked fields.", wrong);
        const hours = { userId: who.userId, startMinute: startMinute!, endMinute: endMinute!, untilDate: values.until || null };
        const input: TimeInput = weekly ? { kind: "WEEKLY", weekdays: values.weekdays, fromDate: values.from || null, ...hours } : { kind: isOff ? "OFF" : "ONCE", fromDate: values.from, ...hours };
        await interviewsApi.addTimes(portalId, input);
        await onSaved();
    };
    return (
        <FormWindow title={isOff ? "Add time off" : "Add times"} subtitle={isOff ? `${who.name} can't be booked then. Interviews that are booked already stay.` : who.name} saveLabel="Add" dirty={JSON.stringify(values) !== JSON.stringify(FRESH)} onClose={onClose} save={save}>
            {(errors) => (
                <>
                    {isOff ? null : <Segmented label="How often" value={values.kind} onChange={(kind) => set({ kind })} options={[{ value: "WEEKLY", label: "Every week" }, { value: "ONCE", label: "On certain days" }]} />}
                    {weekly ? <fieldset className="space-y-1"><legend className="mb-1 text-sm font-medium">Days</legend><div className="flex flex-wrap gap-x-4 gap-y-1.5">{WEEKDAYS.map((name, at) => <span key={name} className="flex min-h-6 items-center gap-1.5"><Checkbox id={`day-${at}`} checked={values.weekdays.includes(at + 1)} onCheckedChange={(on) => set({ weekdays: on === true ? [...values.weekdays, at + 1].sort() : values.weekdays.filter((day) => day !== at + 1) })} /><Label htmlFor={`day-${at}`} className="font-normal">{name}</Label></span>)}</div>{errors.weekdays ? <p className="text-xs text-destructive">{errors.weekdays}</p> : null}</fieldset> : null}
                    {isOff ? <div className="flex min-h-6 items-center gap-2"><Checkbox id="off-all" checked={values.allDay} onCheckedChange={(on) => set({ allDay: on === true })} /><Label htmlFor="off-all" className="font-normal">The whole day</Label></div> : null}
                    {allDay ? null : <div className="grid grid-cols-2 gap-3"><FormField id="time-start" label="From" required error={errors.startMinute}><Input type="time" value={values.start} onChange={(event) => set({ start: event.target.value })} /></FormField><FormField id="time-end" label="To" required error={errors.endMinute}><Input type="time" value={values.end} onChange={(event) => set({ end: event.target.value })} /></FormField></div>}
                    <div className="grid grid-cols-2 gap-3"><FormField id="time-from" label={weekly ? "Starting on" : "Day"} required={!weekly} error={errors.fromDate} help={weekly ? "Empty: from today" : undefined}><Input type="date" value={values.from} onChange={(event) => set({ from: event.target.value })} /></FormField><FormField id="time-until" label="Last day" error={errors.untilDate} help={weekly ? "Empty: no end" : "Empty: only that day"}><Input type="date" value={values.until} onChange={(event) => set({ until: event.target.value })} /></FormField></div>
                </>
            )}
        </FormWindow>
    );
}
