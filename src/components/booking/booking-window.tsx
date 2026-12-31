"use client";

import { useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { PhoneText } from "@/components/common/phone-text";
import { DescriptionList } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { KIND_WORDS, STATUS_WORDS } from "@/lib/booking/settings";
import { minutesText, whenText } from "@/lib/booking/times";
import { FormWindow, refuse, useDoing } from "../portals/payments/shared";
import { send, timesPath, type BookingShown } from "./api";
import { TimeChoice, type Chosen } from "./time-choice";

/** One booking: who, when and how, and what can be done with it. */
export function BookingWindow({ booking: row, zone, onClose, onChanged }: { booking: BookingShown; zone: string; onClose: () => void; onChanged: () => unknown }) {
    const [moving, setMoving] = useState(false), [now] = useState(() => Date.now()), confirm = useConfirm(), { doing, run } = useDoing();
    const state = STATUS_WORDS[row.status], hasBegun = Date.parse(row.startsAt) <= now, isOver = Date.parse(row.endsAt) <= now, isBooked = row.status === "BOOKED", words = KIND_WORDS[row.kind], { person } = row;
    const change = (what: "DONE" | "MISSED" | "CANCEL", said: string) => run(what, () => apiFetch(`/bookings/${encodeURIComponent(row.id)}`, send("POST", { do: what })), said, async () => { await onChanged(); onClose(); });
    const cancel = async () => { if (await confirm({ title: `Cancel this ${words.one}?`, description: person.hasEmail ? "They get an email. The time is free again." : "The time is free again. They have no email address, so tell them yourself.", confirmLabel: "Cancel it", cancelLabel: "Keep it", destructive: true })) await change("CANCEL", "Booking cancelled"); };
    return (
        <StandardDialog open onClose={onClose} title={whenText(new Date(row.startsAt), zone)} subtitle={`${words.name}, ${person.name}`} maxWidth="sm"
            actions={<>{row.leadId ? <Button asChild variant="outline"><Link href={`/dashboard/leads/${encodeURIComponent(row.leadId)}`}>Open the lead</Link></Button> : null}<Button variant="outline" onClick={onClose}>Close window</Button></>}>
            <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                    <div className="flex flex-wrap gap-2">
                        {isBooked && row.meetingUrl && !isOver ? <Button asChild size="sm"><a href={row.meetingUrl} target="_blank" rel="noopener noreferrer">Join</a></Button> : null}
                        {hasBegun && row.status !== "CANCELLED" ? <>{row.status === "DONE" ? null : <Button size="sm" variant="outline" disabled={!!doing} isLoading={doing === "DONE"} onClick={() => void change("DONE", "Saved")}>Done</Button>}{row.status === "MISSED" ? null : <Button size="sm" variant="outline" disabled={!!doing} isLoading={doing === "MISSED"} onClick={() => void change("MISSED", "Saved")}>Didn&apos;t come</Button>}</> : null}
                        {isBooked ? <><Button size="sm" variant="outline" disabled={!!doing} onClick={() => setMoving(true)}>Move</Button>{isOver ? null : <Button size="sm" variant="outline" disabled={!!doing} isLoading={doing === "CANCEL"} onClick={() => void cancel()}>Cancel it</Button>}</> : null}
                    </div>
                </div>
                <DescriptionList columns={2} compact items={[
                    { label: "Person", value: person.name }, { label: "With", value: `${row.host.name}${row.host.hasLeft ? " (no longer active)" : ""}` },
                    { label: "Phone", value: person.phone ? <PhoneText value={person.phone} /> : person.phoneHidden ? "Hidden" : "—" }, { label: "Email", value: person.email ?? (person.hasEmail ? "Hidden" : "—") },
                    { label: "Length", value: minutesText(Math.round((Date.parse(row.endsAt) - Date.parse(row.startsAt)) / 60_000)) }, { label: "Booked by", value: row.bookedBy === "VISITOR" ? "The student" : "The team" },
                    { label: "Booking page", value: row.page ?? "—" }, ...(row.timeZone === zone ? [] : [{ label: "Their time", value: whenText(new Date(row.startsAt), row.timeZone) }]),
                    ...(row.kind === "MEETING" ? [{ label: "Meeting link", value: row.meetingUrl ? <a className="break-all text-primary hover:underline" href={row.meetingUrl} target="_blank" rel="noopener noreferrer">{row.meetingUrl}</a> : "None" }] : []),
                    ...(row.status === "CANCELLED" ? [{ label: "Cancelled by", value: row.endedBy === "VISITOR" ? "The student" : "The team" }] : []),
                ]} />
                {row.note ? <p className="whitespace-pre-line break-words rounded-lg border bg-muted/40 px-3 py-2 text-sm"><b className="font-semibold">Note:</b> {row.note}</p> : null}
            </div>
            {moving ? <MoveWindow row={row} onClose={() => setMoving(false)} onSaved={async () => { await onChanged(); onClose(); }} /> : null}
        </StandardDialog>
    );
}
function MoveWindow({ row, onClose, onSaved }: { row: BookingShown; onClose: () => void; onSaved: () => unknown }) {
    const [first] = useState<Chosen>({ startsAt: null, userId: row.host.id }), [chosen, setChosen] = useState(first);
    const save = async () => {
        if (!chosen.startsAt) refuse("Choose a time.", { startsAt: "Choose a time" });
        await apiFetch(`/bookings/${encodeURIComponent(row.id)}`, send("POST", { do: "MOVE", startsAt: chosen.startsAt, userId: chosen.userId }));
        toast.success("Booking moved");
        await onSaved();
    };
    return <FormWindow title="Move this booking" subtitle={row.person.hasEmail ? "They get an email with the new time." : "They have no email address, so tell them the new time yourself."} saveLabel="Move it" maxWidth="sm" dirty={chosen !== first} onClose={onClose} save={save}>{(errors) => <TimeChoice path={timesPath({ bookingId: row.id })} value={chosen} onChange={setChosen} error={errors.startsAt} />}</FormWindow>;
}
