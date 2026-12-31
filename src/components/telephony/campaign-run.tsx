"use client";

import { useEffect, useReducer, useRef, useState } from "react";
import { Pause, PhoneCall, Play, SkipForward } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { nextPollDelayMs } from "@/lib/active-call";
import { campaignRecordHref } from "@/lib/call-campaign-link";
import { newRun, runIsOn, runStep, secondsToGo, type PhoneSystem, type RunAnswer, type RunEvent, type RunState } from "@/lib/campaign-dialler";
import { isTerminalCallStatus } from "@/lib/telephony-call-status";
import { useActiveCall } from "@/providers/active-call-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CallScriptPanel } from "@/components/telephony/call-script-panel";
import { CampaignPerson, type CampaignRecord } from "@/components/telephony/campaign-person";
import { LogCallOutcomeDialog } from "@/components/telephony/log-call-outcome-dialog";

// An agent's run through a campaign whose next call starts, or whose next person opens, by itself. The steps are in
// src/lib/campaign-dialler.ts; the server decides at each one (src/lib/server/campaign-dialler.ts). Nothing is kept: leaving
// or reloading the page ends the run.

const NEVER_REPORTED_AFTER = 20_000;
const step = (state: RunState<CampaignRecord>, event: RunEvent<CampaignRecord>) => runStep(state, event);

export function CampaignRun({ campaignId, campaign, onStopped }: {
    campaignId: string;
    campaign: { status: string; dialler: "AUTO" | "PREVIEW"; diallerPause: number; dispositionGroupId: string | null };
    /** The campaign may have changed: the page looks again. */
    onStopped: () => void;
}) {
    const [state, dispatch] = useReducer(step, null, () => newRun<CampaignRecord>());
    const [now, setNow] = useState(() => Date.now());
    const [phone, setPhone] = useState<PhoneSystem | null>(null);
    const [outcomeOpen, setOutcomeOpen] = useState(false);
    // The phone system has said nothing for a while since it began to dial.
    const [quiet, setQuiet] = useState(false);
    const { busy } = useActiveCall();
    const { phase, person, call, ask, run } = state;
    const on = runIsOn(state), callLogId = phase === "ON_CALL" ? call?.callLogId ?? null : null;

    useEffect(() => { apiFetch<{ phone: PhoneSystem }>("/call-campaigns/phone-system").then((data) => setPhone(data?.phone ?? null)).catch(() => undefined); }, []);
    useEffect(() => { dispatch({ type: "BLOCKED", blocked: busy }); }, [busy]);

    // Each question is sent once.
    const sent = useRef(0);
    useEffect(() => {
        if (!ask || !run || sent.current === ask.turn) return;
        const { turn, what } = ask;
        sent.current = turn;
        apiFetch<RunAnswer<CampaignRecord>>(`/call-campaigns/${campaignId}/run`, { method: "POST", body: JSON.stringify({ ...what, run }), ...(what.do === "STOP" ? { keepalive: true } : {}) })
            .then((answer) => dispatch({ type: "ANSWER", turn, now: Date.now(), answer }))
            .catch((error: { status?: number; message?: string }) => {
                const words = error?.message || "The next call couldn't be loaded.";
                if (error?.status === 401 || error?.status === 403) dispatch({ type: "ANSWER", turn, now: Date.now(), answer: { is: "END", words } });
                else dispatch({ type: "NO_ANSWER", turn, now: Date.now(), words });
            });
    }, [ask, run, campaignId]);

    // Leaving the page, by a link or by closing it, ends the run.
    const running = useRef<string | null>(null);
    useEffect(() => { running.current = on ? run : null; });
    useEffect(() => {
        const end = () => {
            if (!running.current) return;
            void apiFetch(`/call-campaigns/${campaignId}/run`, { method: "POST", body: JSON.stringify({ do: "STOP", run: running.current }), keepalive: true }).catch(() => undefined);
            running.current = null;
        };
        const leave = () => { end(); dispatch({ type: "LEFT" }); };
        window.addEventListener("pagehide", leave);
        return () => { window.removeEventListener("pagehide", leave); end(); };
    }, [campaignId]);

    const ticking = phase === "PAUSE" || phase === "WAITING";
    useEffect(() => {
        if (!ticking) return;
        const tick = () => { setNow(Date.now()); dispatch({ type: "TICK", now: Date.now() }); };
        tick();
        const timer = window.setInterval(tick, 500);
        return () => window.clearInterval(timer);
    }, [ticking]);

    useEffect(() => {
        if (!callLogId) return;
        const since = Date.now();
        let timer: number | undefined, over = false;
        setQuiet(false);
        const look = async () => {
            const delay = nextPollDelayMs(Date.now() - since);
            if (delay === null) { dispatch({ type: "CALL_ENDED", status: null, now: Date.now() }); return; }
            const status = await apiFetch<{ status: string }>(`/integrations/telephony/call-logs/${encodeURIComponent(callLogId)}`).then((data) => data?.status ?? null).catch(() => null);
            if (over) return;
            if (isTerminalCallStatus(status)) { dispatch({ type: "CALL_ENDED", status, now: Date.now() }); return; }
            if (status) dispatch({ type: "CALL_STATUS", status });
            setQuiet(Date.now() - since > NEVER_REPORTED_AFTER);
            timer = window.setTimeout(look, delay);
        };
        void look();
        return () => { over = true; window.clearTimeout(timer); };
    }, [callLogId]);

    // The outcome is asked for when the call ends; for a call from the agent's own phone, when they say so.
    useEffect(() => { if (phase === "OUTCOME" && !call?.byHand) setOutcomeOpen(true); }, [phase, call]);
    useEffect(() => { if (!person) setOutcomeOpen(false); }, [person]);
    const wasOn = useRef(false);
    useEffect(() => { if (wasOn.current && !on) onStopped(); wasOn.current = on; });

    const active = campaign.status === "ACTIVE", dials = phone === null || phone === "DIALS", preview = campaign.dialler === "PREVIEW" || !dials;
    const start = () => { setNow(Date.now()); dispatch({ type: "START", run: crypto.randomUUID(), mode: preview ? "PREVIEW" : "AUTO", pause: campaign.diallerPause }); };
    const pauseButton = state.stopping
        ? <span role="status" className="text-sm text-muted-foreground">The calls stop after this one.</span>
        : <Button variant="ghost" onClick={() => dispatch({ type: "PAUSE" })}><Pause className="size-4" />{phase === "ON_CALL" || phase === "OUTCOME" ? "Pause after this call" : "Pause"}</Button>;
    const words = state.words ? <p role="status" className="rounded-lg border bg-muted px-3 py-2 text-sm">{state.words}</p> : null;

    return (
        <>
            {person ? (
                <Card className="gap-3 p-4">
                    <CampaignPerson next={person} href={campaignRecordHref(campaignId, person.member)} newTab />
                    <p role="status" className="text-sm">
                        {phase === "ASKING" ? "One moment…"
                            : phase === "OPEN" ? "Look at the details, then press Call."
                                : phase === "ON_CALL" ? (state.saved ? "The outcome is saved. The next one waits until this call ends." : "On a call. Your phone rings first, then theirs.")
                                    : call?.byHand ? "Call them from your phone, then save the outcome." : "The call is over. Save its outcome to go on."}
                    </p>
                    {words}
                    <div className="flex flex-wrap items-center gap-2">
                        {phase === "OPEN" || (phase === "ASKING" && !call) ? (
                            <>
                                <Button isLoading={phase === "ASKING"} onClick={() => dispatch({ type: "CALL" })}><PhoneCall className="size-4" />Call</Button>
                                <Button variant="outline" disabled={phase === "ASKING"} onClick={() => dispatch({ type: "NEXT" })}><SkipForward className="size-4" />Skip to next</Button>
                            </>
                        ) : null}
                        {(phase === "ON_CALL" && !state.saved) || phase === "OUTCOME" ? <Button variant={phase === "OUTCOME" ? "default" : "outline"} onClick={() => setOutcomeOpen(true)}>Disposition</Button> : null}
                        {phase === "ON_CALL" && call?.canSayOver && quiet && (state.callStatus ?? "dialing") === "dialing" ? <Button variant="outline" disabled={!!ask} onClick={() => dispatch({ type: "SAY_OVER" })}>The call has ended</Button> : null}
                        {phase === "OUTCOME" ? <Button variant="outline" disabled={!!ask} onClick={() => dispatch({ type: "WITHOUT_OUTCOME" })}>Go on without an outcome</Button> : null}
                        {pauseButton}
                    </div>
                </Card>
            ) : (
                <Card className="items-center gap-3 p-4 text-center">
                    {on ? (
                        <>
                            <p className="text-lg font-semibold">
                                {phase === "PAUSE" ? <><span className="sr-only" role="status">The next call starts after a short pause.</span><span aria-hidden>Next call in <span className="tabular-nums">{secondsToGo(state, now)} s</span></span></> : phase === "WAITING" ? "Waiting" : "Getting the next person…"}
                            </p>
                            {words}
                            <div className="flex flex-wrap items-center justify-center gap-2">
                                {phase === "PAUSE" ? <Button onClick={() => dispatch({ type: "CALL_NOW" })}><PhoneCall className="size-4" />Call now</Button> : null}
                                {pauseButton}
                            </div>
                            <p className="text-xs text-muted-foreground">Keep this page open. Leaving it stops the calls.</p>
                        </>
                    ) : (
                        <>
                            {words}
                            <p className="max-w-xl text-sm text-muted-foreground">
                                {preview ? "The next person's details open, and you press Call. One person at a time." : `Your phone rings, then theirs. After you save the outcome, the next call starts ${campaign.diallerPause ? `after ${campaign.diallerPause} seconds` : "at once"}. You can pause at any time.`}
                                {campaign.dialler === "AUTO" && !dials ? (phone === "OFF" ? " The phone system is switched off, so calls don't start by themselves." : " No phone system here can start calls, so they don't start by themselves.") : ""}
                            </p>
                            <Button disabled={!active} onClick={start}><Play className="size-4" />Start calling</Button>
                        </>
                    )}
                </Card>
            )}

            {state.skipped.length ? (
                <ul aria-label="Skipped" className="space-y-1 text-sm text-muted-foreground">
                    {state.skipped.map((one, at) => <li key={`${state.skipped.length - at}-${one.name}`}><span className="font-medium text-foreground">Skipped {one.name ?? "somebody"}.</span> {one.words}</li>)}
                </ul>
            ) : null}

            {person ? <CallScriptPanel recordType={person.member.leadId ? "LEAD" : "OPPORTUNITY"} recordId={(person.member.leadId ?? person.member.opportunityId)!} campaignId={campaignId} /> : null}
            {person && outcomeOpen ? (
                <LogCallOutcomeDialog
                    key={person.member.id}
                    open
                    onClose={() => setOutcomeOpen(false)}
                    leadId={person.member.leadId}
                    opportunityId={person.member.opportunityId}
                    callLogId={call?.callLogId}
                    campaignMemberId={person.member.id}
                    restrictToGroupId={campaign.dispositionGroupId}
                    callStatus={state.callStatus}
                    onLogged={() => dispatch({ type: "OUTCOME_SAVED", now: Date.now() })}
                    onRefused={(message) => dispatch({ type: "OUTCOME_SAVED", now: Date.now(), words: message })}
                />
            ) : null}
        </>
    );
}
