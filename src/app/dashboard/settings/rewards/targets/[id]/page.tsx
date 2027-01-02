"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "next/navigation";
import { BarChart3, Copy, Upload } from "lucide-react";
import { toast } from "sonner";
import { HoverLink } from "@/components/common/hover-link";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { PageTabs, SegmentedControl, usePageTab } from "@/components/common/page-tabs";
import { SaveBar } from "@/components/common/save-bar";
import { TableSkeleton } from "@/components/common/skeletons";
import { PageHeader } from "@/components/layout/page-header";
import { ImportNumbersDialog } from "@/components/targets/import-numbers-dialog";
import { cellsOf, changesOf, savedCell, typedNumber, type CellKey, type NumberDraft } from "@/components/targets/number-draft";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import type { NumbersView } from "@/lib/server/targets/store";
import { formatTargetValue } from "@/lib/target-words";
import type { TargetPeriodType } from "@/lib/targets";

type Tab = "people" | "teams";
const TABS = [{ value: "people" as const, label: "People" }, { value: "teams" as const, label: "Teams" }];
const LIST = "/dashboard/settings/rewards/targets";

export default function TargetNumbersPage() {
    const { id } = useParams<{ id: string }>();
    const confirm = useConfirm();
    const [asked, setAsked] = useState<{ period: TargetPeriodType | null; start: string | null }>({ period: null, start: null });
    const [view, setView] = useState<NumbersView | null>(null);
    const [failed, setFailed] = useState<string | null>(null);
    const [draft, setDraft] = useState<NumberDraft>({});
    const [repeats, setRepeats] = useState(true);
    const [wrong, setWrong] = useState<{ key: CellKey; message: string } | null>(null);
    const [saving, setSaving] = useState(false);
    const [copying, setCopying] = useState(false);
    const [importing, setImporting] = useState(false);
    const [search, setSearch] = useState("");
    const [tab, setTab] = usePageTab<Tab>(TABS, "people");

    const load = useCallback(async () => {
        const query = new URLSearchParams();
        if (asked.period) query.set("period", asked.period);
        if (asked.start) query.set("start", asked.start);
        return apiFetch<NumbersView>(`/targets/${id}/numbers${query.size ? `?${query}` : ""}`);
    }, [id, asked]);
    const reload = useCallback(async () => {
        setFailed(null);
        try { setView(await load()); setDraft({}); setWrong(null); } catch (error: any) { setFailed(error?.message || "The numbers couldn't be loaded."); }
    }, [load]);
    useEffect(() => {
        let live = true;
        setFailed(null);
        load().then((data) => { if (live) { setView(data); setDraft({}); setWrong(null); } }, (error) => { if (live) setFailed(error?.message || "The numbers couldn't be loaded."); });
        return () => { live = false; };
    }, [load]);

    const result = useMemo(() => (view ? changesOf(view, draft, repeats) : null), [view, draft, repeats]);
    const dirty = Boolean(result && (result.changes.length || result.problem));
    const saved = useMemo(() => new Map((view ? cellsOf(view) : []).map((item) => [item.key, savedCell(item.cell, item.scope)])), [view]);

    const leave = async (go: () => void) => {
        if (dirty && !(await confirm({ title: "Leave without saving?", description: "The numbers you typed here aren't saved yet.", confirmLabel: "Leave", destructive: true }))) return;
        go();
    };
    const save = async () => {
        if (!result) return;
        if (result.problem) {
            setWrong(result.problem);
            setTab(result.problem.key.startsWith("TEAM") ? "teams" : "people");
            setSearch("");
            return;
        }
        setSaving(true);
        try {
            await apiFetch(`/targets/${id}/numbers`, { method: "PUT", body: JSON.stringify({ numbers: result.changes }) });
            toast.success("Numbers saved");
            await reload();
        } catch (error: any) { toast.error(error?.message || "The numbers couldn't be saved."); } finally { setSaving(false); }
    };
    const copy = async () => {
        if (!view) return;
        setCopying(true);
        try {
            const { saved: count } = await apiFetch<{ saved: number }>(`/targets/${id}/numbers`, { method: "POST", body: JSON.stringify({ periodType: view.periodType, periodStart: view.periodStart }) });
            if (count) toast.success(`${count} ${count === 1 ? "number" : "numbers"} copied from ${view.before}`);
            else toast.info(`${view.before} has no numbers of its own. Numbers that repeat already apply here.`);
            await reload();
        } catch (error: any) { toast.error(error?.message || "The numbers couldn't be copied."); } finally { setCopying(false); }
    };

    if (failed && !view) return <><PageHeader title="Numbers" backHref={LIST} backLabel="Targets" /><ErrorState description={failed} onRetry={reload} /></>;
    if (!view) return <><PageHeader title="Numbers" backHref={LIST} backLabel="Targets" /><TableSkeleton rows={6} columns={4} /></>;

    const word = view.periodType === "WEEK" ? "week" : "month";
    const unit = view.target.unit === "money" ? "amount" : view.target.unit === "minutes" ? "minutes" : "number";
    const teamName = new Map(view.teams.map((team) => [team.id, team.name]));
    const change = (key: CellKey, text: string | null) => { setWrong(null); setDraft((current) => ({ ...current, [key]: text })); };
    const valueOf = (key: CellKey): string | null => { const typed = draft[key]; const was = typed === undefined ? saved.get(key) : typed; return was === undefined ? "" : was; };
    /** What a cell without its own number takes, with what is typed on this page counted in. */
    const amountOf = (key: CellKey): number | null | undefined => { const value = valueOf(key); return value === null ? null : value === "" ? undefined : typedNumber(value); };
    const inherited = (teamId: string | null) => {
        const team = teamId ? amountOf(`TEAM_EACH:${teamId}`) : undefined;
        return team !== undefined ? { amount: team, from: "Team" } : { amount: amountOf("EVERYONE:") ?? null, from: "Everyone" };
    };
    const show = (amount: number | null | undefined) => (amount == null ? "No number" : formatTargetValue(amount, view.target.unit));
    const cell = (key: CellKey, label: string, placeholder: string) => (
        <Input
            inputMode="decimal" className="h-8 w-32 text-right tabular-nums" aria-label={label} aria-invalid={wrong?.key === key || undefined} placeholder={valueOf(key) === null ? "No number" : placeholder}
            value={valueOf(key) ?? ""} disabled={!view.canChange || saving} onChange={(event) => change(key, event.target.value)}
        />
    );
    const menu = (key: CellKey, name: string, back: string, none: string) => (view.canChange ? (
        <RowActionsMenu label={`More for ${name}`} disabled={saving} actions={[
            { key: "back", label: back, disabled: valueOf(key) === "", onSelect: () => change(key, "") },
            { key: "none", label: none, disabled: valueOf(key) === null, onSelect: () => change(key, null) },
        ]} />
    ) : null);
    const wanted = search.trim().toLowerCase();
    const people = view.people.filter((person) => !wanted || person.name.toLowerCase().includes(wanted) || (person.teamId && teamName.get(person.teamId)?.toLowerCase().includes(wanted)));
    const teams = view.teams.filter((team) => !wanted || team.name.toLowerCase().includes(wanted));

    return (
        <div className="min-w-0">
            <PageHeader
                title={view.target.name} description={`The ${unit} each person and team has to reach.`} backHref={LIST} backLabel="Targets"
                secondaryActions={<><Button variant="outline" asChild><HoverLink href={`/dashboard/targets/${id}?period=${view.periodType}&start=${view.periodStart}`}><BarChart3 className="size-4" />Results</HoverLink></Button>
                    {view.canChange ? <Button variant="outline" onClick={() => leave(() => setImporting(true))}><Upload className="size-4" />Import numbers</Button> : null}</>}
                menuItems={view.canChange ? [{ label: `Copy ${view.before}`, icon: <Copy className="size-4" />, disabled: copying, onSelect: () => leave(copy) }] : undefined}
            />
            <div className="mb-3 flex flex-wrap items-center gap-2">
                {view.target.weekly && view.target.monthly ? <SegmentedControl label="Weekly or monthly numbers" options={[{ value: "WEEK", label: "Week" }, { value: "MONTH", label: "Month" }]} value={view.periodType} onChange={(period) => leave(() => setAsked({ period, start: null }))} /> : null}
                <Select value={view.periodStart} onValueChange={(start) => leave(() => setAsked({ period: view.periodType, start }))}>
                    <SelectTrigger className="w-52" aria-label={`Choose a ${word}`}><SelectValue placeholder={view.label} /></SelectTrigger>
                    <SelectContent>{view.periods.map((item) => <SelectItem key={item.start} value={item.start}>{item.label}</SelectItem>)}</SelectContent>
                </Select>
                {view.canChange ? <SegmentedControl label="How long the numbers you type apply" options={[{ value: "on", label: `From this ${word} on` }, { value: "only", label: `Only this ${word}` }]} value={repeats ? "on" : "only"} onChange={(value) => { setRepeats(value === "on"); setWrong(null); }} /> : null}
            </div>
            {view.closedBecause ? <p className="mb-3 rounded-lg border bg-muted/40 px-3 py-2 text-sm">{view.closedBecause === "over" ? `This ${word} is over, so its numbers are final.` : "This target was deleted. Restore it to change its numbers."}</p> : null}
            {wrong ? <p role="alert" className="mb-3 rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{wrong.message}</p> : null}
            <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-3 py-2">
                <Label htmlFor="number-everyone">Everyone</Label>
                <Input id="number-everyone" inputMode="decimal" className="h-8 w-32 text-right tabular-nums" aria-invalid={wrong?.key === "EVERYONE:" || undefined} placeholder="No number" value={valueOf("EVERYONE:") ?? ""} disabled={!view.canChange || saving} onChange={(event) => change("EVERYONE:", event.target.value)} />
                <p className="text-sm text-muted-foreground">Used for each person without a number from their team or of their own. New joiners get it too.</p>
            </div>
            <PageTabs tabs={TABS} value={tab} onChange={setTab} label="People or teams" />
            <div role="tabpanel" aria-labelledby={`tab-${tab}`} className="mt-3 space-y-3">
                <ListToolbar search={{ value: search, onChange: setSearch, placeholder: tab === "people" ? "Search people or teams" : "Search teams" }} />
                {tab === "people" ? (!people.length ? <EmptyState kind={wanted ? "no-match" : "empty"} title={wanted ? "Nobody matches" : "No people yet"} variant="inline" /> : (
                    <div className="overflow-hidden rounded-lg border bg-card">
                        <Table exportName={`${view.target.name} numbers ${view.label}`}>
                            <TableHeader><TableRow><TableHead>Person</TableHead><TableHead className="hidden sm:table-cell">Team</TableHead><TableHead>Number</TableHead><TableHead>Comes from</TableHead><TableHead className="w-0"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                            <TableBody>
                                {people.map((person) => {
                                    const key: CellKey = `PERSON:${person.id}`;
                                    const from = inherited(person.teamId);
                                    const value = valueOf(key);
                                    const kept = draft[key] === undefined && person.from === "PERSON" && person.onlyThis;
                                    return (
                                        <TableRow key={person.id}>
                                            <TableCell className="font-medium whitespace-normal" data-export={person.name}>{person.name}<span className="block text-xs font-normal text-muted-foreground sm:hidden">{(person.teamId && teamName.get(person.teamId)) || "No team"}</span></TableCell>
                                            <TableCell className="hidden sm:table-cell">{(person.teamId && teamName.get(person.teamId)) || <span className="text-muted-foreground">No team</span>}</TableCell>
                                            <TableCell data-export={value === "" ? show(from.amount) : value === null ? "No number" : value}>{cell(key, `Number for ${person.name}`, show(from.amount))}</TableCell>
                                            <TableCell className="text-muted-foreground">{value !== "" ? (kept ? `Own, only this ${word}` : "Own") : from.amount === null ? "Not set" : from.from}</TableCell>
                                            <TableCell className="text-right">{menu(key, person.name, "Use the team's or everyone's", "No number for this person")}</TableCell>
                                        </TableRow>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    </div>
                )) : (!teams.length ? <EmptyState kind={wanted ? "no-match" : "empty"} title={wanted ? "No team matches" : "No teams yet"} variant="inline" /> : (
                    <div className="overflow-hidden rounded-lg border bg-card">
                        <Table exportName={`${view.target.name} team numbers ${view.label}`}>
                            <TableHeader><TableRow><TableHead>Team</TableHead><TableHead>Each person</TableHead><TableHead>Team together</TableHead><TableHead className="w-0"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                            <TableBody>
                                {teams.map((team) => {
                                    const [each, together]: CellKey[] = [`TEAM_EACH:${team.id}`, `TEAM:${team.id}`];
                                    const everyone = show(amountOf("EVERYONE:"));
                                    return (
                                        <TableRow key={team.id}>
                                            <TableCell className="font-medium">{team.name}</TableCell>
                                            <TableCell data-export={valueOf(each) || everyone}>{cell(each, `Number for each person of ${team.name}`, everyone)}</TableCell>
                                            <TableCell data-export={valueOf(together) || show(team.sum)}>
                                                <div className="flex flex-wrap items-center gap-2">{cell(together, `Number for ${team.name} together`, team.sum === null ? "No number" : show(team.sum))}{valueOf(together) === "" && team.sum !== null ? <span className="text-xs text-muted-foreground">Its people added up{dirty ? ", as saved" : ""}</span> : null}</div>
                                            </TableCell>
                                            <TableCell className="text-right">{menu(each, team.name, "Use everyone's number", "No number for its people")}</TableCell>
                                        </TableRow>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    </div>
                ))}
            </div>
            <SaveBar dirty={dirty} saving={saving} onSave={save} onDiscard={() => { setDraft({}); setWrong(null); }} message={repeats ? `Applies from ${view.label} on` : `Applies to ${view.label} only`} saveLabel="Save numbers" />
            {importing ? <ImportNumbersDialog target={{ id: view.target.id, name: view.target.name }} onClose={() => setImporting(false)} onSaved={() => { setImporting(false); void reload(); }} /> : null}
        </div>
    );
}
