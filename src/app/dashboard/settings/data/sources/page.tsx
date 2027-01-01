"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { ListToolbar } from "@/components/common/list-toolbar";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { UsedByList } from "@/components/common/used-by-note";
import { useConfirm } from "@/components/common/dialogs-provider";
import { RowActionsMenu, type RowAction } from "@/components/communications/shared/row-actions-menu";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { plural } from "@/lib/bulk-selection";
import { MAX_SOURCE_NAME, type SourceJoinPreview, type SourceJoinProgress, type SourceRow } from "@/lib/source-names";
import { invalidateViewsMetadataCache } from "@/lib/views-metadata-cache";

const API = "/settings/sources";
type Listed = { sources: SourceRow[] };
const send = (method: string, body: unknown) => ({ method, body: JSON.stringify(body) });
const words = (error: unknown, otherwise: string) => (error instanceof Error && error.message ? error.message : otherwise);

/** One press of the server works for some seconds; this asks again until nothing is left. */
async function untilDone(path: string, body: unknown, said: (left: number) => void): Promise<number> {
    let changed = 0;
    for (;;) {
        const step = await apiFetch<SourceJoinProgress>(path, send("POST", body));
        changed += step.changed;
        if (!step.left) return changed;
        said(step.left);
    }
}

// Settings › Sources: where leads come from. The list makes itself from the leads; here an admin tidies it.
export default function SourcesPage() {
    const confirm = useConfirm();
    const [sources, setSources] = useState<SourceRow[] | null>(null), [failed, setFailed] = useState(false);
    const [search, setSearch] = useState(""), [adding, setAdding] = useState(false), [joining, setJoining] = useState<SourceRow | null>(null), [busy, setBusy] = useState(false);

    const show = useCallback((listed: Listed) => { setSources(listed.sources); invalidateViewsMetadataCache("lead-sources"); }, []);
    const load = useCallback(async () => {
        setFailed(false);
        try { show(await apiFetch<Listed>(API)); } catch { setFailed(true); }
    }, [show]);
    useEffect(() => { void load(); }, [load]);

    const act = async (run: () => Promise<void>, otherwise: string) => {
        if (busy) return;
        setBusy(true);
        try { await run(); } catch (error) { toast.error(words(error, otherwise)); await load(); } finally { setBusy(false); }
    };
    const setShown = (row: SourceRow, shown: boolean) => act(async () => {
        show(await apiFetch<Listed>(API, send("PATCH", { key: row.key, shown })));
        toast.success(shown ? `${row.name} can be chosen again` : `${row.name} hidden. Leads that have it keep it`);
    }, "The source couldn't be changed.");
    const finish = (row: SourceRow) => act(async () => {
        await untilDone(`${API}/join`, { from: row.key, into: row.into!.key }, () => undefined);
        toast.success(`${row.name} joined to ${row.into!.name}`);
        await load();
    }, "The sources couldn't be joined.");
    const undo = async (row: SourceRow) => {
        const sure = await confirm({ title: `Undo joining “${row.name}”?`, description: `Up to ${plural(row.undo!.leads, "lead", "leads")} get the name “${row.name}” back, unless their source was changed since. Leads that came in later keep the name “${row.into!.name}”.`, confirmLabel: "Undo" });
        if (!sure) return;
        await act(async () => {
            const changed = await untilDone(`${API}/join/undo`, { joinId: row.undo!.joinId }, () => undefined);
            toast.success(`Undone. ${plural(changed, "lead has", "leads have")} the name “${row.name}” again`);
            await load();
        }, "This couldn't be undone.");
    };

    const rows = useMemo(() => { const text = search.trim().toLowerCase(); return (sources ?? []).filter((row) => !text || row.name.toLowerCase().includes(text) || row.spellings.some((one) => one.text.toLowerCase().includes(text))); }, [sources, search]);
    const actionsOf = (row: SourceRow): RowAction[] => row.state === "JOINED"
        ? [...(row.left ? [{ key: "finish", label: "Finish joining", onSelect: () => void finish(row) }] : []), ...(row.undo ? [{ key: "undo", label: "Undo joining", onSelect: () => void undo(row) }] : [])]
        : [row.state === "HIDDEN" ? { key: "show", label: "Show in lists", onSelect: () => void setShown(row, true) } : { key: "hide", label: "Hide from lists", onSelect: () => void setShown(row, false) }, { key: "join", label: "Join to another source", onSelect: () => setJoining(row) }];

    return (
        <div className="min-w-0">
            <PageHeader title="Sources" description="Where your leads come from. A new source is in the list as soon as its first lead is."
                primaryAction={<Button onClick={() => setAdding(true)}><Plus className="size-4" />Add source</Button>} />
            <ListToolbar className="mb-3" search={{ value: search, onChange: setSearch, placeholder: "Search sources" }} />
            <Card className="gap-0 overflow-hidden py-0">
                {failed ? <ErrorState description="The sources couldn't be loaded." onRetry={load} /> : !sources ? <TableSkeleton columns={5} rows={8} hasToolbar={false} /> : !rows.length ? (
                    sources.length ? <EmptyState kind="no-match" title="No source has this name" /> : <EmptyState title="No sources yet" description="The first lead with a source adds it here." />
                ) : (
                    <Table aria-label="Sources of leads">
                        <TableHeader><TableRow><TableHead>Source</TableHead><TableHead className="text-right">Leads</TableHead><TableHead className="max-sm:hidden">Written as</TableHead><TableHead>In lists</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                        <TableBody>
                            {rows.map((row) => {
                                const spellings = row.spellings.map((one) => `${one.text} (${one.leads.toLocaleString()})`).join(", "), actions = actionsOf(row);
                                return (
                                    <TableRow key={row.key}>
                                        <TableCell className="max-w-64 truncate font-medium" title={row.name}>{row.name}</TableCell>
                                        <TableCell className="text-right tabular-nums">{row.leads.toLocaleString()}</TableCell>
                                        <TableCell className="w-full max-w-0 truncate text-muted-foreground max-sm:hidden" title={row.spellings.length > 1 ? spellings : undefined}>{row.spellings.length > 1 ? spellings : null}</TableCell>
                                        <TableCell>{row.state === "JOINED" ? <StatusBadge tone={row.left ? "warning" : "neutral"} label={`${row.left ? "Joining" : "Joined"} to ${row.into!.name}`} /> : <StatusBadge tone={row.state === "HIDDEN" ? "neutral" : "success"} label={row.state === "HIDDEN" ? "Hidden" : "Shown"} />}</TableCell>
                                        <TableCell className="py-0.5 text-right">{actions.length ? <RowActionsMenu label={`Actions for ${row.name}`} disabled={busy} actions={actions} /> : null}</TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                )}
            </Card>
            {adding ? <AddSource onClose={() => setAdding(false)} onAdded={(listed) => { show(listed); setAdding(false); }} /> : null}
            {joining ? <JoinSource row={joining} sources={sources ?? []} onClose={() => setJoining(null)} onDone={async () => { setJoining(null); await load(); }} /> : null}
        </div>
    );
}

function AddSource({ onClose, onAdded }: { onClose: () => void; onAdded: (listed: Listed) => void }) {
    const [name, setName] = useState(""), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
    const save = async () => {
        if (!name.trim()) return setError("Write the name of the source.");
        setBusy(true); setError(null);
        try { onAdded(await apiFetch<Listed>(API, send("POST", { name }))); toast.success("Source added"); } catch (caught) { setError(words(caught, "The source couldn't be added.")); setBusy(false); }
    };
    return (
        <StandardDialog open maxWidth="xs" onClose={onClose} title="Add source" actions={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button isLoading={busy} onClick={save}>Add source</Button></>}>
            <FormField id="source-name" label="Name" required error={error} help="Everybody who may see the Source of leads can choose it.">
                <Input value={name} maxLength={MAX_SOURCE_NAME} autoFocus onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void save(); }} />
            </FormField>
        </StandardDialog>
    );
}

// First which source, with what it would change; then the leads change a part at a time.
function JoinSource({ row, sources, onClose, onDone }: { row: SourceRow; sources: SourceRow[]; onClose: () => void; onDone: () => Promise<void> }) {
    const [into, setInto] = useState(""), [preview, setPreview] = useState<SourceJoinPreview | null>(null), [error, setError] = useState<string | null>(null), [left, setLeft] = useState<number | null>(null), [busy, setBusy] = useState(false);
    const choices = sources.filter((one) => one.state === "SHOWN" && one.key !== row.key);
    useEffect(() => {
        if (!into) return;
        let current = true;
        setPreview(null); setError(null);
        apiFetch<SourceJoinPreview>(`${API}/join`, send("POST", { from: row.key, into, preview: true })).then((found) => { if (current) setPreview(found); }).catch((caught) => { if (current) setError(words(caught, "This couldn't be looked up.")); });
        return () => { current = false; };
    }, [into, row.key]);
    const join = async () => {
        setBusy(true); setError(null);
        try {
            await untilDone(`${API}/join`, { from: row.key, into }, setLeft);
            toast.success(`${preview!.from} joined to ${preview!.into}`);
            await onDone();
        } catch (caught) { setError(words(caught, "The sources couldn't be joined.")); setBusy(false); }
    };
    return (
        <StandardDialog open maxWidth="sm" onClose={busy ? () => undefined : onClose} title={`Join “${row.name}” to another source`}
            actions={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button isLoading={busy} disabled={!preview} onClick={join}>Join sources</Button></>}>
            <div className="space-y-3 text-sm">
                <FormField id="join-into" label="Join to" required error={error}>
                    <Select value={into} onValueChange={setInto} disabled={busy}>
                        <SelectTrigger id="join-into" aria-label="Join to" className="w-full"><SelectValue placeholder="Choose a source" /></SelectTrigger>
                        <SelectContent>{choices.map((one) => <SelectItem key={one.key} value={one.key}>{one.name}</SelectItem>)}</SelectContent>
                    </Select>
                </FormField>
                {preview ? (
                    <div className="space-y-2">
                        <p>{plural(preview.leads, "lead gets", "leads get")} the source “{preview.into}”{preview.away ? `, and ${plural(preview.away, "lead", "leads")} in the recycle bin or merged into another` : ""}. New leads that come in as “{preview.from}” get it too. You can undo this.</p>
                        <UsedByList uses={preview.uses} advice={`Change these yourself: they go on looking for “${preview.from}”, and no lead has that source any more.`} />
                    </div>
                ) : into && !error ? <p role="status" className="text-muted-foreground">Looking up what this changes…</p> : null}
                {left !== null && busy ? <p role="status" className="text-muted-foreground">{plural(left, "lead", "leads")} to go…</p> : null}
            </div>
        </StandardDialog>
    );
}
