"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { FormField } from "@/components/common/form-field";
import { PhoneText } from "@/components/common/phone-text";
import { DescriptionList } from "@/components/common/section";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { formatWorkspaceDateTimeInput, getDisplaySettings, workspaceDateTimeInputToIso } from "@/lib/date-format";
import { clockText, dayOf, zoneLabel } from "@/lib/portals/interviews";
import { dayText, FormWindow, LoadFailed, refuse, SwitchRow, typedNumber, useAnswer } from "../payments/shared";
import { INTERVIEW_STATES, interviewsApi, timesPath, type StaffInterview, type TimesAnswer } from "./interviews-api";

type Doing = "CHANGE" | "CANCEL" | "DONE" | "MISSED" | null;
/** One interview: who, when and where, and what can be done with it. */
export function InterviewWindow({ interview: row, onClose, onChanged, onOpenSubmission }: { interview: StaffInterview; onClose: () => void; onChanged: () => unknown; onOpenSubmission?: () => void }) {
    const [doing, setDoing] = useState<Doing>(null), [now] = useState(() => Date.now()), state = INTERVIEW_STATES[row.status], hasBegun = Date.parse(row.startsAt) <= now, isBooked = row.status === "BOOKED";
    const saved = async () => { await onChanged(); onClose(); };
    const { person } = row;
    return (
        <StandardDialog open onClose={onClose} title={row.when} subtitle={`${person.name || "Name hidden"}, no. ${row.number}, ${row.portalName}`} maxWidth="sm"
            actions={<>{row.canOpen && onOpenSubmission ? <Button variant="outline" onClick={onOpenSubmission}>Open the {row.word}</Button> : null}<Button variant="outline" onClick={onClose}>Close window</Button></>}>
            <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap gap-2"><StatusBadge tone={state.tone}>{state.label}</StatusBadge>{row.isTest ? <StatusBadge tone="warning">Test</StatusBadge> : null}</div>
                    {row.canChange ? <div className="flex flex-wrap gap-2">
                        {isBooked && row.meetingUrl && Date.parse(row.endsAt) > now ? <Button asChild size="sm"><a href={row.meetingUrl} target="_blank" rel="noopener noreferrer">Join</a></Button> : null}
                        {hasBegun && row.status !== "CANCELLED" ? <>{row.status === "DONE" ? null : <Button size="sm" variant="outline" onClick={() => setDoing("DONE")}>It was held</Button>}{row.status === "MISSED" ? null : <Button size="sm" variant="outline" onClick={() => setDoing("MISSED")}>They weren&apos;t there</Button>}</> : null}
                        {isBooked ? <><Button size="sm" variant="outline" onClick={() => setDoing("CHANGE")}>Change</Button><Button size="sm" variant="outline" onClick={() => setDoing("CANCEL")}>Cancel it</Button></> : null}
                    </div> : null}
                </div>
                <DescriptionList columns={2} compact items={[
                    { label: "Person", value: person.name || "Hidden" }, { label: "About", value: row.about || "—" }, { label: "Email", value: person.email ?? "—" }, { label: "Phone", value: person.phone ? <PhoneText value={person.phone} /> : "—" },
                    { label: "Interviewer", value: `${row.interviewer.name}${row.interviewer.hasLeft ? " (no longer active)" : ""}` }, { label: "Length", value: `${Math.round((Date.parse(row.endsAt) - Date.parse(row.startsAt)) / 60_000)} minutes` },
                    { label: "Meeting link", value: row.meetingUrl ? <a className="break-all text-primary hover:underline" href={row.meetingUrl} target="_blank" rel="noopener noreferrer">{row.meetingUrl}</a> : <span className="text-status-warning-foreground">None yet</span> },
                    ...(row.status === "CANCELLED" ? [{ label: "Cancelled by", value: row.endedBy === "PERSON" ? "The person" : row.endedBy === "STAFF" ? "The team" : `The ${row.word} is over` }] : []),
                ]} />
                {row.note ? <p className="whitespace-pre-line rounded-lg border bg-muted/40 px-3 py-2 text-sm"><b className="font-semibold">{row.status === "CANCELLED" ? "Reason" : "Note"}:</b> {row.note}</p> : null}
            </div>
            {doing === "CHANGE" ? <TimeWindow submissionId={row.submissionId} now={row} onClose={() => setDoing(null)} onSaved={saved} /> : null}
            {doing && doing !== "CHANGE" ? <EndWindow what={doing} row={row} onClose={() => setDoing(null)} onSaved={saved} /> : null}
        </StandardDialog>
    );
}

const END = {
    CANCEL: { title: "Cancel this interview?", subtitle: "The person gets a message. They can choose another time while their stage allows it.", save: "Cancel the interview", label: "Reason", help: "The person reads these words. Leave it empty to give none.", done: "Interview cancelled" },
    DONE: { title: "The interview was held", subtitle: "The person sees that it took place.", save: "Save", label: "Note", help: "Only your team sees it.", done: "Saved" },
    MISSED: { title: "They weren't there", subtitle: "The person sees that the interview was missed.", save: "Save", label: "Note", help: "Only your team sees it.", done: "Saved" },
} as const;
function EndWindow({ what, row, onClose, onSaved }: { what: keyof typeof END; row: StaffInterview; onClose: () => void; onSaved: () => unknown }) {
    const [note, setNote] = useState(""), [again, setAgain] = useState(false), words = END[what];
    return (
        <FormWindow title={words.title} subtitle={words.subtitle} saveLabel={words.save} dirty={!!note.trim() || again} onClose={onClose}
            save={async () => { await interviewsApi.change(row.id, { do: what, ...(what === "CANCEL" ? { reason: note } : { note: note.trim() || null }), ...(what === "MISSED" ? { mayRebook: again } : {}) }); toast.success(words.done); await onSaved(); }}>
            {(errors) => <>
                {what === "MISSED" ? <SwitchRow id="interview-again" label="They may choose another time" checked={again} onChange={setAgain} /> : null}
                <FormField id="interview-note" label={words.label} error={errors.note ?? errors.reason} help={words.help}><Textarea rows={3} maxLength={what === "CANCEL" ? 600 : 4000} value={note} onChange={(event) => setNote(event.target.value)} /></FormField>
            </>}
        </FormWindow>
    );
}

const KEEP = "keep", OWN = "own";
/** A time for somebody: out of the free ones, or any other. With `now` it changes that interview. */
export function TimeWindow({ submissionId, now, onClose, onSaved }: { submissionId: string; now: StaffInterview | null; onClose: () => void; onSaved: () => unknown }) {
    const answer = useAnswer<TimesAnswer>(timesPath(submissionId)), data = answer.data;
    if (!data) return <StandardDialog open onClose={onClose} title={now ? "Change the interview" : "Book an interview"} maxWidth="xs" actions={<Button variant="outline" onClick={onClose}>Cancel</Button>}>{answer.error ? <LoadFailed answer={answer} /> : <TableSkeleton rows={3} columns={1} hasToolbar={false} />}</StandardDialog>;
    return <TimeForm data={data} submissionId={submissionId} now={now} onClose={onClose} onSaved={onSaved} />;
}
function TimeForm({ data, submissionId, now, onClose, onSaved }: { data: TimesAnswer; submissionId: string; now: StaffInterview | null; onClose: () => void; onSaved: () => unknown }) {
    const length = now ? Math.round((Date.parse(now.endsAt) - Date.parse(now.startsAt)) / 60_000) : data.minutes, people = now && !data.interviewers.some((person) => person.id === now.interviewer.id) ? [now.interviewer, ...data.interviewers] : data.interviewers;
    const [first] = useState({ interviewerId: now?.interviewer.id ?? (people.length === 1 ? people[0].id : ""), day: now ? KEEP : "", time: "", own: now ? formatWorkspaceDateTimeInput(now.startsAt) : "", minutes: String(length), link: now?.meetingUrl ?? "" }), [values, setValues] = useState(first);
    const set = (change: Partial<typeof first>) => setValues((old) => ({ ...old, ...change })), other = !!now && values.interviewerId !== now.interviewer.id;
    const zone = getDisplaySettings().timezone;
    const days = useMemo(() => { const all = new Map<string, string[]>(); for (const slot of data.slots) if (slot.userIds.includes(values.interviewerId)) { const day = dayOf(new Date(slot.startsAt), zone); all.set(day, [...(all.get(day) ?? []), slot.startsAt]); } return all; }, [data.slots, values.interviewerId, zone]);
    const times = days.get(values.day) ?? [], isOwn = values.day === OWN, isPicked = days.has(values.day);
    const save = async () => {
        const startsAt = values.day === KEEP ? now!.startsAt : isOwn ? workspaceDateTimeInputToIso(values.own) : times.includes(values.time) ? values.time : null, minutes = isOwn ? typedNumber(values.minutes) : length;
        const wrong = { ...(values.interviewerId ? {} : { interviewerId: "Choose an interviewer" }), ...(startsAt ? {} : isPicked ? { startsAt: "Choose a time" } : isOwn ? { startsAt: "Choose a day and time" } : { day: "Choose a day" }), ...(minutes && minutes >= 5 && minutes <= 240 ? {} : { minutes: "5 to 240 minutes" }) };
        if (Object.keys(wrong).length) refuse("Check the marked fields.", wrong);
        const link = values.link.trim() || null;
        if (now) await interviewsApi.change(now.id, { do: "CHANGE", interviewerId: values.interviewerId, ...(values.day === KEEP ? {} : { startsAt, minutes }), ...(other ? (link ? { meetingUrl: link } : {}) : link !== (now.meetingUrl ?? null) ? { meetingUrl: link } : {}) });
        else await interviewsApi.book(submissionId, { interviewerId: values.interviewerId, startsAt, minutes, ...(link ? { meetingUrl: link } : {}) });
        toast.success(now ? "Interview changed" : "Interview booked");
        await onSaved();
    };
    return (
        <FormWindow title={now ? "Change the interview" : "Book an interview"} subtitle={`The person and the interviewer get a message. ${zoneLabel(zone)}.`} saveLabel={now ? "Save" : "Book it"} dirty={JSON.stringify(values) !== JSON.stringify(first)} onClose={onClose} save={save}>
            {(errors) => <>
                {people.length ? null : <p className="rounded-md bg-status-warning px-2.5 py-1.5 text-xs text-status-warning-foreground">This portal has no interviewers yet. Add them on the portal&apos;s Interviews tab.</p>}
                <SelectField id="interview-who" label="Interviewer" required value={values.interviewerId || undefined} onValueChange={(interviewerId) => set({ interviewerId, time: "", ...(isPicked ? { day: "" } : {}), ...(now && values.link === first.link && interviewerId !== now.interviewer.id ? { link: "" } : now && !values.link && interviewerId === now.interviewer.id ? { link: first.link } : {}) })} placeholder="Choose an interviewer" error={errors.interviewerId}>{people.map((person) => <SelectItem key={person.id} value={person.id}>{person.name}</SelectItem>)}</SelectField>
                <div className="grid gap-3 sm:grid-cols-2">
                    <SelectField id="interview-day" label="Day" required value={values.day || undefined} onValueChange={(day) => set({ day, time: "" })} placeholder="Choose a day" error={errors.day} help={values.interviewerId && !days.size ? "They have no free times." : undefined}>
                        {now ? <SelectItem value={KEEP}>As it is</SelectItem> : null}{[...days.keys()].map((day) => <SelectItem key={day} value={day}>{dayText(day)}</SelectItem>)}<SelectItem value={OWN}>Another time</SelectItem>
                    </SelectField>
                    {isPicked ? <SelectField id="interview-time" label="Time" required value={values.time || undefined} onValueChange={(time) => set({ time })} placeholder="Choose a time" error={errors.startsAt}>{times.map((time) => <SelectItem key={time} value={time}>{clockText(Date.parse(time), zone)}</SelectItem>)}</SelectField> : null}
                    {isOwn ? <FormField id="interview-minutes" label="Minutes" required error={errors.minutes}><Input inputMode="numeric" maxLength={3} value={values.minutes} onChange={(event) => set({ minutes: event.target.value })} /></FormField> : null}
                </div>
                {isOwn ? <FormField id="interview-own" label="Day and time" required error={errors.startsAt} help="It doesn't have to be one of their set times. Two interviews at once aren't possible."><Input type="datetime-local" value={values.own} onChange={(event) => set({ own: event.target.value })} /></FormField> : null}
                <FormField id="interview-link" label="Meeting link" error={errors.meetingUrl} help={now && !other ? "Empty: the person is told that it follows." : "Empty: the interviewer's own link."}><Input type="url" inputMode="url" placeholder="https://" maxLength={1000} value={values.link} onChange={(event) => set({ link: event.target.value })} /></FormField>
            </>}
        </FormWindow>
    );
}
