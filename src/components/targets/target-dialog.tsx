"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Eye, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { UnsavedGuard, differs } from "@/app/dashboard/settings/components/unsaved-guard";
import { FormField } from "@/components/common/form-field";
import { PageTabs } from "@/components/common/page-tabs";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ChoiceList } from "@/components/targets/choice-list";
import { ConditionsEditor, isComplete } from "@/components/targets/conditions-editor";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { DESIGN_RECORD_LABEL, DESIGN_RECORDS, type DesignCondition, type DesignRecords } from "@/lib/designed-report";
import { formatCount } from "@/lib/display/format";
import type { TargetChoices, TargetField } from "@/lib/server/targets/choices";
import type { TargetPreview } from "@/lib/server/targets/records";
import type { TargetView } from "@/lib/server/targets/store";
import { formatTargetValue } from "@/lib/target-words";
import { periodLabel, periodStart, shiftPeriod, TARGET_METRICS, targetMetric, type TargetCredit, type TargetDefinition, type TargetMetricKey, type TargetPeriodType } from "@/lib/targets";

type Part = "definition" | "periods" | "rewards";
const TABS: Array<{ value: Part; label: string }> = [{ value: "definition", label: "What counts" }, { value: "periods", label: "Weeks and months" }, { value: "rewards", label: "Rewards" }];
const GROUPS = [...new Set(TARGET_METRICS.map((item) => item.group))];
const ANY = "any";

type Step = { key: number; periodType: TargetPeriodType; percent: string; points: string; badgeId: string };
type Draft = {
    name: string; note: string; kind: "READY" | "CUSTOM"; metric: TargetMetricKey; statuses: string[]; stageIds: string[]; opportunityTypeId: string; outcomeIds: string[]; mustStay: boolean; credit: TargetCredit;
    records: DesignRecords; date: string; conditions: DesignCondition[]; of: "count" | "sum"; field: string;
    weekly: boolean; monthly: boolean; startsOn: string; endsOn: string; weeklyRewards: boolean; monthlyRewards: boolean; onLeaderboard: boolean; steps: Step[];
};

function draftOf(target: TargetView | null, today: string): Draft {
    const definition = target?.definition;
    const ready = definition?.kind === "READY" ? definition : null;
    const custom = definition?.kind === "CUSTOM" ? definition : null;
    return {
        name: target?.name ?? "", note: target?.note ?? "", kind: definition?.kind ?? "READY", metric: ready?.metric ?? "LEADS_CONVERTED", statuses: ready?.statuses ?? [], stageIds: ready?.stageIds ?? [], opportunityTypeId: ready?.opportunityTypeId ?? "",
        outcomeIds: ready?.outcomeIds ?? [], mustStay: ready?.mustStay ?? false, credit: definition?.credit ?? "THEN",
        records: custom?.records ?? "lead", date: custom?.date ?? "createdAt", conditions: (custom?.conditions ?? []).flatMap((item) => ("anyOf" in item ? [] : [item])), of: custom?.of ?? "count", field: custom?.field ?? "",
        weekly: target?.weekly ?? false, monthly: target?.monthly ?? true, startsOn: target?.startsOn ?? periodStart(today, "MONTH"), endsOn: target?.endsOn ?? "",
        weeklyRewards: target?.weeklyRewards ?? false, monthlyRewards: target?.monthlyRewards ?? false, onLeaderboard: target?.onLeaderboard ?? false,
        steps: (target?.steps ?? []).map((step, index) => ({ key: index, periodType: step.periodType, percent: String(step.percent), points: String(step.points), badgeId: step.badgeId ?? "" })),
    };
}

export function definitionOf(draft: Draft): TargetDefinition {
    if (draft.kind === "CUSTOM") return { kind: "CUSTOM", records: draft.records, date: draft.date, conditions: draft.conditions, of: draft.of, ...(draft.of === "sum" ? { field: draft.field } : {}), unit: "count", credit: draft.credit };
    const choice = targetMetric(draft.metric)?.choice;
    return {
        kind: "READY", metric: draft.metric, credit: draft.credit, ...(choice === "statuses" ? { statuses: draft.statuses } : {}), ...(choice === "stages" ? { stageIds: draft.stageIds } : {}),
        ...(choice === "opportunityType" && draft.opportunityTypeId ? { opportunityTypeId: draft.opportunityTypeId } : {}), ...(choice === "outcomes" && draft.outcomeIds.length ? { outcomeIds: draft.outcomeIds } : {}),
        ...((choice === "statuses" || choice === "stages") && draft.mustStay ? { mustStay: true } : {}),
    };
}

/** What is missing before the figure can be counted, in words. */
function missing(draft: Draft): string | null {
    if (draft.kind === "CUSTOM") {
        if (draft.conditions.some((item) => !isComplete(item))) return "Fill in every condition, or remove the empty ones.";
        return draft.of === "sum" && !draft.field ? "Choose the number field to add up." : null;
    }
    const choice = targetMetric(draft.metric)?.choice;
    if (choice === "statuses" && !draft.statuses.length) return "Choose at least one status.";
    return choice === "stages" && !draft.stageIds.length ? "Choose at least one stage." : null;
}

export function TargetDialog({ target, onClose, onSaved }: { target: TargetView | null; onClose: () => void; onSaved: (target: TargetView, added: boolean) => void }) {
    const [choices, setChoices] = useState<TargetChoices | null>(null);
    const [failed, setFailed] = useState<string | null>(null);
    useEffect(() => {
        let live = true;
        apiFetch<TargetChoices>("/targets/choices").then((data) => { if (live) setChoices(data); }, (error) => { if (live) setFailed(error?.message || "The choices couldn't be loaded."); });
        return () => { live = false; };
    }, []);
    const title = target ? "Edit target" : "Add target";
    if (!choices) {
        return (
            <StandardDialog open onClose={onClose} title={title} maxWidth="md" actions={<Button variant="outline" onClick={onClose}>Cancel</Button>}>
                {failed ? <p role="alert" className="py-6 text-sm text-destructive">{failed}</p> : <div role="status" className="min-h-[26rem] space-y-3"><span className="sr-only">Loading</span><Skeleton className="h-14" /><Skeleton className="h-8 w-80" /><Skeleton className="h-56" /></div>}
            </StandardDialog>
        );
    }
    return <TargetForm title={title} target={target} choices={choices} onClose={onClose} onSaved={onSaved} />;
}

function TargetForm({ title, target, choices, onClose, onSaved }: { title: string; target: TargetView | null; choices: TargetChoices; onClose: () => void; onSaved: (target: TargetView, added: boolean) => void }) {
    const [opened] = useState(() => draftOf(target, choices.today));
    const [draft, setDraft] = useState(opened);
    const [tab, setTab] = useState<Part>("definition");
    const [problem, setProblem] = useState<{ part: Part | "name" | null; message: string } | null>(null);
    const [saving, setSaving] = useState(false);
    const nameBox = useRef<HTMLInputElement>(null);
    const set = (patch: Partial<Draft>) => { setDraft((current) => ({ ...current, ...patch })); setProblem(null); };

    const say = (part: Part | "name" | null, message: string) => {
        setProblem({ part, message });
        if (part === "name") nameBox.current?.focus(); else if (part) setTab(part);
    };
    const save = async () => {
        if (!draft.name.trim()) return say("name", "Give the target a name.");
        const gap = missing(draft);
        if (gap) return say("definition", gap);
        setSaving(true);
        try {
            const steps = draft.steps.map((step) => ({ periodType: step.periodType, percent: Number(step.percent), points: Number(step.points || 0), badgeId: step.badgeId || null }));
            const body = {
                name: draft.name, note: draft.note, weekly: draft.weekly, monthly: draft.monthly, weeklyRewards: draft.weeklyRewards, monthlyRewards: draft.monthlyRewards, onLeaderboard: draft.onLeaderboard,
                startsOn: draft.startsOn, endsOn: draft.endsOn || null, definition: definitionOf(draft), steps,
            };
            const saved = await apiFetch<TargetView>(target ? `/targets/${target.id}` : "/targets", { method: target ? "PATCH" : "POST", body: JSON.stringify(body) });
            toast.success(target ? "Target saved" : "Target added");
            onSaved(saved, !target);
        } catch (error: any) {
            const part = error?.body?.part;
            say(part === "name" || TABS.some((item) => item.value === part) ? part : null, error?.message || "The target couldn't be saved.");
            setSaving(false);
        }
    };

    return (
        <StandardDialog open onClose={onClose} title={title} maxWidth="md" actions={<Cancel onClose={onClose} saving={saving} onSave={save} label={target ? "Save changes" : "Add target"} />}>
            <UnsavedGuard dirty={differs(draft, opened)} pending={saving} />
            <div className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                    <FormField id="target-name" label="Name" required error={problem?.part === "name" ? problem.message : null}><Input ref={nameBox} maxLength={80} value={draft.name} onChange={(event) => set({ name: event.target.value })} placeholder="Leads converted" /></FormField>
                    <FormField id="target-note" label="Note"><Input maxLength={300} value={draft.note} onChange={(event) => set({ note: event.target.value })} placeholder="People see it under the name" /></FormField>
                </div>
                <PageTabs tabs={TABS} value={tab} onChange={setTab} label="Parts of the target" idPrefix="target-tab" />
                {problem && problem.part !== "name" ? <p role="alert" className="rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{problem.message}</p> : null}
                <div role="tabpanel" aria-labelledby={`target-tab-${tab}`} className="min-h-[21rem]">
                    {tab === "definition" ? <Definition draft={draft} set={set} choices={choices} say={say} waits={Boolean(target)} /> : tab === "periods" ? <Periods draft={draft} set={set} /> : <Rewards draft={draft} set={set} choices={choices} />}
                </div>
            </div>
        </StandardDialog>
    );
}

function Cancel({ onClose, saving, onSave, label }: { onClose: () => void; saving: boolean; onSave: () => void; label: string }) {
    return <><Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button><Button onClick={onSave} isLoading={saving}>{label}</Button></>;
}

type PartProps = { draft: Draft; set: (patch: Partial<Draft>) => void };

function Definition({ draft, set, choices, say, waits }: PartProps & { choices: TargetChoices; say: (part: Part, message: string) => void; waits: boolean }) {
    const info = targetMetric(draft.metric)!;
    const [fields, setFields] = useState<Partial<Record<DesignRecords, TargetField[]>>>({});
    const needed = draft.kind === "CUSTOM" && !fields[draft.records] ? draft.records : null;
    useEffect(() => {
        if (!needed) return;
        let live = true;
        apiFetch<TargetField[]>(`/targets/choices?records=${needed}`).then((list) => { if (live) setFields((current) => ({ ...current, [needed]: list })); }, () => { if (live) setFields((current) => ({ ...current, [needed]: [] })); });
        return () => { live = false; };
    }, [needed]);
    const list = fields[draft.records];
    const numbers = useMemo(() => (list ?? []).filter((field) => field.number), [list]);
    const asksCredit = draft.kind === "READY" ? info.owned : draft.records === "lead" || draft.records === "opportunity" || draft.records === "application";
    return (
        <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_300px]">
            <div className="min-w-0 space-y-3">
                <div className="space-y-1">
                    <Label htmlFor="target-counts">What it counts</Label>
                    <Select value={draft.kind === "CUSTOM" ? "CUSTOM" : draft.metric} onValueChange={(value) => set(value === "CUSTOM" ? { kind: "CUSTOM" } : { kind: "READY", metric: value as TargetMetricKey })}>
                        <SelectTrigger id="target-counts" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            {GROUPS.map((group) => <SelectGroup key={group}><SelectLabel>{group}</SelectLabel>{TARGET_METRICS.filter((item) => item.group === group).map((item) => <SelectItem key={item.key} value={item.key}>{item.label}</SelectItem>)}</SelectGroup>)}
                            <SelectGroup><SelectLabel>Your own</SelectLabel><SelectItem value="CUSTOM">Records with your own conditions</SelectItem></SelectGroup>
                        </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">{draft.kind === "CUSTOM" ? "Counts records you describe, or adds up one of their number fields." : `${info.help}.`}</p>
                </div>
                {draft.kind === "READY" && info.choice ? <Narrow draft={draft} set={set} choices={choices} /> : null}
                {draft.kind === "CUSTOM" ? (
                    <>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1">
                                <Label htmlFor="target-records">Records</Label>
                                <Select value={draft.records} onValueChange={(value) => set({ records: value as DesignRecords, conditions: [], date: "createdAt", of: "count", field: "" })}>
                                    <SelectTrigger id="target-records" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent>{DESIGN_RECORDS.filter((kind) => kind === draft.records || choices.records.includes(kind)).map((kind) => <SelectItem key={kind} value={kind}>{DESIGN_RECORD_LABEL[kind]}</SelectItem>)}</SelectContent>
                                </Select>
                            </div>
                            <div className="space-y-1">
                                <Label htmlFor="target-date">Week or month decided by</Label>
                                <Select value={draft.date} onValueChange={(date) => set({ date })}>
                                    <SelectTrigger id="target-date" className="w-full"><SelectValue placeholder={list ? "Choose a date" : "Loading…"} /></SelectTrigger>
                                    <SelectContent>{(list ?? []).filter((field) => field.date).map((field) => <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>)}</SelectContent>
                                </Select>
                            </div>
                            <div className="space-y-1">
                                <Label htmlFor="target-of">Figure</Label>
                                <Select value={draft.of} onValueChange={(of) => set({ of: of as Draft["of"] })}>
                                    <SelectTrigger id="target-of" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent><SelectItem value="count">How many records</SelectItem><SelectItem value="sum" disabled={!numbers.length}>A number field added up</SelectItem></SelectContent>
                                </Select>
                            </div>
                            {draft.of === "sum" ? (
                                <div className="space-y-1">
                                    <Label htmlFor="target-field">Number field</Label>
                                    <Select value={draft.field} onValueChange={(field) => set({ field })}>
                                        <SelectTrigger id="target-field" className="w-full"><SelectValue placeholder="Choose" /></SelectTrigger>
                                        <SelectContent>{numbers.map((field) => <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>)}</SelectContent>
                                    </Select>
                                </div>
                            ) : null}
                        </div>
                        <fieldset className="space-y-1">
                            <legend className="mb-1 text-sm font-medium">Only records that meet all of these</legend>
                            {list ? <ConditionsEditor fields={list} value={draft.conditions} onChange={(conditions) => set({ conditions })} /> : <Skeleton className="h-8" />}
                        </fieldset>
                    </>
                ) : null}
                {asksCredit ? (
                    <div className="space-y-1">
                        <Label htmlFor="target-credit">When a record changes hands, it counts for</Label>
                        <Select value={draft.credit} onValueChange={(credit) => set({ credit: credit as TargetCredit })}>
                            <SelectTrigger id="target-credit" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent><SelectItem value="THEN">Whoever owned it when it happened</SelectItem><SelectItem value="NOW">Whoever owns it now</SelectItem></SelectContent>
                        </Select>
                    </div>
                ) : <p className="text-xs text-muted-foreground">{draft.kind === "CUSTOM" ? "Counts for the person the record belongs to." : "Counts for the person who did it."}</p>}
                {waits ? <p className="text-xs text-muted-foreground">A change here applies from the next week or month. The running one keeps counting the way it began.</p> : null}
            </div>
            <Preview draft={draft} today={choices.today} say={say} />
        </div>
    );
}

function Narrow({ draft, set, choices }: PartProps & { choices: TargetChoices }) {
    const choice = targetMetric(draft.metric)!.choice;
    const stay = (word: string) => (
        <label className="flex items-start gap-2 text-sm"><Checkbox checked={draft.mustStay} onCheckedChange={(on) => set({ mustStay: on === true })} className="mt-0.5" /><span>Count it only while it stays there<span className="block text-xs text-muted-foreground">Off: once a record has reached the {word}, it counts, also when it moves on.</span></span></label>
    );
    if (choice === "statuses") return <div className="space-y-2"><div className="space-y-1"><Label>Statuses</Label><ChoiceList label="Statuses" placeholder="Choose statuses" options={choices.statuses} value={draft.statuses} onChange={(statuses) => set({ statuses })} /></div>{stay("status")}</div>;
    if (choice === "stages") return <div className="space-y-2"><div className="space-y-1"><Label>Stages</Label><ChoiceList label="Stages" placeholder="Choose stages" options={choices.stages} value={draft.stageIds} onChange={(stageIds) => set({ stageIds })} /></div>{stay("stage")}</div>;
    if (choice === "outcomes") return <div className="space-y-1"><Label>Outcomes</Label><ChoiceList label="Outcomes" placeholder="All outcomes" options={choices.outcomes} value={draft.outcomeIds} onChange={(outcomeIds) => set({ outcomeIds })} /></div>;
    return (
        <div className="space-y-1">
            <Label htmlFor="target-type">Opportunity type</Label>
            <Select value={draft.opportunityTypeId || ANY} onValueChange={(value) => set({ opportunityTypeId: value === ANY ? "" : value })}>
                <SelectTrigger id="target-type" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value={ANY}>All types</SelectItem>{choices.opportunityTypes.map((type) => <SelectItem key={type.id} value={type.id}>{type.label}</SelectItem>)}</SelectContent>
            </Select>
        </div>
    );
}

function Preview({ draft, today, say }: { draft: Draft; today: string; say: (part: Part, message: string) => void }) {
    const type: TargetPeriodType = draft.monthly ? "MONTH" : "WEEK";
    const start = periodStart(today, type);
    const before = shiftPeriod(start, type, -1);
    const [day, setDay] = useState<"now" | "before">("now");
    const [found, setFound] = useState<{ for: string; data: TargetPreview } | null>(null);
    const [busy, setBusy] = useState(false);
    const asked = JSON.stringify([definitionOf(draft), day, type]);
    const look = async () => {
        const gap = missing(draft);
        if (gap) return say("definition", gap);
        setBusy(true);
        try {
            const data = await apiFetch<TargetPreview>("/targets/preview", { method: "POST", body: JSON.stringify({ definition: definitionOf(draft), periodType: type, day: day === "now" ? start : before }) });
            setFound({ for: asked, data });
        } catch (error: any) {
            say("definition", error?.message || "This couldn't be counted.");
        } finally { setBusy(false); }
    };
    const data = found?.for === asked ? found.data : null;
    return (
        <section aria-label="Preview" className="min-w-0 self-start rounded-lg border bg-muted/30 p-3">
            <div className="flex items-center gap-2">
                <Select value={day} onValueChange={(value) => setDay(value as "now" | "before")}>
                    <SelectTrigger className="min-w-0 flex-1" aria-label="Week or month to preview"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="now">{periodLabel(start, type)}</SelectItem><SelectItem value="before">{periodLabel(before, type)}</SelectItem></SelectContent>
                </Select>
                <Button type="button" variant="outline" onClick={look} isLoading={busy}><Eye className="size-4" />Preview</Button>
            </div>
            <div aria-live="polite" className="mt-3 text-sm">
                {!data ? <p className="text-muted-foreground">See what this would count before you save it.</p> : (
                    <div className="space-y-3">
                        <p><span className="text-lg font-semibold tabular-nums">{formatTargetValue(data.value, data.unit)}</span>{data.unit === "count" ? null : <span className="text-muted-foreground"> from {formatCount(data.total)} {data.total === 1 ? "record" : "records"}</span>}</p>
                        {data.people.length ? (
                            <ul className="space-y-0.5">
                                {data.people.slice(0, 5).map((person, index) => <li key={index} className="flex justify-between gap-2"><span className="truncate">{person.name}</span><span className="shrink-0 tabular-nums">{person.text}</span></li>)}
                                {data.people.length + data.others > 5 ? <li className="text-xs text-muted-foreground">and {data.people.length + data.others - 5} more</li> : null}
                            </ul>
                        ) : data.total ? <p className="text-muted-foreground">None of these belong to a person who can have a target.</p> : null}
                        {data.records.length ? <div><p className="text-xs font-medium text-muted-foreground">Newest records</p><ul className="mt-1 space-y-0.5">{data.records.slice(0, 5).map((record) => <li key={`${record.type}:${record.id}`} className="flex justify-between gap-2 text-xs"><span className="truncate">{record.name}</span><span className="shrink-0 text-muted-foreground">{formatWorkspaceDateTime(record.at)}</span></li>)}</ul></div> : null}
                        {day === "before" && draft.kind === "READY" && targetMetric(draft.metric)?.fromHistory ? <p className="text-xs text-muted-foreground">Moves are noted only since targets were added to the CRM, so an earlier month can show fewer.</p> : null}
                    </div>
                )}
            </div>
        </section>
    );
}

function Periods({ draft, set }: PartProps) {
    return (
        <div className="max-w-xl space-y-4">
            <fieldset className="space-y-2">
                <legend className="mb-1 text-sm font-medium">People have a number for</legend>
                <label className="flex items-start gap-2 text-sm"><Checkbox checked={draft.weekly} onCheckedChange={(on) => set({ weekly: on === true })} className="mt-0.5" /><span>Each week<span className="block text-xs text-muted-foreground">Monday to Sunday</span></span></label>
                <label className="flex items-start gap-2 text-sm"><Checkbox checked={draft.monthly} onCheckedChange={(on) => set({ monthly: on === true })} className="mt-0.5" /><span>Each month<span className="block text-xs text-muted-foreground">With both, each has its own numbers and rewards</span></span></label>
            </fieldset>
            <div className="grid gap-3 sm:grid-cols-2">
                <FormField id="target-starts" label="Starts on" required help="The week and month of this day are the first ones, counted whole."><Input type="date" value={draft.startsOn} onChange={(event) => set({ startsOn: event.target.value })} /></FormField>
                <FormField id="target-ends" label="Ends on" help="Empty: it goes on."><Input type="date" value={draft.endsOn} min={draft.startsOn} onChange={(event) => set({ endsOn: event.target.value })} /></FormField>
            </div>
            <p className="text-sm text-muted-foreground">A week or month closes about two hours after it ends. From then on its result doesn&apos;t change.</p>
        </div>
    );
}

const NO_BADGE = "none";
function Rewards({ draft, set, choices }: PartProps & { choices: TargetChoices }) {
    const nextKey = useRef(1000);
    if (!choices.rewards) return <p className="rounded-lg border bg-card p-3 text-sm text-muted-foreground">Points and badges need the Gamification module, which isn&apos;t on in this workspace. The target works without them.</p>;
    const change = (key: number, patch: Partial<Step>) => set({ steps: draft.steps.map((step) => (step.key === key ? { ...step, ...patch } : step)) });
    const part = (type: TargetPeriodType, on: boolean, turn: (on: boolean) => void) => {
        const steps = draft.steps.filter((step) => step.periodType === type);
        const word = type === "WEEK" ? "week" : "month";
        const add = (percent: string) => ({ key: nextKey.current++, periodType: type, percent, points: "", badgeId: "" });
        return (
            <fieldset key={type} className="space-y-2">
                <label className="flex items-center gap-2 text-sm font-medium"><Checkbox checked={on} onCheckedChange={(value) => { turn(value === true); if (value === true && !steps.length) set({ steps: [...draft.steps, add("100")] }); }} />Give rewards for the {word}</label>
                {on ? (
                    <div className="space-y-2 pl-6">
                        {steps.map((step, index) => (
                            <div key={step.key} className="flex flex-wrap items-center gap-2 text-sm">
                                <span>At</span>
                                <Input type="number" min={1} max={1000} step={1} className="w-20" aria-label={`${word} step ${index + 1}: share reached in percent`} value={step.percent} onChange={(event) => change(step.key, { percent: event.target.value })} />
                                <span>% give</span>
                                <Input type="number" min={0} step={1} className="w-24" aria-label={`${word} step ${index + 1}: points`} value={step.points} onChange={(event) => change(step.key, { points: event.target.value })} placeholder="0" />
                                <span>points{choices.badges.length ? " and" : ""}</span>
                                {choices.badges.length ? (
                                    <Select value={step.badgeId || NO_BADGE} onValueChange={(value) => change(step.key, { badgeId: value === NO_BADGE ? "" : value })}>
                                        <SelectTrigger className="w-44" aria-label={`${word} step ${index + 1}: badge`}><SelectValue /></SelectTrigger>
                                        <SelectContent><SelectItem value={NO_BADGE}>no badge</SelectItem>{choices.badges.map((badge) => <SelectItem key={badge.id} value={badge.id}>{badge.label}</SelectItem>)}</SelectContent>
                                    </Select>
                                ) : null}
                                <IconButton label={`Remove ${word} step ${index + 1}`} onClick={() => set({ steps: draft.steps.filter((item) => item.key !== step.key) })}><Trash2 className="size-4" /></IconButton>
                            </div>
                        ))}
                        <Button type="button" size="sm" variant="outline" onClick={() => set({ steps: [...draft.steps, add(steps.length ? String(Math.max(...steps.map((step) => Number(step.percent) || 0)) + 20) : "100")] })}><Plus className="size-4" />Add step</Button>
                    </div>
                ) : null}
            </fieldset>
        );
    };
    return (
        <div className="space-y-4">
            {draft.weekly ? part("WEEK", draft.weeklyRewards, (weeklyRewards) => set({ weeklyRewards })) : null}
            {draft.monthly ? part("MONTH", draft.monthlyRewards, (monthlyRewards) => set({ monthlyRewards })) : null}
            {!draft.weekly && !draft.monthly ? <p className="text-sm text-muted-foreground">Choose a weekly or monthly number first.</p> : null}
            <p className="text-sm text-muted-foreground">Each step is given once, as soon as it is reached. If the number drops before the week or month closes, its points are taken back. People can redeem these points only after it has closed.</p>
            <label className="flex items-start gap-2 text-sm"><Checkbox checked={draft.onLeaderboard} onCheckedChange={(on) => set({ onLeaderboard: on === true })} className="mt-0.5" /><span>Show on the leaderboard<span className="block text-xs text-muted-foreground">All staff can then see each person&apos;s share of this target, not the numbers behind it.</span></span></label>
        </div>
    );
}
