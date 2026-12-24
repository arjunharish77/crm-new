"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { UnsavedGuard } from "../../components/unsaved-guard";

// Shared pieces of the Service desk settings tabs (settings standard, 24 Dec 2026): every tab is a
// one-line note with its "Add …" button at the top right, a plain table, and a window for add and edit.

export type DeskRow = { id: string; name: string };

/** One list of the service desk: loads it, and reloads after a change. */
export function useDeskList<T>(path: string, failText: string) {
    const [rows, setRows] = useState<T[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const load = useCallback(() => {
        setError(null);
        return apiFetch<T[]>(path)
            .then((data) => setRows(Array.isArray(data) ? data : []))
            .catch(() => setError(failText))
            .finally(() => setLoading(false));
    }, [path, failText]);
    useEffect(() => { load(); }, [load]);
    return { rows, loading, error, load };
}

/** Runs a save or delete, then says so and refreshes. Returns true when it worked. */
export function useDeskAction(onDone: () => unknown) {
    const [busy, setBusy] = useState(false);
    const run = async (request: () => Promise<unknown>, done: string, failed: string) => {
        setBusy(true);
        try {
            await request();
            toast.success(done);
            await onDone();
            return true;
        } catch (error) {
            toast.error((error as { message?: string })?.message || failed);
            return false;
        } finally {
            setBusy(false);
        }
    };
    return { busy, run };
}

/** Asks first, then deletes one row and refreshes the list. */
export function useDeskDelete(path: string, noun: string, onDone: () => unknown) {
    const confirm = useConfirm();
    return async (row: { id: string }, name: string, description?: string) => {
        if (!(await confirm({ title: `Delete ${name}?`, description, confirmLabel: `Delete ${noun}`, destructive: true }))) return;
        try {
            await apiFetch(`${path}/${row.id}`, { method: "DELETE" });
            toast.success(`${noun.charAt(0).toUpperCase()}${noun.slice(1)} deleted`);
            await onDone();
        } catch (error) {
            toast.error((error as { message?: string })?.message || `The ${noun} couldn't be deleted`);
        }
    };
}

/** The line above a tab's table: what the list is for, and its Add button at the right. */
export function TabHeader({ note, addLabel, onAdd, extra }: { note: ReactNode; addLabel: string; onAdd: () => void; extra?: ReactNode }) {
    return (
        <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">{note}</p>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
                {extra}
                <Button size="sm" onClick={onAdd}><Plus className="size-4" />{addLabel}</Button>
            </div>
        </div>
    );
}

/** A tab's list: loading, error, empty and the plain table. The last column holds the row buttons. */
export function DeskTable({ list, columns, empty, addLabel, onAdd, exportName, children }: {
    list: { rows: unknown[]; loading: boolean; error: string | null; load: () => unknown };
    columns: string[];
    empty: string;
    addLabel: string;
    onAdd: () => void;
    exportName: string;
    children: ReactNode;
}) {
    if (list.error) return <ErrorState variant="inline" description={list.error} onRetry={list.load} />;
    if (list.loading) return <TableSkeleton rows={4} columns={columns.length + 1} hasToolbar={false} />;
    if (list.rows.length === 0) {
        return (
            <div className="rounded-lg border bg-card">
                <EmptyState variant="inline" title={empty} action={<Button size="sm" variant="outline" onClick={onAdd}><Plus className="size-4" />{addLabel}</Button>} />
            </div>
        );
    }
    return (
        <div className="overflow-hidden rounded-lg border bg-card">
            <Table exportName={exportName}>
                <TableHeader>
                    <TableRow>
                        {columns.map((column) => <TableHead key={column}>{column}</TableHead>)}
                        <TableHead className="w-0 text-right"><span className="sr-only">Actions</span></TableHead>
                    </TableRow>
                </TableHeader>
                <TableBody>{children}</TableBody>
            </Table>
        </div>
    );
}

/** Edit and Delete at the right of a row, after any buttons of the row's own. */
export function RowActions({ name, onEdit, onDelete, children }: { name: string; onEdit?: () => void; onDelete?: () => void; children?: ReactNode }) {
    return (
        <div className="flex items-center justify-end gap-1">
            {children}
            {onEdit ? <IconButton label={`Edit ${name}`} onClick={onEdit}><Pencil className="size-4" /></IconButton> : null}
            {onDelete ? <IconButton label={`Delete ${name}`} className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={onDelete}><Trash2 className="size-4" /></IconButton> : null}
        </div>
    );
}

/**
 * The add and edit window: a short form, Cancel and Save. Enter in a text box saves.
 * `dirty` says the form holds something that isn't saved: Escape, a click outside and the close
 * button then ask before closing, and nothing closes the window while it saves.
 */
export function DeskDialog({ title, subtitle, saving, dirty = false, saveLabel = "Save", maxWidth = "xs", onClose, onSave, children }: {
    title: string;
    subtitle?: string;
    saving: boolean;
    dirty?: boolean;
    saveLabel?: string;
    maxWidth?: "xs" | "sm";
    onClose: () => void;
    onSave: () => void;
    children: ReactNode;
}) {
    return (
        <StandardDialog open onClose={onClose} title={title} subtitle={subtitle} maxWidth={maxWidth}
            actions={<><Button variant="outline" disabled={saving} onClick={onClose}>Cancel</Button><Button disabled={saving} onClick={onSave}>{saving ? "Saving…" : saveLabel}</Button></>}>
            <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (!saving) onSave(); }}>
                <UnsavedGuard dirty={dirty} pending={saving} />
                {children}
                <button type="submit" hidden aria-hidden tabIndex={-1} />
            </form>
        </StandardDialog>
    );
}
