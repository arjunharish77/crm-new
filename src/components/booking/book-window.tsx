"use client";

import { useState } from "react";
import { toast } from "sonner";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { SelectItem } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { apiFetch } from "@/lib/api";
import { KIND_WORDS, type BookingKind } from "@/lib/booking/settings";
import { whenText } from "@/lib/booking/times";
import { FormWindow, LoadFailed, refuse, useAnswer } from "../portals/payments/shared";
import { send, timesPath, type ChoicesAnswer } from "./api";
import { TimeChoice, type Chosen } from "./time-choice";

/** "Book for them": a phone call or an online meeting for one lead. The student gets the confirmation by email. */
export function BookWindow({ leadId, opportunityId, onClose, onBooked }: { leadId: string; opportunityId?: string | null; onClose: () => void; onBooked?: () => unknown }) {
    const answer = useAnswer<ChoicesAnswer>(`/bookings/choices?${new URLSearchParams({ leadId })}`), data = answer.data;
    if (data?.pages.length) return <BookForm data={data} leadId={leadId} opportunityId={opportunityId} onClose={onClose} onBooked={onBooked} />;
    return (
        <StandardDialog open onClose={onClose} title="Book a time" maxWidth="sm" actions={<Button variant="outline" onClick={onClose}>Close window</Button>}>
            {answer.error ? <LoadFailed answer={answer} /> : data ? <p className="text-sm">No booking page is on yet. Switch on your own under My account, Booking page, or ask an admin for one for your team.</p> : <p role="status" className="py-8 text-center text-sm text-muted-foreground">Loading…</p>}
        </StandardDialog>
    );
}
function BookForm({ data, leadId, opportunityId, onClose, onBooked }: { data: ChoicesAnswer; leadId: string; opportunityId?: string | null; onClose: () => void; onBooked?: () => unknown }) {
    const [pageId, setPageId] = useState(data.pageId ?? data.pages[0].id), page = data.pages.find((entry) => entry.id === pageId) ?? data.pages[0];
    const [wanted, setKind] = useState<BookingKind>(page.offers[0].kind), kind = page.offers.some((offer) => offer.kind === wanted) ? wanted : page.offers[0].kind;
    const [chosen, setChosen] = useState<Chosen>({ startsAt: null, userId: null }), [note, setNote] = useState("");
    const again = () => setChosen({ startsAt: null, userId: null });
    const save = async () => {
        if (!chosen.startsAt) refuse("Choose a time.", { startsAt: "Choose a time" });
        await apiFetch("/bookings", send("POST", { leadId, ...(opportunityId ? { opportunityId } : {}), pageId: page.id, kind, startsAt: chosen.startsAt, userId: chosen.userId, ...(note.trim() ? { note } : {}) }));
        toast.success(data.hasEmail ? "Booked, and they get an email" : "Booked");
        await onBooked?.();
    };
    return (
        <FormWindow title="Book a time" subtitle={data.hasEmail ? "They get an email with the time and a link to change it." : "They have no email address, so tell them the time yourself."} saveLabel="Book it" maxWidth="sm" dirty={!!chosen.startsAt || !!note.trim()} onClose={onClose} save={save}>
            {(errors) => <>
                {data.coming.length ? <p role="status" className="rounded-lg border bg-muted/40 px-3 py-2 text-sm">Booked already: {data.coming.map((row) => `${KIND_WORDS[row.kind].one}, ${whenText(new Date(row.startsAt), data.zone)}`).join("; ")}</p> : null}
                <div className="flex flex-wrap items-end gap-3">
                    {data.pages.length > 1 ? <SelectField id="booking-page" label="Booking page" className="w-full sm:w-64" value={page.id} error={errors.pageId} onValueChange={(next) => { setPageId(next); again(); }}>{data.pages.map((entry) => <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>)}</SelectField> : null}
                    {page.offers.length > 1 ? <Segmented label="How" value={kind} onChange={(next) => { setKind(next); again(); }} options={page.offers.map((offer) => ({ value: offer.kind, label: KIND_WORDS[offer.kind].name }))} /> : <p className="flex h-8 items-center text-sm">{KIND_WORDS[kind].name}</p>}
                </div>
                {kind === "PHONE" && !data.hasPhone ? <p className="rounded-md bg-status-warning px-2.5 py-1.5 text-xs text-status-warning-foreground">This lead has no phone number. Add one first.</p> : null}
                <TimeChoice key={`${page.id}:${kind}`} path={timesPath({ pageId: page.id, kind })} value={chosen} onChange={setChosen} error={errors.startsAt} />
                <FormField id="booking-note" label="Note" error={errors.note} help="What it is about. It is on the lead's timeline too."><Textarea rows={2} maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} /></FormField>
            </>}
        </FormWindow>
    );
}
