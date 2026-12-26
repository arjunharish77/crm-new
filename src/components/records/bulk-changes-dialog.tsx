"use client";

import { useCallback, useEffect, useState } from "react";
import { Undo2 } from "lucide-react";
import { toast } from "sonner";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { bulkValueText } from "@/components/records/bulk-field-words";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { isAbortError, useAbortableRequest } from "@/hooks/use-abortable-request";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { apiFetch } from "@/lib/api";
import { BULK_CHANGE_UNDO_DAYS, BULK_FIELD_TYPED_ABOVE, BULK_NOUNS, bulkUndoSummary, mergeRefusals, type BulkChangeEntry, type BulkFieldModule, type BulkRefusedGroup, type BulkUndoResult } from "@/lib/bulk-field-update";
import { plural } from "@/lib/bulk-selection";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { useAuth } from "@/providers/auth-provider";

const PATHS: Record<BulkFieldModule, string> = { LEAD: "/leads/bulk/field/changes", OPPORTUNITY: "/opportunities/bulk/field/changes" };

// "Recent bulk changes" (#275): the bulk field changes of the last 30 days, with Undo for the person
// who made each one and for admins. It opens from the list's own page, because that is where the
// change was made and where its maker, who may not reach Settings, looks for it.
export function BulkChangesDialog({ open, onClose, module, onChanged }: {
    open: boolean;
    onClose: () => void;
    module: BulkFieldModule;
    /** After an undo put values back: reload the list. */
    onChanged: () => void;
}) {
    const confirm = useConfirm();
    const { user } = useAuth();
    const nextSignal = useAbortableRequest();
    const noun = BULK_NOUNS[module];
    const [changes, setChanges] = useState<BulkChangeEntry[] | null>(null);
    const [loadError, setLoadError] = useState(false);
    const [undoing, setUndoing] = useState<{ id: string; looked: number } | null>(null);
    // The question before an undo is open on top of this window: it stays open underneath.
    const [asking, setAsking] = useState(false);

    const load = useCallback(async () => {
        const signal = nextSignal();
        setLoadError(false);
        try {
            const result = await apiFetch<{ changes: BulkChangeEntry[] }>(PATHS[module], { signal });
            setChanges(Array.isArray(result?.changes) ? result.changes : []);
        } catch (caught) {
            if (!isAbortError(caught)) setLoadError(true);
        }
    }, [module, nextSignal]);
    useEffect(() => {
        if (!open) return;
        setChanges(null);
        void load();
    }, [open, load]);

    const undo = async (entry: BulkChangeEntry) => {
        if (undoing || asking) return;
        const valueText = bulkValueText(entry.input, entry.value, entry.valueLabel);
        setAsking(true);
        const ok = await confirm({
            title: entry.undo.state === "partial" ? "Finish undoing this change?" : "Undo this change?",
            description: `${plural(entry.changed, noun[0], noun[1])} got ${entry.fieldLabel}: ${valueText}. Each one that still has that value goes back to what it had before. One that was changed since is left as it is.${entry.quiet ? " This change was made without automations and webhooks, and so is its undo." : ""}`,
            confirmLabel: entry.undo.state === "partial" ? "Finish undo" : "Undo",
            typedConfirmation: entry.changed > BULK_FIELD_TYPED_ABOVE ? `UNDO ${entry.changed}` : undefined,
        }).finally(() => setAsking(false));
        if (!ok) return;
        const total = { restored: 0, changedSince: 0, gone: 0, refused: [] as BulkRefusedGroup[] };
        let looked = entry.undo.restored + entry.undo.changedSince + entry.undo.gone + entry.undo.refused;
        setUndoing({ id: entry.id, looked });
        try {
            // A batch at a time until the server says every record has been looked at.
            for (let round = 0; round < 200; round++) {
                const result = await apiFetch<BulkUndoResult>(`${PATHS[module]}/${encodeURIComponent(entry.id)}/undo`, { method: "POST", body: "{}" });
                total.restored += result.restored;
                total.changedSince += result.changedSince;
                total.gone += result.gone;
                total.refused = mergeRefusals(total.refused, result.refused);
                looked = entry.changed - result.remaining;
                setUndoing({ id: entry.id, looked });
                if (result.done) break;
            }
            const summary = bulkUndoSummary(noun, total);
            (summary.clean ? toast.success : toast.warning)(summary.message, { description: summary.description, duration: summary.clean ? undefined : 12000 });
        } catch (caught: any) {
            toast.error(caught?.message || "The undo stopped part way. Open this list again to finish it.");
        } finally {
            setUndoing(null);
            if (total.restored) onChanged();
            void load();
        }
    };

    const isAdmin = !!(user as { isTenantAdmin?: boolean; isPlatformAdmin?: boolean } | null)?.isTenantAdmin || !!(user as { isPlatformAdmin?: boolean } | null)?.isPlatformAdmin;

    return (
        <StandardDialog
            open={open}
            onClose={() => { if (!undoing && !asking) onClose(); }}
            title="Recent bulk changes"
            subtitle={`Fields changed on many ${noun[1]} at once in the last ${BULK_CHANGE_UNDO_DAYS} days${isAdmin ? ", by anyone" : ", by you"}.`}
            maxWidth="md"
            actions={<Button variant="outline" onClick={onClose} disabled={!!undoing}>Close</Button>}
        >
            <UnsavedGuard dirty={false} pending={!!undoing || asking} />
            <div className="pb-1">
                {loadError ? <ErrorState variant="inline" description="The bulk changes couldn't be loaded." onRetry={load} />
                : !changes ? <TableSkeleton rows={4} columns={5} hasToolbar={false} />
                : !changes.length ? <EmptyState variant="inline" title="No bulk changes yet" description={`A field changed on many ${noun[1]} at once is listed here for ${BULK_CHANGE_UNDO_DAYS} days, and can be undone.`} />
                : (
                    <div className="overflow-hidden rounded-xl border bg-card">
                        <Table data-phone-cards>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Change</TableHead>
                                    <TableHead>Records</TableHead>
                                    <TableHead>When</TableHead>
                                    <TableHead>By</TableHead>
                                    <TableHead>Undo</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {changes.map((entry) => {
                                    const valueText = bulkValueText(entry.input, entry.value, entry.valueLabel);
                                    const busy = undoing?.id === entry.id;
                                    const left = [
                                        entry.undo.changedSince ? `${entry.undo.changedSince.toLocaleString()} changed since, left as ${entry.undo.changedSince === 1 ? "it is" : "they are"}` : "",
                                        entry.undo.gone ? `${entry.undo.gone.toLocaleString()} no longer there` : "",
                                        entry.undo.refused ? `${entry.undo.refused.toLocaleString()} couldn't be put back` : "",
                                    ].filter(Boolean).join("; ");
                                    return (
                                        <TableRow key={entry.id}>
                                            <TableCell className="max-w-64">
                                                <span className="block truncate" title={`${entry.fieldLabel}: ${valueText}`}><span className="font-medium">{entry.fieldLabel}</span> <span aria-hidden>→</span><span className="sr-only">became</span> {valueText}</span>
                                                {entry.quiet ? <span className="block text-xs text-muted-foreground" data-bulk-quiet>Automations and webhooks not run</span> : null}
                                            </TableCell>
                                            <TableCell className="tabular-nums">{entry.changed.toLocaleString()}</TableCell>
                                            <TableCell className="whitespace-nowrap">{formatWorkspaceDateTime(entry.at)}</TableCell>
                                            <TableCell className="max-w-40"><span className="block truncate" title={entry.by.name}>{entry.by.name}</span></TableCell>
                                            <TableCell>
                                                {busy ? <span className="text-sm text-muted-foreground" role="status">Undoing: <span className="tabular-nums">{undoing.looked.toLocaleString()} of {entry.changed.toLocaleString()}</span></span>
                                                : entry.undo.state === "done" ? (
                                                    <span className="block text-sm text-muted-foreground" title={left || undefined}>
                                                        Undone{entry.undo.at ? ` ${formatWorkspaceDateTime(entry.undo.at)}` : ""}{entry.undo.by ? ` by ${entry.undo.by}` : ""}: {entry.undo.restored.toLocaleString()} put back{left ? `; ${left}` : ""}
                                                    </span>
                                                ) : entry.canUndo ? (
                                                    <div className="space-y-1">
                                                        {entry.undo.state === "partial" ? <span className="block text-xs text-muted-foreground">{entry.undo.restored.toLocaleString()} put back so far{left ? `; ${left}` : ""}</span> : null}
                                                        <Button variant="outline" size="sm" disabled={!!undoing} onClick={() => undo(entry)} aria-label={`${entry.undo.state === "partial" ? "Finish undoing" : "Undo"} ${entry.fieldLabel}: ${valueText}`}>
                                                            <Undo2 className="size-4" />{entry.undo.state === "partial" ? "Finish undo" : "Undo"}
                                                        </Button>
                                                    </div>
                                                ) : null}
                                            </TableCell>
                                        </TableRow>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    </div>
                )}
            </div>
        </StandardDialog>
    );
}
