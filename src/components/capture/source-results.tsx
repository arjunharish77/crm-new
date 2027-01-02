"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { Pencil, RotateCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { UnsavedGuard, differs } from "@/app/dashboard/settings/components/unsaved-guard";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { ListToolbar, type QuickFilter } from "@/components/common/list-toolbar";
import { Section } from "@/components/common/section";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { MAX_RESULTS, RESULT_FILTERS, resultKey, type PlanResult, type ResultFilter, type ResultScope, type ResultSettings } from "@/lib/capture/results";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { PlanShown, ResultRow } from "@/lib/server/capture/results";
import { API, send, words, type SourceOptions, type SourceShown } from "./shared";

type Place = { id: string; name: string };
type Change = { isActive?: boolean; consent?: boolean; settings?: ResultSettings; connectionId?: string | null };
const EMPTY: PlanResult = { when: { kind: "STATUS", status: "" }, name: "", action: null, value: { kind: "NONE" } };
const nameOf = (place: Place) => place.name || place.id;

/** What happens in the CRM, in words. */
function occasion({ when }: PlanResult, options: SourceOptions): string {
    if (when.kind === "STATUS") return `Lead status ${options.statuses.find((item) => item.key === when.status)?.label ?? when.status}`;
    const type = options.types.find((item) => item.id === when.typeId);
    if (when.kind === "WON") return type ? `${type.name} won` : "Any opportunity won";
    return `${type?.name ?? "Opportunity"}: ${type?.stages.find((stage) => stage.id === when.stageId)?.name ?? "a stage that was deleted"}`;
}

/** The CRM's own word for it: the name at Meta until somebody writes another. */
function ownWord(when: PlanResult["when"], options: SourceOptions): string {
    if (when.kind === "STATUS") return options.statuses.find((item) => item.key === when.status)?.label ?? "";
    return when.kind === "WON" ? "Won" : options.types.find((item) => item.id === when.typeId)?.stages.find((stage) => stage.id === when.stageId)?.name ?? "";
}

/** The datasets or conversion actions of an ad account. */
function usePlaces(sourceId: string, connectionId: string | null, accountId: string | undefined) {
    const [places, setPlaces] = useState<Place[] | null>(null), [failure, setFailure] = useState<string | null>(null);
    useEffect(() => {
        let left = false;
        setPlaces(null); setFailure(null);
        if (!accountId) return;
        apiFetch<{ places: Place[] }>(`${API}/${sourceId}/results/places?${new URLSearchParams({ account: accountId, ...(connectionId ? { connection: connectionId } : {}) })}`).then((answer) => { if (!left) setPlaces(answer.places); }, (error) => { if (!left) { setPlaces([]); setFailure(words(error, "The list couldn't be loaded.")); } });
        return () => { left = true; };
    }, [sourceId, connectionId, accountId]);
    return { places, failure };
}
function PlaceSelect({ id, label, value, places, onChange, ...rest }: { id?: string; label: string; value: Place | null; places: Place[] | null; onChange: (place: Place) => void }) {
    const all = value && !places?.some((item) => item.id === value.id) ? [value, ...(places ?? [])] : places ?? [];
    return (
        <Select value={value?.id ?? ""} disabled={!all.length} onValueChange={(next) => onChange(all.find((item) => item.id === next)!)}>
            <SelectTrigger id={id} className="w-full" aria-label={label} {...rest}><SelectValue placeholder={places === null ? "Loading…" : places.length ? "Choose" : "Nothing found"} /></SelectTrigger>
            <SelectContent>{all.map((item) => <SelectItem key={item.id} value={item.id}>{nameOf(item)}</SelectItem>)}</SelectContent>
        </Select>
    );
}

/** Which leads did well is told to Meta or Google: what counts, where it goes, and what became of it. */
export function SourceResults({ source, options }: { source: SourceShown; options: SourceOptions }) {
    const confirm = useConfirm(), google = source.kind === "GOOGLE_ADS", there = google ? "Google" : "Meta";
    const [scope, setScope] = useUrlState<ResultScope>("of", "SOURCE", { allowed: ["SOURCE", "OTHERS"] });
    const connections = options.connections.filter((item) => item.kind === source.kind), [picked, setPicked] = useState<string | null>(null);
    const [plan, setPlan] = useState<PlanShown | null>(null), [failed, setFailed] = useState(false), [saving, setSaving] = useState(false), [version, setVersion] = useState(0);
    const [pane, setPane] = useState<"PLACE" | "AGREE" | "TEST" | null>(null), [editing, setEditing] = useState<number | null>(null);
    const path = `${API}/${source.id}/results`, asked = new URLSearchParams({ scope, ...(scope === "OTHERS" && picked ? { connection: picked } : {}) }).toString(), wanted = useRef("");
    const load = useCallback(async () => {
        const mine = wanted.current = asked;
        setFailed(false);
        try { const next = await apiFetch<PlanShown>(`${path}?${mine}`); if (wanted.current === mine) setPlan(next); } catch { if (wanted.current === mine) setFailed(true); }
    }, [path, asked]);
    useEffect(() => { setPlan(null); void load(); }, [load]);

    /** Everything here is saved at once. Null when it worked, else why not. */
    const save = async (change: Change, done: string): Promise<string | null> => {
        if (!plan || saving) return "Wait a moment.";
        setSaving(true);
        try {
            setPlan(await apiFetch<PlanShown>(path, send("PUT", { scope, connectionId: plan.connectionId, isActive: plan.isActive, consent: !!plan.consentAt, settings: plan.settings, version: plan.version, ...change })));
            setVersion((now) => now + 1); toast.success(done);
            return null;
        } catch (error) { return words(error, "That couldn't be saved."); } finally { setSaving(false); }
    };
    const say = async (work: Promise<string | null>) => { const failure = await work; if (failure) toast.error(failure); };
    const toggle = async (on: boolean) => {
        if (on) { if (scope === "OTHERS") setPane("AGREE"); else await say(save({ isActive: true }, "Results are on")); return; }
        if (!(await confirm({ title: "Switch the results off?", description: `${there} isn't told anything more. What waits now isn't sent later${scope === "OTHERS" ? ", and the confirmation that the students agreed is withdrawn" : ""}.`, confirmLabel: "Switch off", destructive: true }))) return;
        await say(save({ isActive: false, consent: false }, "Results are off"));
    };
    const check = async () => {
        const { settings, connectionId } = plan!, actions = [...new Map(settings.results.flatMap((item) => (item.action ? [[item.action.id, item.action] as const] : []))).values()];
        setSaving(true);
        try { for (const action of actions) await apiFetch(`${path}/try`, send("POST", { connectionId, account: settings.account?.id, place: action.id, name: action.name })); toast.success("Google takes the results"); } catch (error) { toast.error(words(error, "Google couldn't be asked.")); } finally { setSaving(false); }
    };
    const remove = async (at: number) => {
        const list = plan!.settings.results;
        if (!(await confirm({ title: "Take this result out?", description: `“${occasion(list[at], options)}” isn't told to ${there} any more.`, confirmLabel: "Take out", destructive: true }))) return;
        await say(save({ settings: { ...plan!.settings, results: list.filter((_, index) => index !== at) } }, "Result taken out"));
    };
    const settings = plan?.settings, place = google ? settings?.account : settings?.dataset, ready = !!place && !!settings?.results.length && (!google || settings.results.every((item) => item.action));
    if (!connections.length) return <EmptyState title={`No ${google ? "Google Ads" : "Meta"} connection yet`} description="Results go out through a connection. Add one under Connections on the Lead sources page." />;
    return (
        <div className="space-y-4">
            <Segmented<ResultScope> label="Which leads" value={scope} onChange={(next) => { setScope(next); setEditing(null); }} options={[{ value: "SOURCE", label: "Leads of this source" }, { value: "OTHERS", label: "Leads that came another way" }]} />
            {failed ? <ErrorState description="The results couldn't be loaded." onRetry={load} /> : !plan || !settings ? <FormSkeleton rows={4} label="Loading the results" /> : (
                <>
                    {plan.lastError ? <p role="status" className="rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{plan.lastError}</p> : null}
                    <Card className="max-w-5xl gap-0 px-4 py-1">
                        <Section layout="split" title={`Tell ${there} which leads did well`} description={scope === "SOURCE" ? `${there} then looks for more people like them. Only the ad's own number of the lead is sent where there is one.` : `Email and phone are sent scrambled, and only of people who agreed. For every source with this connection.`}>
                            <div className="flex items-center gap-3"><Switch id="results-on" checked={plan.isActive} disabled={saving || (!plan.isActive && !ready)} onCheckedChange={(on) => void toggle(on)} /><Label htmlFor="results-on">Send results</Label></div>
                            <p className="text-xs text-muted-foreground">{plan.isActive ? `On since ${formatWorkspaceDateTime(plan.startedAt!)}. Only what happened after that is sent.${plan.consentAt ? ` ${plan.consentBy} confirmed on ${formatWorkspaceDateTime(plan.consentAt)} that the students agreed.` : ""}` : ready ? "Only what happens from then on is sent." : `Choose the ${google ? "ad account" : "dataset"} and add a result first.`}</p>
                        </Section>
                        <Section layout="split" title="Where they go" description={google ? "The ad account whose ads brought the leads." : "The dataset of your ad account in Meta's Events Manager."}>
                            {google && scope === "OTHERS" && connections.length > 1 ? (
                                <FormField id="results-connection" label="Connection"><Select value={plan.connectionId ?? ""} disabled={saving} onValueChange={setPicked}><SelectTrigger className="w-80 max-w-full"><SelectValue placeholder="Choose" /></SelectTrigger><SelectContent>{connections.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectContent></Select></FormField>
                            ) : null}
                            <div className="flex flex-wrap items-center gap-2 text-sm">
                                <span className="min-w-0 truncate">{place ? nameOf(place) : "Not chosen yet"}</span>
                                <Button variant="outline" disabled={saving} onClick={() => setPane("PLACE")}>{place ? "Change" : "Choose"}</Button>
                                {google ? <Button variant="ghost" isLoading={saving} disabled={!ready} onClick={() => void check()}>Check</Button> : <Button variant="ghost" disabled={!place} onClick={() => setPane("TEST")}>Send a test</Button>}
                            </div>
                        </Section>
                        <Section layout="split" title="What counts" description={`Up to ${MAX_RESULTS} results. Each is sent once for a lead.`} actions={<Button variant="outline" disabled={saving || settings.results.length >= MAX_RESULTS || (google && !settings.account)} onClick={() => setEditing(-1)}>Add result</Button>}>
                            {settings.results.length ? (
                                <div className="overflow-hidden rounded-lg border">
                                    <Table>
                                        <TableHeader><TableRow><TableHead>When</TableHead><TableHead>{google ? "Conversion action" : "Name at Meta"}</TableHead><TableHead className="max-md:hidden">Value</TableHead><TableHead className="w-20"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                                        <TableBody>{settings.results.map((item, at) => (
                                            <TableRow key={resultKey(item.when)}>
                                                <TableCell className="whitespace-normal">{occasion(item, options)}</TableCell>
                                                <TableCell className="whitespace-normal">{item.name}</TableCell>
                                                <TableCell className="text-muted-foreground max-md:hidden">{item.value.kind === "FIXED" ? item.value.amount.toLocaleString("en-IN") : item.value.kind === "AMOUNT" ? "The opportunity's amount" : "None"}</TableCell>
                                                <TableCell className="whitespace-nowrap text-right">
                                                    <Button variant="ghost" size="icon" className="size-7 max-md:size-10" disabled={saving} aria-label={`Edit ${occasion(item, options)}`} onClick={() => setEditing(at)}><Pencil className="size-4" aria-hidden /></Button>
                                                    <Button variant="ghost" size="icon" className="size-7 max-md:size-10" disabled={saving} aria-label={`Take out ${occasion(item, options)}`} onClick={() => void remove(at)}><Trash2 className="size-4" aria-hidden /></Button>
                                                </TableCell>
                                            </TableRow>
                                        ))}</TableBody>
                                    </Table>
                                </div>
                            ) : <p className="text-sm text-muted-foreground">Nothing yet. A good start: the stage in which somebody applied, and won.</p>}
                        </Section>
                    </Card>
                    {plan.version ? <ResultList key={asked} path={path} asked={asked} plan={plan} there={there} refresh={version} onChanged={() => void load()} /> : null}
                    {pane === "PLACE" ? <PlaceWindow source={source} google={google} pickConnection={google && scope === "SOURCE"} connections={connections} plan={plan} saving={saving} onClose={() => setPane(null)} onSave={async (change) => { const failure = await save(change, "Saved"); if (!failure) setPane(null); return failure; }} /> : null}
                    {pane === "AGREE" ? <AgreeWindow there={there} saving={saving} onClose={() => setPane(null)} onSave={async () => { const failure = await save({ isActive: true, consent: true }, "Results are on"); if (!failure) setPane(null); return failure; }} /> : null}
                    {pane === "TEST" ? <TestWindow path={path} place={settings.dataset!} name={settings.results[0]?.name ?? "Test"} onClose={() => setPane(null)} /> : null}
                    {editing !== null ? <ResultWindow source={source} google={google} options={options} plan={plan} at={editing} saving={saving} onClose={() => setEditing(null)} onSave={async (item) => { const failure = await save({ settings: { ...settings, results: editing < 0 ? [...settings.results, item] : settings.results.map((one, index) => (index === editing ? item : one)) } }, "Result saved"); if (!failure) setEditing(null); return failure; }} /> : null}
                </>
            )}
        </div>
    );
}

// ---- Windows ----------------------------------------------------------------------------------------------------

function PlaceWindow({ source, google, pickConnection, connections, plan, saving, onClose, onSave }: { source: SourceShown; google: boolean; pickConnection: boolean; connections: SourceOptions["connections"]; plan: PlanShown; saving: boolean; onClose: () => void; onSave: (change: Change) => Promise<string | null> }) {
    const opened = { connectionId: plan.connectionId ?? connections[0]?.id ?? null, account: plan.settings.account, dataset: plan.settings.dataset };
    const [draft, setDraft] = useState(opened), [failure, setFailure] = useState<string | null>(null);
    const accounts = connections.find((item) => item.id === draft.connectionId)?.accounts ?? [], { places, failure: noList } = usePlaces(source.id, draft.connectionId, google ? undefined : draft.account?.id);
    const other = google && !!plan.settings.account && draft.account?.id !== plan.settings.account.id, complete = google ? !!draft.account : /^\d{1,30}$/.test(draft.dataset?.id ?? "");
    const submit = async () => {
        if (!complete) return;
        const results = other ? plan.settings.results.map((item) => ({ ...item, action: null })) : plan.settings.results;
        setFailure(await onSave({ connectionId: draft.connectionId, settings: { ...plan.settings, account: draft.account, dataset: draft.dataset, results }, ...(other && results.length ? { isActive: false, consent: false } : {}) }));
    };
    return (
        <StandardDialog open maxWidth="xs" onClose={onClose} title="Where the results go" actions={<><Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button><Button isLoading={saving} disabled={!complete} onClick={() => void submit()}>Save</Button></>}>
            <UnsavedGuard dirty={differs(draft, opened)} pending={saving} />
            <div className="space-y-3">
                {pickConnection && connections.length > 1 ? <FormField id="place-connection" label="Connection" required><Select value={draft.connectionId ?? ""} onValueChange={(connectionId) => setDraft({ connectionId, account: null, dataset: null })}><SelectTrigger className="w-full"><SelectValue placeholder="Choose" /></SelectTrigger><SelectContent>{connections.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectContent></Select></FormField> : null}
                {accounts.length ? <FormField id="place-account" label="Ad account" required={google}><PlaceSelect label="Ad account" value={draft.account} places={accounts} onChange={(account) => setDraft({ ...draft, account: { id: account.id, name: account.name }, dataset: null })} /></FormField> : google ? <p className="text-sm">This connection opens no ad account. Look at it under Connections.</p> : null}
                {!google && accounts.length && draft.account ? <FormField id="place-dataset" label="Dataset" required error={noList}><PlaceSelect label="Dataset" value={draft.dataset} places={places} onChange={(dataset) => setDraft({ ...draft, dataset })} /></FormField> : null}
                {!google && (!accounts.length || noList) ? <FormField id="place-number" label="Dataset ID" required={!accounts.length} help="In Meta's Events Manager, under the dataset's settings."><Input inputMode="numeric" maxLength={30} value={draft.dataset?.id ?? ""} onChange={(event) => setDraft({ ...draft, dataset: event.target.value.trim() ? { id: event.target.value.trim(), name: "" } : null })} /></FormField> : null}
                {other && plan.settings.results.length ? <p className="text-sm">Each result needs a conversion action of this account. Until then the results are off.</p> : null}
                {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : null}
            </div>
        </StandardDialog>
    );
}

function ResultWindow({ source, google, options, plan, at, saving, onClose, onSave }: { source: SourceShown; google: boolean; options: SourceOptions; plan: PlanShown; at: number; saving: boolean; onClose: () => void; onSave: (item: PlanResult) => Promise<string | null> }) {
    const opened = at < 0 ? EMPTY : plan.settings.results[at], [draft, setDraft] = useState<PlanResult>(opened), [failure, setFailure] = useState<string | null>(null);
    const { when, value } = draft, types = options.types.filter((item) => item.isActive || (when.kind !== "STATUS" && item.id === when.typeId)), type = when.kind === "STAGE" ? options.types.find((item) => item.id === when.typeId) : undefined;
    const { places, failure: noList } = usePlaces(source.id, plan.connectionId, google ? plan.settings.account?.id : undefined);
    const choose = (next: PlanResult["when"]) => setDraft((now) => ({ ...now, when: next, name: google || (now.name && now.name !== ownWord(now.when, options)) ? now.name : ownWord(next, options), value: next.kind === "STATUS" && now.value.kind === "AMOUNT" ? { kind: "NONE" } : now.value }));
    const complete = (when.kind === "STATUS" ? !!when.status : when.kind === "WON" || !!when.stageId) && (google ? !!draft.action : !!draft.name.trim()) && (value.kind !== "FIXED" || value.amount > 0);
    const submit = async () => { if (complete && !saving) setFailure(await onSave({ ...draft, name: google ? draft.action!.name || draft.action!.id : draft.name.trim() })); };
    return (
        <StandardDialog open maxWidth="xs" onClose={onClose} title={at < 0 ? "Add result" : "Edit result"} actions={<><Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button><Button isLoading={saving} disabled={!complete} onClick={() => void submit()}>{at < 0 ? "Add result" : "Save"}</Button></>}>
            <UnsavedGuard dirty={differs(draft, opened)} pending={saving} />
            <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
                <FormField id="result-kind" label="When" required>
                    <Select value={when.kind} onValueChange={(kind) => choose(kind === "WON" ? { kind: "WON", typeId: null } : kind === "STATUS" ? { kind: "STATUS", status: "" } : { kind: "STAGE", typeId: types.length === 1 ? types[0].id : "", stageId: "" })}>
                        <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent><SelectItem value="STATUS">A lead gets a status</SelectItem><SelectItem value="STAGE">An opportunity gets to a stage</SelectItem><SelectItem value="WON">An opportunity is won</SelectItem></SelectContent>
                    </Select>
                </FormField>
                {when.kind === "STATUS" ? <FormField id="result-status" label="Lead status" required><Select value={when.status} onValueChange={(status) => choose({ kind: "STATUS", status })}><SelectTrigger className="w-full"><SelectValue placeholder="Choose" /></SelectTrigger><SelectContent>{options.statuses.map((item) => <SelectItem key={item.key} value={item.key}>{item.label}</SelectItem>)}</SelectContent></Select></FormField> : null}
                {when.kind !== "STATUS" ? <FormField id="result-type" label="Opportunity type" required><Select value={when.typeId ?? (when.kind === "WON" ? "ANY" : "")} onValueChange={(typeId) => choose(when.kind === "WON" ? { kind: "WON", typeId: typeId === "ANY" ? null : typeId } : { kind: "STAGE", typeId, stageId: "" })}><SelectTrigger className="w-full"><SelectValue placeholder="Choose" /></SelectTrigger><SelectContent>{when.kind === "WON" ? <SelectItem value="ANY">All types</SelectItem> : null}{types.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectContent></Select></FormField> : null}
                {when.kind === "STAGE" ? <FormField id="result-stage" label="Stage" required><Select value={when.stageId} disabled={!type} onValueChange={(stageId) => choose({ ...when, stageId })}><SelectTrigger className="w-full"><SelectValue placeholder="Choose" /></SelectTrigger><SelectContent>{(type?.stages ?? []).map((stage) => <SelectItem key={stage.id} value={stage.id}>{stage.name}</SelectItem>)}</SelectContent></Select></FormField> : null}
                {google ? <FormField id="result-action" label="Conversion action" required error={noList} help="From Google Ads: one that takes results from clicks by import."><PlaceSelect label="Conversion action" value={draft.action} places={places} onChange={(action) => setDraft({ ...draft, action })} /></FormField>
                    : <FormField id="result-name" label="Name at Meta" required help="How it is called in the Events Manager."><Input maxLength={100} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></FormField>}
                <FormField id="result-value" label="Value"><Select value={value.kind} onValueChange={(kind) => setDraft({ ...draft, value: kind === "FIXED" ? { kind, amount: 0 } : { kind: kind as "NONE" | "AMOUNT" } })}><SelectTrigger className="w-full"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="NONE">None</SelectItem><SelectItem value="FIXED">A fixed amount</SelectItem>{when.kind !== "STATUS" ? <SelectItem value="AMOUNT">The opportunity&apos;s amount</SelectItem> : null}</SelectContent></Select></FormField>
                {value.kind === "FIXED" ? <FormField id="result-amount" label="Amount" required help="In the workspace's currency."><Input type="number" inputMode="decimal" min={0} step="any" value={value.amount || ""} onChange={(event) => setDraft({ ...draft, value: { kind: "FIXED", amount: Math.max(0, Number(event.target.value) || 0) } })} /></FormField> : null}
                {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : null}
                <button type="submit" hidden aria-hidden tabIndex={-1} />
            </form>
        </StandardDialog>
    );
}

function AgreeWindow({ there, saving, onClose, onSave }: { there: string; saving: boolean; onClose: () => void; onSave: () => Promise<string | null> }) {
    const [agreed, setAgreed] = useState(false), [failure, setFailure] = useState<string | null>(null);
    return (
        <StandardDialog open maxWidth="xs" onClose={onClose} title="Did these students agree?" subtitle="They came from your website, a call or a file, not from an ad's own form." actions={<><Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button><Button isLoading={saving} disabled={!agreed} onClick={() => { void onSave().then(setFailure); }}>Switch on</Button></>}>
            <div className="space-y-3 text-sm">
                <p>{there} gets their email and phone in scrambled form, or the click that brought them, and which result they reached. Whoever is marked as do not contact or withdrew their consent is left out.</p>
                <div className="flex items-start gap-2"><Checkbox id="results-agreed" className="mt-0.5" checked={agreed} onCheckedChange={(next) => setAgreed(next === true)} /><Label htmlFor="results-agreed" className="font-normal leading-5">I confirm that these students agreed to their details being given to {there} to measure ads.</Label></div>
                <p className="text-xs text-muted-foreground">Your name and the time are kept. Switching the results off withdraws this.</p>
                {failure ? <p role="alert" className="text-destructive">{failure}</p> : null}
            </div>
        </StandardDialog>
    );
}

function TestWindow({ path, place, name, onClose }: { path: string; place: Place; name: string; onClose: () => void }) {
    const [code, setCode] = useState(""), [busy, setBusy] = useState(false), [failure, setFailure] = useState<string | null>(null);
    const submit = async () => {
        if (!code.trim() || busy) return;
        setBusy(true); setFailure(null);
        try { await apiFetch(`${path}/try`, send("POST", { place: place.id, name, testCode: code.trim() })); toast.success("Test sent. Meta shows it under Test events."); onClose(); } catch (error) { setFailure(words(error, "The test couldn't be sent.")); } finally { setBusy(false); }
    };
    return (
        <StandardDialog open maxWidth="xs" onClose={onClose} title="Send a test" subtitle="An invented person, never a real one." actions={<><Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button><Button isLoading={busy} disabled={!code.trim()} onClick={() => void submit()}>Send test</Button></>}>
            <form onSubmit={(event) => { event.preventDefault(); void submit(); }}><FormField id="test-code" label="Test code" required error={failure} help="In Meta's Events Manager, open the dataset and then Test events."><Input autoFocus maxLength={60} value={code} onChange={(event) => setCode(event.target.value)} /></FormField></form>
        </StandardDialog>
    );
}

// ---- What became of them ----------------------------------------------------------------------------------------

function badge(row: ResultRow): { tone: "success" | "neutral" | "danger" | "warning"; label: string } {
    if (row.status === "WAITING") return row.attempts ? { tone: "warning", label: "Tried again soon" } : { tone: "neutral", label: "Waiting" };
    return row.status === "SENT" ? { tone: "success", label: "Sent" } : row.status === "LEFT_OUT" ? { tone: "neutral", label: "Left out" } : { tone: "danger", label: row.status === "FAILED" ? "Failed" : "Refused" };
}
function ResultList({ path, asked, plan, there, refresh, onChanged }: { path: string; asked: string; plan: PlanShown; there: string; refresh: number; onChanged: () => void }) {
    const [filter, setFilter] = useUrlState<ResultFilter>("result", "ALL", { allowed: RESULT_FILTERS });
    const [list, setList] = useState<{ rows: ResultRow[]; next: string | null } | null>(null), [failed, setFailed] = useState(false), [busy, setBusy] = useState<string | null>(null), wanted = useRef("");
    const address = useCallback((before?: string) => `${path}/list?${asked}&${new URLSearchParams({ filter, ...(before ? { before } : {}) })}`, [path, asked, filter]);
    const load = useCallback(async () => {
        const mine = wanted.current = address();
        setFailed(false);
        try { const next = await apiFetch<{ rows: ResultRow[]; next: string | null }>(mine); if (wanted.current === mine) setList(next); } catch { if (wanted.current === mine) setFailed(true); }
    }, [address]);
    useEffect(() => { void load(); }, [load, refresh]);
    const more = async () => {
        if (!list?.next) return;
        const mine = wanted.current;
        setBusy("more");
        try { const next = await apiFetch<{ rows: ResultRow[]; next: string | null }>(address(list.next)); if (wanted.current === mine) setList({ rows: [...list.rows, ...next.rows], next: next.next }); } catch (error) { toast.error(words(error, "The rest couldn't be loaded.")); } finally { setBusy(null); }
    };
    const again = async (row: ResultRow | null) => {
        setBusy(row?.id ?? "all");
        try { const { count } = await apiFetch<{ count: number }>(`${path}/again`, send("POST", { scope: plan.scope, connectionId: plan.connectionId, resultId: row?.id ?? null })); toast.success(count === 1 ? "Sent again in the next minute" : `${count.toLocaleString("en-IN")} sent again in the next minutes`); onChanged(); await load(); } catch (error) { toast.error(words(error, "That didn't work. Try again.")); } finally { setBusy(null); }
    };
    const { counts } = plan, quick: QuickFilter<ResultFilter>[] = [{ value: "ALL", label: "All" }, { value: "SENT", label: "Sent", count: counts.sent }, { value: "REFUSED", label: "Refused", count: counts.refused }, { value: "LEFT_OUT", label: "Left out", count: counts.leftOut }, { value: "WAITING", label: "Waiting", count: counts.waiting }];
    return (
        <div className="space-y-3">
            <ListToolbar<ResultFilter> quickFilters={quick} quickFilter={filter} onQuickFilterChange={setFilter} actions={counts.refused && plan.isActive ? <Button variant="outline" isLoading={busy === "all"} onClick={() => void again(null)}>Send refused again</Button> : undefined} />
            {failed ? <ErrorState description="The list couldn't be loaded." onRetry={load} /> : !list ? <TableSkeleton rows={5} columns={4} hasToolbar={false} /> : !list.rows.length ? (
                <EmptyState kind={filter === "ALL" ? "empty" : "no-match"} title={filter === "ALL" ? "Nothing sent yet" : "Nothing here"} description={filter === "ALL" ? `When a lead reaches one of the results, it is listed here with what ${there} said.` : undefined} />
            ) : (
                <Card className="gap-0 overflow-hidden py-0">
                    <Table data-phone-cards>
                        <TableHeader><TableRow><TableHead>Happened</TableHead><TableHead>Lead</TableHead><TableHead>Result</TableHead><TableHead>State</TableHead><TableHead className="w-28"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                        <TableBody autoPage={false}>{list.rows.map((row) => {
                            const now = badge(row);
                            return (
                                <TableRow key={row.id}>
                                    <TableCell data-label="Happened" className="whitespace-nowrap">{formatWorkspaceDateTime(row.happenedAt)}</TableCell>
                                    <TableCell data-label="Lead" className="max-w-56 max-md:max-w-none truncate">{row.leadId ? <HoverLink href={`/dashboard/leads/${row.leadId}`} className="font-medium hover:underline">{row.leadName ?? "Lead"}</HoverLink> : <span className="text-muted-foreground">A lead you can&apos;t open</span>}</TableCell>
                                    <TableCell data-label="Result" className="max-w-64 max-md:max-w-none truncate">{row.eventName}</TableCell>
                                    <TableCell data-label="State" className="whitespace-normal"><div className="min-w-0 max-w-72 max-md:text-right"><StatusBadge tone={now.tone}>{now.label}</StatusBadge>{row.reason ? <span className="mt-0.5 block text-xs text-muted-foreground">{row.reason}</span> : null}</div></TableCell>
                                    <TableCell className="text-right">{plan.isActive && (row.status === "REFUSED" || row.status === "FAILED") ? <Button size="sm" variant="ghost" className="h-7 max-md:h-10" isLoading={busy === row.id} onClick={() => void again(row)}><RotateCw className="size-3.5" aria-hidden />Send again</Button> : null}</TableCell>
                                </TableRow>
                            );
                        })}</TableBody>
                    </Table>
                    {list.next ? <div className="border-t p-2 text-center"><Button variant="ghost" isLoading={busy === "more"} onClick={() => void more()}>Load more</Button></div> : null}
                </Card>
            )}
        </div>
    );
}
