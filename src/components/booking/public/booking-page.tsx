"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { Textarea } from "@/components/ui/textarea";
import { KIND_WORDS, PROOF_WORDS, type BookingKind, type ProofWay } from "@/lib/booking/settings";
import { minutesText, whenText } from "@/lib/booking/times";
import type { PublicPage } from "@/lib/server/booking/visitor";
import { TimePicker } from "../time-picker";
import { call, Frame, refusal, Said, useZone, ZonePicker, type Refusal } from "./shared";

type Step = "TIME" | "DETAILS" | "CODE";
const NOBODY = { name: "", email: "", phone: "", note: "" };

/** A booking page as a student sees it: a time, who they are, and a code that shows it is really them. */
export function BookingPage({ slug: given }: { slug: string }) {
    const slug = given.toLowerCase(), base = `/api/public/booking/${encodeURIComponent(slug)}`, router = useRouter();
    const [page, setPage] = useState<PublicPage | null>(null), [failure, setFailure] = useState<Refusal | null>(null), [linkEnded, setLinkEnded] = useState(false), opened = useRef<Promise<boolean | null> | null>(null);
    const load = useCallback(async () => {
        // The key of a link we sent goes out of the address bar at once, and into a cookie that no script can read.
        opened.current ??= (async () => {
            const address = new URL(window.location.href), token = address.searchParams.get("k");
            if (!token) return null;
            address.searchParams.delete("k");
            window.history.replaceState(window.history.state, "", `${address.pathname}${address.search}`);
            return call<{ ok: boolean }>(`${base}/link`, { token }).then((answer) => answer.ok, () => false);
        })();
        setLinkEnded((await opened.current) === false);
        setFailure(null);
        try { setPage(await call<PublicPage>(base)); } catch (error) { setFailure(refusal(error)); }
    }, [base]);
    useEffect(() => { void load(); }, [load]);
    if (failure) return <Frame>{failure.status === 404 ? <div className="py-6 text-center"><h1 className="text-xl font-semibold">This page isn&apos;t open</h1><p className="mt-2 text-sm text-muted-foreground">Check the address, or ask whoever gave it to you.</p></div> : <ErrorState variant="inline" description={failure.message} onRetry={() => void load()} />}</Frame>;
    if (!page) return <Frame><p role="status" className="py-10 text-center text-sm text-muted-foreground">Loading…</p></Frame>;
    return <Frame branding={page.branding} workspace={page.workspace}><Booker base={base} page={page} linkEnded={linkEnded && !page.visitor} onBooked={(token) => router.replace(`/book/manage/${token}`)} /></Frame>;
}

function Booker({ base, page, linkEnded, onBooked }: { base: string; page: PublicPage; linkEnded: boolean; onBooked: (token: string) => void }) {
    const { visitor } = page, [kind, setKind] = useState<BookingKind>(page.kinds[0].kind), [zone, setZone] = useZone(), [step, setStep] = useState<Step>("TIME"), [time, setTime] = useState<string | null>(null);
    const [times, setTimes] = useState<{ kind: BookingKind; list: string[] } | null>(null), [values, setValues] = useState(NOBODY), [way, setWay] = useState<ProofWay>(page.prove[0]), [code, setCode] = useState(""), [proven, setProven] = useState<string | null>(null);
    const [busy, setBusy] = useState(false), [said, setSaid] = useState<string | null>(null), [errors, setErrors] = useState<Record<string, string>>({}), [note, setNote] = useState<string | null>(null), heading = useRef<HTMLHeadingElement>(null), asked = useRef(0);
    const minutes = page.kinds.find((entry) => entry.kind === kind)!.minutes, address = way === "EMAIL" ? values.email.trim().toLowerCase() : values.phone.trim(), isProven = !!proven && proven === `${way}:${address}`;

    const loadTimes = useCallback(async () => {
        const turn = ++asked.current;
        try { const answer = await call<{ times: string[] }>(`${base}/times?kind=${kind}`); if (turn === asked.current) setTimes({ kind, list: answer.times }); } catch (error) { if (turn === asked.current) { setTimes({ kind, list: [] }); setSaid(refusal(error).message); } }
    }, [base, kind]);
    useEffect(() => { void loadTimes(); }, [loadTimes]);
    const go = (next: Step) => { setStep(next); requestAnimationFrame(() => heading.current?.focus()); };
    const set = (key: keyof typeof NOBODY) => (event: { target: { value: string } }) => { const { value } = event.target; setValues((old) => ({ ...old, [key]: value })); setErrors(({ [key]: _gone, ...rest }) => rest); };
    const run = async (work: () => Promise<void>) => {
        if (busy) return;
        setBusy(true); setSaid(null); setErrors({}); setNote(null);
        try { await work(); } catch (error) {
            const wrong = refusal(error);
            setSaid(wrong.message); setErrors(wrong.fields);
            // The code was right, only the time is gone: another one needs no new code.
            if (wrong.code === "TAKEN") { if (!visitor) setProven(`${way}:${address}`); setTime(null); go("TIME"); void loadTimes(); } else if (wrong.code === "CODE_ENDED") { setProven(null); setCode(""); } else if (step === "CODE" && !wrong.fields.code && Object.keys(wrong.fields).length) go("DETAILS");
        } finally { setBusy(false); }
    };
    const book = () => run(async () => {
        const who = visitor ? { ...(visitor.needs.phone && values.phone.trim() ? { phone: values.phone } : {}), ...(visitor.needs.email && values.email.trim() ? { email: values.email } : {}) } : { name: values.name, email: values.email, phone: values.phone, ...(code ? { code } : {}) };
        onBooked((await call<{ token: string }>(`${base}/book`, { kind, startsAt: time, timeZone: zone, ...(values.note.trim() ? { note: values.note } : {}), ...who })).token);
    });
    const sendCode = (again = false) => run(async () => {
        const missing = { ...(values.name.trim() ? {} : { name: "Type your name" }), ...(values.email.trim() ? {} : { email: "Type your email address" }), ...(values.phone.trim() ? {} : { phone: "Type your phone number" }) };
        if (Object.keys(missing).length) { setErrors(missing); setSaid("Fill in the marked boxes."); return; }
        await call(`${base}/code`, { channel: way, email: values.email, phone: values.phone });
        setCode(""); if (again) setNote("A new code is on its way."); go("CODE");
    });
    const submit = (event: FormEvent) => { event.preventDefault(); if (step === "CODE" || visitor || isProven) void book(); else void sendCode(); };
    const words = KIND_WORDS[kind], isLoading = times?.kind !== kind;
    return (
        <>
            <header className="space-y-1 text-center">
                <h1 className="text-xl font-semibold tracking-tight">{page.title}</h1>
                {page.person && page.person !== page.title ? <p className="text-sm text-muted-foreground">With {page.person}</p> : null}
                {visitor?.firstName ? <p className="text-sm">Hello {visitor.firstName}</p> : null}
                {page.text ? <p className="whitespace-pre-line text-sm text-muted-foreground">{page.text}</p> : null}
            </header>
            {linkEnded ? <p role="status" className="rounded-lg border bg-muted/40 px-3 py-2 text-sm">Your link has ended. You can still book a time here.</p> : null}
            {said ? <Said>{said}</Said> : null}
            {note ? <p role="status" className="text-sm">{note}</p> : null}
            {step === "TIME" ? (
                <section className="space-y-4">
                    <h2 ref={heading} tabIndex={-1} className="text-base font-semibold focus:outline-none">Choose a time</h2>
                    {page.kinds.length > 1 ? <Segmented label="How" value={kind} onChange={(next) => { setKind(next); setTime(null); setSaid(null); }} options={page.kinds.map((entry) => ({ value: entry.kind, label: KIND_WORDS[entry.kind].name }))} /> : null}
                    <p className="text-sm text-muted-foreground">{words.name}, about {minutesText(minutes)}. {words.how}</p>
                    {isLoading ? <p role="status" className="min-h-48 py-10 text-center text-sm text-muted-foreground">Looking for free times…</p> : <TimePicker times={times.list} zone={zone} value={time} onChange={setTime} empty="There are no free times at the moment. Please look again later." />}
                    <ZonePicker zone={zone} onChange={setZone} />
                    <Button className="w-full" disabled={!time} onClick={() => { setSaid(null); go("DETAILS"); }}>Next</Button>
                </section>
            ) : (
                <form className="space-y-3" onSubmit={submit} noValidate>
                    <h2 ref={heading} tabIndex={-1} className="text-base font-semibold focus:outline-none">{step === "CODE" ? "Enter your code" : visitor ? "Book this time?" : "Your details"}</h2>
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm"><span className="min-w-0">{words.name}: {time ? whenText(new Date(time), zone) : ""}</span><Button type="button" variant="link" className="h-auto p-0" onClick={() => go("TIME")}>Change</Button></div>
                    {step === "CODE" ? (
                        <>
                            <p className="text-sm">We sent six numbers to <b className="break-all font-medium">{way === "EMAIL" ? values.email.trim() : values.phone.trim()}</b> by {PROOF_WORDS[way]}. They work for 10 minutes. Nothing there after a minute? {way === "EMAIL" ? "Look in your spam folder, and check the address." : page.prove.length > 1 ? "Check the number, or change your details and choose another way." : "Check the number."}</p>
                            <FormField id="booking-code" label="Code" required error={errors.code}><Input inputMode="numeric" autoComplete="one-time-code" maxLength={8} className="w-40 text-center text-lg tracking-widest" value={code} onChange={(event) => setCode(event.target.value)} autoFocus /></FormField>
                            <Button type="submit" className="w-full" isLoading={busy} disabled={code.replace(/\D/g, "").length !== 6}>Book it</Button>
                            <div className="flex flex-wrap justify-between gap-2"><Button type="button" variant="link" className="h-auto p-0" disabled={busy} onClick={() => go("DETAILS")}>Change my details</Button><Button type="button" variant="link" className="h-auto p-0" disabled={busy} onClick={() => void sendCode(true)}>Send a new code</Button></div>
                        </>
                    ) : (
                        <>
                            {visitor ? null : <FormField id="booking-name" label="Name" required error={errors.name}><Input autoComplete="name" maxLength={200} value={values.name} onChange={set("name")} /></FormField>}
                            {!visitor || visitor.needs.email ? <FormField id="booking-email" label="Email" required={!visitor} error={errors.email} help="Your confirmation goes here."><Input type="email" autoComplete="email" maxLength={254} value={values.email} onChange={set("email")} /></FormField> : null}
                            {!visitor || visitor.needs.phone ? <FormField id="booking-phone" label="Phone" required={!visitor || kind === "PHONE"} error={errors.phone} help={kind === "PHONE" ? "We call you on this number." : undefined}><Input type="tel" autoComplete="tel" maxLength={40} value={values.phone} onChange={set("phone")} /></FormField> : null}
                            <FormField id="booking-note" label="What is it about?" error={errors.note} help="You can leave this empty."><Textarea rows={2} maxLength={1000} value={values.note} onChange={set("note")} /></FormField>
                            {!visitor && !isProven && page.prove.length > 1 ? <div className="space-y-1"><p className="text-sm font-medium">Send my code by</p><Segmented label="Send my code by" value={way} onChange={setWay} options={page.prove.map((value) => ({ value, label: PROOF_WORDS[value] }))} /></div> : null}
                            <Button type="submit" className="w-full" isLoading={busy}>{visitor || isProven ? "Book it" : "Send me a code"}</Button>
                            {visitor || isProven ? null : <p className="text-center text-xs text-muted-foreground">We send you a code, so that nobody else can book in your name.</p>}
                        </>
                    )}
                </form>
            )}
        </>
    );
}
