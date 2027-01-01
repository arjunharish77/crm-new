"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { FormField } from "@/components/common/form-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { CODE_NEEDED, CODE_NOT_NEEDED, FORM_CODE_FIELD, type CodeWay } from "@/lib/forms/code-protocol";

// The code a public form asks for before it takes an entry (lib/server/form-codes.ts): always, or by itself in a flood of
// entries. The browser's half of it stays in memory and goes along with the entry: no cookie, so an embedded form works
// too. The form itself stays behind this step with everything that was typed.

export type NeedsCode = { /** The entry as it was going to be sent. */ payload: Record<string, unknown>; ways: CodeWay[]; sent: CodeWay | null; challenge: string };
type Refusal = { message?: string; body?: { code?: string; ways?: CodeWay[]; fieldErrors?: Record<string, string> } };
const said = (error: unknown) => (error as Refusal)?.message || "Something went wrong. Try again.";
const codeOf = (error: unknown) => (error as Refusal)?.body?.code;
const BY = { EMAIL: "email", SMS: "SMS", WHATSAPP: "WhatsApp" } as const;
const WAIT_SECONDS = 30;

const sendCode = (slug: string, payload: NeedsCode["payload"], { way }: CodeWay) => apiFetch<{ challenge: string }>(`/public/forms/${slug}/code`, { method: "POST", body: JSON.stringify({ way, answers: payload }) });
/** What an entry that was refused needs: null when it wasn't about a code. With one way to send it, the code is asked for at once. */
export async function codeNeededBy(error: unknown, slug: string, payload: NeedsCode["payload"]): Promise<NeedsCode | null> {
    const ways = codeOf(error) === CODE_NEEDED ? (error as Refusal).body?.ways ?? [] : [];
    if (!ways.length) return null;
    return ways.length > 1 ? { payload, ways, sent: null, challenge: "" } : { payload, ways, sent: ways[0], challenge: (await sendCode(slug, payload, ways[0])).challenge };
}

export function FormCodeStep({ slug, need, theme, onNeed, onSend, onBack }: {
    slug: string; need: NeedsCode; theme: string; onNeed: (need: NeedsCode) => void;
    /** Sends the entry; its refusal comes back here. */ onSend: (payload: Record<string, unknown>) => Promise<void>;
    /** Back to the form: to type another address, or because something else in it is wrong. */ onBack: (error?: unknown) => void;
}) {
    const heading = useRef<HTMLHeadingElement>(null), input = useRef<HTMLInputElement>(null);
    const [code, setCode] = useState(""), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), [news, setNews] = useState(""), [wait, setWait] = useState(WAIT_SECONDS);
    const { sent } = need, hasCode = !!sent;
    useEffect(() => { (hasCode ? input : heading).current?.focus(); }, [hasCode]);
    useEffect(() => { if (!hasCode || wait <= 0) return; const timer = window.setTimeout(() => setWait(wait - 1), 1000); return () => window.clearTimeout(timer); }, [hasCode, wait]);

    async function finish(typed: string | null) {
        try { await onSend(typed === null ? need.payload : { ...need.payload, [FORM_CODE_FIELD]: { challenge: need.challenge, code: typed } }); }
        catch (error) {
            if (Object.keys((error as Refusal)?.body?.fieldErrors ?? {}).some((field) => field !== "code")) { onBack(error); return; }
            throw error;
        }
    }
    const run = async (work: () => Promise<void>) => {
        if (busy) return;
        setBusy(true); setProblem(null); setNews("");
        try { await work(); } catch (error) { setProblem(said(error)); setCode(""); input.current?.focus(); } finally { setBusy(false); }
    };
    const ask = (way: CodeWay, isAgain: boolean) => run(async () => {
        try { const { challenge } = await sendCode(slug, need.payload, way); onNeed({ ...need, sent: way, challenge }); setCode(""); setWait(WAIT_SECONDS); if (isAgain) { setNews("We sent a new code."); input.current?.focus(); } }
        // The flood is over: it goes through without one.
        catch (error) { if (codeOf(error) !== CODE_NOT_NEEDED) throw error; await finish(null); }
    });
    const submit = (event: FormEvent) => { event.preventDefault(); if (code.length === 6) void run(() => finish(code)); };

    return (
        <form onSubmit={submit} noValidate className={`space-y-4 form-theme-${theme}`}>
            <h2 ref={heading} tabIndex={-1} className="text-base font-semibold text-foreground focus:outline-none">{sent ? "Enter your code" : "We send you a code first"}</h2>
            {sent ? (
                <>
                    <p className="text-sm text-foreground">We sent six numbers to <b className="font-medium [overflow-wrap:anywhere]">{sent.to}</b> by {BY[sent.way]}. They work for 10 minutes. Nothing there after a minute? {sent.way === "EMAIL" ? "Look in your spam folder, and check the address." : "Check the number."}</p>
                    <FormField id="form-code" label="Code" required error={problem ?? undefined}>
                        <Input ref={input} inputMode="numeric" autoComplete="one-time-code" maxLength={11} className="w-40 text-center text-lg tracking-widest" value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} />
                    </FormField>
                    <Button type="submit" className="h-auto min-h-10 w-full whitespace-normal py-3 text-base font-semibold" isLoading={busy} disabled={code.length !== 6}>Confirm and send</Button>
                    <div className="flex flex-wrap justify-between gap-x-4 gap-y-2">
                        <Button type="button" variant="link" className="h-auto min-h-8 p-0 max-md:px-0" disabled={busy} onClick={() => onBack()}>{sent.way === "EMAIL" ? "Use another address" : "Use another number"}</Button>
                        <Button type="button" variant="link" className="h-auto min-h-8 p-0 max-md:px-0" disabled={busy || wait > 0} onClick={() => void ask(sent, true)}>{wait > 0 ? `Send a new code in ${wait} seconds` : "Send a new code"}</Button>
                    </div>
                    <p role="status" className="sr-only">{news}</p>
                </>
            ) : (
                <>
                    <p className="text-sm text-foreground">It shows us that the email address or phone number is yours. Where should we send it?</p>
                    {problem ? <p role="alert" className="text-sm text-destructive">{problem}</p> : null}
                    <div className="space-y-2">{need.ways.map((way) => <Button key={way.way} type="button" variant="outline" className="h-auto min-h-10 w-full whitespace-normal py-2 [overflow-wrap:anywhere] max-md:h-auto max-md:px-3" disabled={busy} onClick={() => void ask(way, false)}>By {BY[way.way]} to {way.to}</Button>)}</div>
                    <Button type="button" variant="link" className="h-auto min-h-8 p-0 max-md:px-0" disabled={busy} onClick={() => onBack()}>Back to my answers</Button>
                </>
            )}
        </form>
    );
}
