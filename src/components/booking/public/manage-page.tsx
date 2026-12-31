"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CalendarPlus } from "lucide-react";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { bookingPath, KIND_WORDS } from "@/lib/booking/settings";
import { minutesText, whenText } from "@/lib/booking/times";
import type { ManagedBooking } from "@/lib/server/booking/visitor";
import { TimePicker } from "../time-picker";
import { call, Frame, refusal, Said, type Refusal } from "./shared";

const TITLES: Record<ManagedBooking["status"], string> = { BOOKED: "Your time is booked", CANCELLED: "This is cancelled", DONE: "This took place", MISSED: "This time is over" };

/** One booking, for the person who made it: what, when, how to join, and another time or none. */
export function ManageBooking({ token }: { token: string }) {
    const base = `/api/public/booking/manage/${encodeURIComponent(token)}`;
    const [booking, setBooking] = useState<ManagedBooking | null>(null), [failure, setFailure] = useState<Refusal | null>(null), [doing, setDoing] = useState<"MOVE" | "CANCEL" | null>(null), [times, setTimes] = useState<string[] | null>(null), [time, setTime] = useState<string | null>(null), [busy, setBusy] = useState(false), [said, setSaid] = useState<string | null>(null), [done, setDone] = useState<string | null>(null);
    const load = useCallback(async () => { setFailure(null); try { setBooking(await call<ManagedBooking>(base)); } catch (error) { setFailure(refusal(error)); } }, [base]);
    useEffect(() => { void load(); }, [load]);
    const loadTimes = async () => { setTimes(null); setTime(null); try { setTimes((await call<{ times: string[] }>(`${base}/times`)).times); } catch (error) { setDoing(null); setSaid(refusal(error).message); } };
    const change = async (body: object, words: string) => {
        if (busy) return;
        setBusy(true); setSaid(null);
        try { setBooking(await call<ManagedBooking>(base, body)); setDoing(null); setDone(words); } catch (error) { const wrong = refusal(error); setSaid(wrong.message); if (wrong.code === "TAKEN") void loadTimes(); else if (wrong.code === "LOCKED") { setDoing(null); void load(); } } finally { setBusy(false); }
    };
    if (failure) return <Frame>{failure.status === 404 ? <div className="py-6 text-center"><h1 className="text-xl font-semibold">This link has ended</h1><p className="mt-2 text-sm text-muted-foreground">Look for the newest email about your booking, or ask us.</p></div> : <ErrorState variant="inline" description={failure.message} onRetry={() => void load()} />}</Frame>;
    if (!booking) return <Frame><p role="status" className="py-10 text-center text-sm text-muted-foreground">Loading…</p></Frame>;
    const words = KIND_WORDS[booking.kind], isOn = booking.status === "BOOKED", isAhead = isOn && Date.parse(booking.endsAt) > Date.now(), minutes = Math.round((Date.parse(booking.endsAt) - Date.parse(booking.startsAt)) / 60_000);
    return (
        <Frame branding={booking.branding} workspace={booking.workspace}>
            <header className="space-y-1 text-center">
                <h1 className="text-xl font-semibold tracking-tight">{isOn && !isAhead ? TITLES.MISSED : TITLES[booking.status]}</h1>
                <p className="text-sm">{words.name}{booking.with ? ` with ${booking.with}` : ""}, about {minutesText(minutes)}</p>
                <p className="text-base font-medium">{whenText(new Date(booking.startsAt), booking.timeZone)}</p>
            </header>
            {done ? <p role="status" className="rounded-lg border bg-muted/40 px-3 py-2 text-center text-sm">{done}</p> : null}
            {said ? <Said>{said}</Said> : null}
            {isAhead && !doing ? (
                <div className="space-y-3">
                    <p className="text-center text-sm text-muted-foreground">{booking.kind === "PHONE" ? words.how : booking.meetingUrl ? "Use this link when the time comes." : "We send you the link to join before it begins."}</p>
                    <div className="flex flex-wrap justify-center gap-2">
                        {booking.meetingUrl ? <Button asChild><a href={booking.meetingUrl} target="_blank" rel="noopener noreferrer">Join the meeting</a></Button> : null}
                        <Button asChild variant="outline"><a href={`${base}/calendar`} download><CalendarPlus className="size-4" aria-hidden />Add to calendar</a></Button>
                    </div>
                    {booking.canMove || booking.canCancel ? <div className="flex flex-wrap justify-center gap-2">{booking.canMove ? <Button variant="outline" onClick={() => { setDoing("MOVE"); setSaid(null); setDone(null); void loadTimes(); }}>Choose another time</Button> : null}{booking.canCancel ? <Button variant="outline" onClick={() => { setDoing("CANCEL"); setSaid(null); setDone(null); }}>Cancel it</Button> : null}</div> : null}
                    {booking.why ? <p className="text-center text-xs text-muted-foreground">{booking.why}</p> : null}
                </div>
            ) : null}
            {doing === "MOVE" ? (
                <section className="space-y-4">
                    <h2 className="text-base font-semibold">Choose another time</h2>
                    {times ? <TimePicker times={times} zone={booking.timeZone} value={time} onChange={setTime} /> : <p role="status" className="py-10 text-center text-sm text-muted-foreground">Looking for free times…</p>}
                    <div className="flex flex-wrap justify-end gap-2"><Button variant="outline" disabled={busy} onClick={() => setDoing(null)}>Keep my time</Button><Button disabled={!time} isLoading={busy} onClick={() => void change({ do: "MOVE", startsAt: time }, "Your new time is booked.")}>Book this time</Button></div>
                </section>
            ) : null}
            {doing === "CANCEL" ? (
                <section className="space-y-3 rounded-lg border p-3">
                    <h2 className="text-base font-semibold">Cancel this {words.one}?</h2>
                    <div className="flex flex-wrap justify-end gap-2"><Button variant="outline" disabled={busy} autoFocus onClick={() => setDoing(null)}>Keep it</Button><Button variant="destructive" isLoading={busy} onClick={() => void change({ do: "CANCEL" }, "We have told the person who was going to talk to you.")}>Cancel it</Button></div>
                </section>
            ) : null}
            {!isAhead && booking.page ? <div className="text-center"><Button asChild variant="outline"><Link href={bookingPath(booking.page)}>Book another time</Link></Button></div> : null}
        </Frame>
    );
}
