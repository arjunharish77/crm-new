"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatChangeValue } from "@/lib/display/change-value";
import type { AiChangeField, AiChangeOpened, AiUndoResult } from "@/lib/mcp/ai-changes";
import type { FieldChange } from "@/types/record-feed";
import { CHANGE_STATE_LABELS, CHANGE_STATE_TONES, UNDO_IS_A_CHANGE } from "./words";

/** One change an AI made: the old value, the new one and what the record holds now, with Undo where it is safe. */
export function ChangeWindow({ id, onClose, onUndone }: { id: string; onClose: () => void; onUndone: () => void }) {
    const [opened, setOpened] = useState<AiChangeOpened | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        setProblem(null);
        try {
            setOpened(await apiFetch<AiChangeOpened>(`/ai-requests/changes/${encodeURIComponent(id)}`));
        } catch (error) {
            setOpened(null);
            setProblem((error as { status?: number })?.status === 404 ? "This change isn't available. It may be older than 90 days, or someone else's." : "The change couldn't be loaded.");
        }
    }, [id]);
    useEffect(() => { void load(); }, [load]);

    const undo = async () => {
        if (busy) return;
        setBusy(true);
        try {
            const { results: [result] } = await apiFetch<{ results: AiUndoResult[] }>("/ai-requests/changes/undo", { method: "POST", body: JSON.stringify({ ids: [id] }) });
            onUndone();
            if (result?.outcome === "UNDONE" || result?.outcome === "ASKED") {
                toast.success(result.message);
                onClose();
            } else {
                // Something stayed as it is: show the values now, so the person sees which and why.
                toast.warning(result?.message ?? "Nothing was undone.");
                await load();
            }
        } catch (error) {
            toast.error((error as Error)?.message || "The change couldn't be undone");
        } finally {
            setBusy(false);
        }
    };

    const ready = opened?.fields.filter((field) => field.state === "READY").length ?? 0;
    const canUndo = opened?.undo.state === "OFFERED" && ready > 0;
    const compared = !!opened?.fields.length;
    const rows: Array<Partial<AiChangeField> & FieldChange> = compared ? opened!.fields : opened?.changes ?? [];
    return (
        <StandardDialog
            open
            onClose={() => { if (!busy) onClose(); }}
            maxWidth="md"
            title={opened ? [opened.what, opened.record.name].filter(Boolean).join(": ") : "AI change"}
            subtitle={opened ? `${opened.by} · ${formatWorkspaceDateTime(opened.at)}` : undefined}
            actions={(
                <>
                    <Button variant="outline" onClick={onClose} disabled={busy}>Close</Button>
                    {canUndo ? <Button onClick={() => void undo()} isLoading={busy}>{ready < rows.length ? `Undo ${ready} of ${rows.length} fields` : "Undo"}</Button> : null}
                </>
            )}
        >
            {problem ? <ErrorState variant="inline" description={problem} onRetry={() => void load()} /> : !opened ? <FormSkeleton label="Loading the change" /> : (
                <div className="space-y-3 text-sm">
                    {opened.undo.state !== "NONE" && opened.undo.state !== "OFFERED" ? <StatusBadge tone={CHANGE_STATE_TONES[opened.undo.state]}>{CHANGE_STATE_LABELS[opened.undo.state]}</StatusBadge> : null}
                    {opened.undo.note ? <p>{opened.undo.note}</p> : null}
                    {rows.length ? (
                        <div className="overflow-hidden rounded-xl border bg-card">
                            <Table data-phone-cards>
                                <TableHeader>
                                    <TableRow><TableHead>Field</TableHead><TableHead>Before</TableHead><TableHead>After the AI</TableHead>{compared ? <><TableHead>Now</TableHead><TableHead>Undo</TableHead></> : null}</TableRow>
                                </TableHeader>
                                <TableBody>
                                    {rows.map((field) => (
                                        <TableRow key={field.field}>
                                            <TableCell data-label="Field" className="font-medium">{field.label}</TableCell>
                                            <TableCell data-label="Before" className="whitespace-pre-wrap break-words">{field.beforeUnknown ? "—" : formatChangeValue(field.type, field.before)}</TableCell>
                                            <TableCell data-label="After the AI" className="whitespace-pre-wrap break-words">{formatChangeValue(field.type, field.after)}</TableCell>
                                            {field.state ? (
                                                <>
                                                    <TableCell data-label="Now" className="whitespace-pre-wrap break-words">{formatChangeValue(field.type, field.now)}</TableCell>
                                                    <TableCell data-label="Undo" className="text-muted-foreground">{field.reason ?? "Goes back"}</TableCell>
                                                </>
                                            ) : null}
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    ) : null}
                    {opened.hints.map((hint) => <p key={hint} className="text-muted-foreground">{hint}</p>)}
                    {canUndo ? <p className="text-muted-foreground">{UNDO_IS_A_CHANGE}</p> : null}
                    {opened.record.href ? <HoverLink href={opened.record.href} target="_blank" className="inline-block text-primary hover:underline">Open the record</HoverLink> : null}
                </div>
            )}
        </StandardDialog>
    );
}
