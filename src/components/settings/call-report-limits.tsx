"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { CALL_REPORT_LIMITS, type ReportWorkingHours } from "@/lib/call-report-settings";
import { openInbuiltReports } from "@/lib/report-catalog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { Section } from "@/components/common/section";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/providers/auth-provider";

// The limits the call, counsellor and first-response reports use (owner decisions, 23 Dec 2026):
// working days without contact per open lead stage, when a first response or a promised callback is late,
// how long a good conversation lasts, how long a campaign message counts, and the workspace's working hours for reports, off until someone sets them. Only workspace admins can save them.

type Limits = { goodConversationSeconds: number; firstResponseMinutes: number; callbackMinutes: number; campaignDays: number; workingHours: ReportWorkingHours | null; stages: Array<{ key: string; label: string; days: number; defaultDays: number }> };
type Draft = { hours: string; callback: string; campaign: string; seconds: string; days: Record<string, string>; work: ReportWorkingHours };

const NOT_SET: ReportWorkingHours = { days: [], start: "", end: "" };
const WEEK: Array<[day: number, name: string]> = [[1, "Monday"], [2, "Tuesday"], [3, "Wednesday"], [4, "Thursday"], [5, "Friday"], [6, "Saturday"], [0, "Sunday"]];
const isSet = (work: ReportWorkingHours) => work.days.length > 0 || !!work.start || !!work.end;

const draftOf = (limits: Limits): Draft => ({ hours: String(limits.firstResponseMinutes / 60), callback: String(limits.callbackMinutes), campaign: String(limits.campaignDays), seconds: String(limits.goodConversationSeconds), days: Object.fromEntries(limits.stages.map((stage) => [stage.key, String(stage.days)])), work: limits.workingHours ?? NOT_SET });

/** What is wrong with the draft, by field; empty when it can be saved. */
export function limitProblems(draft: Draft): Record<string, string> {
    const { firstResponseMinutes: response, goodConversationSeconds: good, callbackMinutes: callback, campaignDays: campaign, followUpDays: days } = CALL_REPORT_LIMITS;
    const whole = (text: string, range: { min: number; max: number }) => /^\d+$/.test(text.trim()) && Number(text) >= range.min && Number(text) <= range.max;
    const minutes = draft.hours.trim() === "" ? NaN : Number(draft.hours) * 60;
    const { work } = draft;
    return {
        ...(!isSet(work) ? {} : !work.days.length ? { work: "Choose at least one day, or clear the hours." } : !work.start || !work.end ? { work: "Enter a start and an end, or clear the hours." } : work.start === work.end ? { work: "The start and the end must be different times." } : {}),
        ...(minutes >= response.min && minutes <= response.max && minutes % response.step === 0 ? {} : { hours: "Enter hours from 0.5 to 240, in half hours." }),
        ...(whole(draft.callback, callback) ? {} : { callback: "Enter whole minutes, from 0 to 1,440." }),
        ...(whole(draft.campaign, campaign) ? {} : { campaign: "Enter whole days, from 1 to 365." }),
        ...(whole(draft.seconds, good) ? {} : { seconds: "Enter whole seconds, from 1 to 3,600." }),
        ...Object.fromEntries(Object.entries(draft.days).filter(([, text]) => !whole(text, days)).map(([key]) => [`days:${key}`, `Enter whole days, from ${days.min} to ${days.max}.`])),
    };
}

/** What the server is sent. A stage left on its default is stored as unset, so it follows the default. */
export function limitChanges(draft: Draft, limits: Limits) {
    return {
        firstResponseMinutes: Number(draft.hours) * 60,
        callbackMinutes: Number(draft.callback),
        campaignDays: Number(draft.campaign),
        goodConversationSeconds: Number(draft.seconds),
        workingHours: isSet(draft.work) ? draft.work : null,
        followUpDays: Object.fromEntries(limits.stages.map((stage) => [stage.key, Number(draft.days[stage.key]) === stage.defaultDays ? null : Number(draft.days[stage.key])])),
    };
}

/** `stagesKey` changes when the lead statuses do, so the list of stages is read again. */
export function CallReportLimits({ stagesKey }: { stagesKey?: string }) {
    const { user } = useAuth();
    const hasCampaignReport = openInbuiltReports(user).some((report) => report.value === "campaign_influence");
    const [limits, setLimits] = useState<Limits | null>(null);
    const [draft, setDraft] = useState<Draft | null>(null);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const show = (next: Limits) => { setLimits(next); setDraft(draftOf(next)); };
    const load = useCallback(() => {
        setFailed(false);
        apiFetch<Limits>("/settings/call-reports").then(show).catch(() => setFailed(true));
    }, []);
    useEffect(() => { load(); }, [load, stagesKey]);

    // Opened from a report's link to the working hours, which load after the page does.
    const hoursField = useRef<HTMLFieldSetElement>(null);
    const ready = !!draft;
    useEffect(() => { if (ready && window.location.hash === "#report-working-hours") hoursField.current?.scrollIntoView({ block: "center" }); }, [ready]);

    const setWork = (work: Partial<ReportWorkingHours>) => setDraft((current) => current && { ...current, work: { ...current.work, ...work } });
    const problems = draft ? limitProblems(draft) : {};
    const changed = !!draft && !!limits && JSON.stringify(draft) !== JSON.stringify(draftOf(limits));
    const save = async () => {
        if (!draft || !limits) return;
        setSaving(true);
        try {
            show(await apiFetch<Limits>("/settings/call-reports", { method: "PUT", body: JSON.stringify(limitChanges(draft, limits)) }));
            toast.success("Report settings saved");
        } catch (error: any) {
            toast.error(error?.message || "The report settings couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="min-w-0">
            <p className="mb-3 text-sm text-muted-foreground">Reports use these to decide what is late, missed or reached. A change also changes the figures of past dates.</p>
            {failed ? <ErrorState variant="inline" description="The limits couldn't be loaded." onRetry={load} /> : !draft || !limits ? <Skeleton className="h-64" /> : (
                <form onSubmit={(event) => { event.preventDefault(); if (changed && !Object.keys(problems).length) void save(); }}>
                    <Card className="gap-0 px-4 py-1">
                        <Section layout="split" title="Not followed up after" description="Working days without a call or an outcome, for each open stage. Days off don't count: they come from the owner's team, or from the working hours below.">
                            <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 xl:grid-cols-5">
                                {limits.stages.map((stage) => (
                                    <ShortNumber key={stage.key} id={`follow-up-days-${stage.key}`} label={stage.label} unit="days" error={problems[`days:${stage.key}`]} help={`Usually ${stage.defaultDays}`}
                                        inputMode="numeric" min={1} max={90} step={1} value={draft.days[stage.key] ?? ""} onChange={(event) => setDraft({ ...draft, days: { ...draft.days, [stage.key]: event.target.value } })} />
                                ))}
                            </div>
                        </Section>
                        <Section layout="split" title="Late, missed and reached" description="Response times count in the owner's team's working hours, or in the hours below when the team has none.">
                            <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 xl:grid-cols-4">
                                <ShortNumber id="first-response-hours" label="First response is late after" unit="hours" error={problems.hours} help="Half hours are allowed."
                                    inputMode="decimal" min={0.5} max={240} step={0.5} value={draft.hours} onChange={(event) => setDraft({ ...draft, hours: event.target.value })} />
                                <ShortNumber id="callback-minutes" label="A promised callback is late after" unit="minutes" error={problems.callback} help="Usually 30; 0 allows no delay. Then it counts as missed."
                                    inputMode="numeric" min={0} max={1440} step={1} value={draft.callback} onChange={(event) => setDraft({ ...draft, callback: event.target.value })} />
                                <ShortNumber id="good-conversation-seconds" label="A good conversation lasts at least" unit="seconds" error={problems.seconds} help="Any answered call with talk time is connected; this marks the longer ones."
                                    inputMode="numeric" min={1} max={3600} step={1} value={draft.seconds} onChange={(event) => setDraft({ ...draft, seconds: event.target.value })} />
                                {hasCampaignReport ? (
                                    <ShortNumber id="campaign-days" label="A campaign message counts for" unit="days" error={problems.campaign} help="Before the opportunity was created. Usually 90."
                                        inputMode="numeric" min={1} max={365} step={1} value={draft.campaign} onChange={(event) => setDraft({ ...draft, campaign: event.target.value })} />
                                ) : null}
                            </div>
                        </Section>
                        <Section layout="split" id="report-working-hours" className="scroll-mt-20" title="Working hours for reports" description="Only for measuring reports: it doesn't change who gets new leads. A team with its own hours uses those.">
                            <fieldset ref={hoursField} className="min-w-0 space-y-3" aria-label="Working hours for reports">
                                <div className="flex flex-wrap gap-x-4 gap-y-2">
                                    {WEEK.map(([day, name]) => (
                                        <label key={day} className="flex items-center gap-2 text-sm">
                                            <Checkbox checked={draft.work.days.includes(day)} onCheckedChange={(checked) => setWork({ days: [...draft.work.days.filter((item) => item !== day), ...(checked === true ? [day] : [])].sort((a, b) => a - b) })} />{name}
                                        </label>
                                    ))}
                                </div>
                                <div className="flex flex-wrap items-end gap-3">
                                    <FormField id="report-hours-start" label="Start"><Input type="time" className="w-32" value={draft.work.start} onChange={(event) => setWork({ start: event.target.value })} /></FormField>
                                    <FormField id="report-hours-end" label="End"><Input type="time" className="w-32" value={draft.work.end} onChange={(event) => setWork({ end: event.target.value })} /></FormField>
                                    {isSet(draft.work) ? <Button type="button" variant="ghost" onClick={() => setWork(NOT_SET)}>Clear hours</Button> : null}
                                </div>
                                {problems.work ? <p role="alert" className="text-xs text-destructive">{problems.work}</p>
                                    : draft.work.start && draft.work.end < draft.work.start && draft.work.end ? <p className="text-xs text-muted-foreground">These hours run past midnight, into the next day.</p>
                                        : <p className="text-xs text-muted-foreground">{limits.workingHours ? "On." : "Off: with no hours set, day and night and every day of the week count for teams without their own hours."}</p>}
                            </fieldset>
                        </Section>
                    </Card>
                    <div className="mt-3 flex gap-2">
                        <Button type="submit" isLoading={saving} disabled={!changed || !!Object.keys(problems).length}>Save report settings</Button>
                        {changed ? <Button type="button" variant="ghost" onClick={() => setDraft(draftOf(limits))}>Undo changes</Button> : null}
                    </div>
                </form>
            )}
        </div>
    );
}

/** A short number box with its unit beside it: the label above, then the error or the help. */
function ShortNumber({ id, label, unit, error, help, ...input }: { id: string; label: string; unit: string; error?: string; help?: string } & React.ComponentProps<typeof Input>) {
    const note = error ? `${id}-error` : help ? `${id}-help` : undefined;
    return (
        <div className="min-w-0 space-y-1">
            <Label htmlFor={id} className="leading-4">{label}</Label>
            <div className="flex items-center gap-2">
                <Input id={id} type="number" className="w-24" aria-invalid={error ? true : undefined} aria-describedby={note} {...input} />
                <span className="text-sm text-muted-foreground">{unit}</span>
            </div>
            {error ? <p id={note} className="text-xs text-destructive">{error}</p> : help ? <p id={note} className="text-xs text-muted-foreground">{help}</p> : null}
        </div>
    );
}
