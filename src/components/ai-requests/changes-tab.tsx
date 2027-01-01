"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, History, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { SelectionBar } from "@/components/common/selection-bar";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { describeChange, formatChangeValue } from "@/lib/display/change-value";
import { AI_UNDO_MAX, type AiChange, type AiHeldContact, type AiUndoResult } from "@/lib/mcp/ai-changes";
import { REQUEST_STATE_LABELS } from "@/lib/mcp/request-view";
import { ChangeWindow } from "./change-window";
import { CHANGE_STATE_LABELS, CHANGE_STATE_TONES, OUTCOME_LABELS, OUTCOME_TONES, REQUEST_TONES, UNDO_IS_A_CHANGE } from "./words";

type Answer = { changes: AiChange[]; hasMore: boolean; held: AiHeldContact[] };

/** What several undos did, one line each. */
function ResultsWindow({ results, onClose }: { results: AiUndoResult[]; onClose: () => void }) {
    return (
        <StandardDialog open onClose={onClose} maxWidth="md" title={`${results.length} changes looked at`} actions={<Button variant="outline" onClick={onClose}>Close</Button>}>
            <div className="overflow-hidden rounded-xl border bg-card">
                <Table data-phone-cards>
                    <TableHeader><TableRow><TableHead>Record</TableHead><TableHead>Result</TableHead><TableHead>What happened</TableHead></TableRow></TableHeader>
                    <TableBody>
                        {results.map((result) => (
                            <TableRow key={result.id}>
                                <TableCell data-label="Record" className="font-medium">{result.record || "—"}</TableCell>
                                <TableCell data-label="Result"><StatusBadge tone={OUTCOME_TONES[result.outcome]}>{OUTCOME_LABELS[result.outcome]}</StatusBadge></TableCell>
                                <TableCell data-label="What happened" className="whitespace-normal break-words">
                                    {result.message}
                                    {result.left.filter((field) => field.now !== undefined).map((field) => <span key={field.label} className="block text-xs text-muted-foreground">{field.label} is now: {formatChangeValue(field.type, field.now)}</span>)}
                                </TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </div>
        </StandardDialog>
    );
}

const HEADING = "px-1 text-xs font-medium text-muted-foreground";

/** Messages and calls that an AI change set off. Only the person who decides can open one. */
function HeldContacts({ held, openRequest }: { held: AiHeldContact[]; openRequest: (id: string) => void }) {
    return (
        <section className="space-y-1.5" aria-label="Messages and calls after an AI change">
            <h2 className={HEADING}>Messages and calls after an AI change</h2>
            <ul className="divide-y overflow-hidden rounded-xl border bg-card">
                {held.map((entry) => {
                    const line = (
                        <>
                            <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium">{entry.record.name}</span>
                                <span className="block truncate text-xs text-muted-foreground" title={formatWorkspaceDateTime(entry.at)}>{entry.by} · {formatWorkspaceRelativeTime(entry.at)}{entry.mine ? "" : " · for somebody else to decide"}</span>
                            </span>
                            <StatusBadge tone={REQUEST_TONES[entry.state]}>{REQUEST_STATE_LABELS[entry.state]}</StatusBadge>
                        </>
                    );
                    return (
                        <li key={entry.requestId}>
                            {entry.mine ? (
                                <button type="button" onClick={() => openRequest(entry.requestId)} className="flex min-h-10 w-full items-center gap-3 px-3 py-2 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                                    {line}<ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                                </button>
                            ) : <div className="flex min-h-10 items-center gap-3 px-3 py-2">{line}</div>}
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}

// AI changes (docs/crm/modules/mcp.md): what AI apps and agents changed in the CRM, with Undo. Contact comes first: the
// messages and calls that wait for a person, then changed phone numbers and emails; the rest newest first.
// The open one is in the address (?change=).
export function ChangesTab({ openRequest }: { openRequest: (id: string) => void }) {
    const confirm = useConfirm();
    const [open, setOpen] = useUrlState<string>("change", "");
    const [list, setList] = useState<(Answer & { page: number }) | null>(null);
    const [failed, setFailed] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
    const [undoing, setUndoing] = useState(false);
    const [results, setResults] = useState<AiUndoResult[] | null>(null);
    const latest = useRef(0);

    const load = useCallback(async (page = 1) => {
        const turn = ++latest.current;
        setFailed(false);
        if (page > 1) setLoadingMore(true);
        try {
            const answer = await apiFetch<Answer>(`/ai-requests/changes?page=${page}`);
            if (latest.current !== turn) return;
            if (page === 1) setChosen(new Set());
            setList((current) => {
                const before = page > 1 ? current?.changes ?? [] : [];
                const seen = new Set(before.map((change) => change.id));
                return { page, hasMore: answer.hasMore, held: page > 1 ? current?.held ?? [] : answer.held, changes: [...before, ...answer.changes.filter((change) => !seen.has(change.id))] };
            });
        } catch {
            if (latest.current === turn) setFailed(true);
        } finally {
            if (latest.current === turn) setLoadingMore(false);
        }
    }, []);
    useEffect(() => { void load(); }, [load]);

    const choose = (id: string, on: boolean) => setChosen((current) => {
        const next = new Set(current);
        if (on) next.add(id); else next.delete(id);
        return next;
    });

    const undoChosen = async () => {
        const ids = [...chosen];
        const yes = await confirm({
            title: `Undo ${ids.length} ${ids.length === 1 ? "change" : "changes"}?`,
            description: `Each record gets its earlier values back. A value that was changed again since stays as it is, and you see which. ${UNDO_IS_A_CHANGE}`,
            confirmLabel: ids.length === 1 ? "Undo change" : `Undo ${ids.length} changes`,
        });
        if (!yes || undoing) return;
        setUndoing(true);
        try {
            const answer = await apiFetch<{ results: AiUndoResult[] }>("/ai-requests/changes/undo", { method: "POST", body: JSON.stringify({ ids }) });
            setResults(answer.results);
        } catch (error) {
            toast.error((error as Error)?.message || "The changes couldn't be undone");
        } finally {
            setUndoing(false);
            void load();
        }
    };

    if (failed && !list) return <ErrorState description="The AI changes couldn't be loaded." onRetry={() => void load()} />;
    if (!list) return <TableSkeleton rows={6} columns={1} hasToolbar={false} />;
    const groups = [{ title: "Phone numbers and emails", changes: list.changes.filter((change) => change.contact) }, { title: "Other changes", changes: list.changes.filter((change) => !change.contact) }].filter((group) => group.changes.length);
    return (
        <>
            {list.held.length ? <div className="mb-4"><HeldContacts held={list.held} openRequest={openRequest} /></div> : null}
            {list.changes.length === 0 && !list.hasMore ? <EmptyState icon={<History />} title="No AI changes" description="What your AI apps and agents change in the CRM appears here for 90 days, with Undo where that is possible." /> : (
                <div className="space-y-3">
                    {groups.map((group) => (
                    <section key={group.title} className="space-y-1.5" aria-label={group.title}>
                    {groups.length > 1 || group.changes[0]?.contact || list.held.length ? <h2 className={HEADING}>{group.title}</h2> : null}
                    <ul className="divide-y overflow-hidden rounded-xl border bg-card">
                        {group.changes.map((change) => {
                            const offered = change.undo.state === "OFFERED";
                            const values = change.undo.state === "NONE" && !change.changes.some((field) => !field.beforeUnknown) ? change.undo.note : change.changes.map(describeChange).join(" · ");
                            return (
                                <li key={change.id} className="flex items-center hover:bg-muted">
                                    <span className="flex w-10 shrink-0 justify-center">
                                        {offered ? <Checkbox checked={chosen.has(change.id)} disabled={undoing || (!chosen.has(change.id) && chosen.size >= AI_UNDO_MAX)} onCheckedChange={(on) => choose(change.id, on === true)} aria-label={`Select ${change.what} ${change.record.name}`} /> : null}
                                    </span>
                                    <button type="button" onClick={() => setOpen(change.id)} className="flex min-h-10 min-w-0 flex-1 items-center gap-3 py-2 pr-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate text-sm"><span className="text-muted-foreground">{change.what}</span> <span className="font-medium">{change.record.name}</span></span>
                                            {values ? <span className="block truncate text-xs" title={values}>{values}</span> : null}
                                            <span className="block truncate text-xs text-muted-foreground" title={formatWorkspaceDateTime(change.at)}>{change.by} · {formatWorkspaceRelativeTime(change.at)}</span>
                                        </span>
                                        {change.undo.state === "DONE" || change.undo.state === "ASKED" ? <StatusBadge tone={CHANGE_STATE_TONES[change.undo.state]}>{CHANGE_STATE_LABELS[change.undo.state]}</StatusBadge> : null}
                                        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                    </section>
                    ))}
                    {failed ? <ErrorState variant="inline" description="The rest couldn't be loaded." onRetry={() => void load(list.page + 1)} /> : list.hasMore ? <Button variant="outline" size="sm" isLoading={loadingMore} onClick={() => void load(list.page + 1)}>Show more</Button> : null}
                </div>
            )}
            <SelectionBar count={chosen.size} onClear={() => setChosen(new Set())} actions={[{ label: undoing ? "Undoing…" : "Undo", icon: <Undo2 className="size-4" />, disabled: undoing, onClick: () => void undoChosen() }]} />
            {open ? <ChangeWindow key={open} id={open} onClose={() => setOpen("")} onUndone={() => void load()} /> : null}
            {results ? <ResultsWindow results={results} onClose={() => setResults(null)} /> : null}
        </>
    );
}
