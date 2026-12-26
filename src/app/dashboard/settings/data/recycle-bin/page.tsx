"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { ArchiveRestore, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ListToolbar } from "@/components/common/list-toolbar";
import { SelectionBar } from "@/components/common/selection-bar";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { useLatest } from "@/hooks/use-latest";
import { apiFetch } from "@/lib/api";
import { plural, showBulkResult } from "@/lib/bulk-selection";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { daysLeft, RECYCLE_BIN_DAYS, type RecycleBinEntry, type RestoreResult } from "@/lib/recycle-bin";

type TypeFilter = "ALL" | RecycleBinEntry["recordType"];
const TYPES: Array<{ value: TypeFilter; label: string }> = [
    { value: "ALL", label: "All" },
    { value: "LEAD", label: "Leads" },
    { value: "OPPORTUNITY", label: "Opportunities" },
];
const typeLabel = (entry: RecycleBinEntry) => (entry.recordType === "LEAD" ? "Lead" : "Opportunity");
const nameOf = (entry: RecycleBinEntry) => entry.name || `Unnamed ${typeLabel(entry).toLowerCase()}`;
const leftText = (entry: RecycleBinEntry) => (daysLeft(entry.expiresAt) <= 1 ? "Less than a day" : `${daysLeft(entry.expiresAt)} days`);

export default function RecycleBinPage() {
    const confirm = useConfirm();
    const [rows, setRows] = useState<RecycleBinEntry[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [type, setType] = useState<TypeFilter>("ALL");
    const [search, setSearch] = useState("");
    const [paging, setPaging] = useState({ pageIndex: 0, pageSize: 25 });
    const [selected, setSelected] = useState<string[]>([]);
    const [busy, setBusy] = useState(false);
    const latest = useRef(0);

    const load = useCallback(async () => {
        const request = ++latest.current;
        setLoading(true);
        setError(null);
        try {
            const params = new URLSearchParams({ page: String(paging.pageIndex + 1), limit: String(paging.pageSize) });
            if (type !== "ALL") params.set("type", type);
            if (search.trim()) params.set("search", search.trim());
            const result = await apiFetch<{ data: RecycleBinEntry[]; meta: { total: number; last_page: number } }>(`/recycle-bin?${params}`);
            if (request !== latest.current) return;
            // The last rows of the last page were restored or deleted: go to the page before.
            if (!result.data.length && paging.pageIndex > 0) {
                setPaging((current) => ({ ...current, pageIndex: Math.max(0, result.meta.last_page - 1) }));
                return;
            }
            setRows(result.data);
            setTotal(result.meta.total);
        } catch (loadError) {
            if (request === latest.current) setError((loadError as Error)?.message || "The recycle bin couldn't be loaded.");
        } finally {
            if (request === latest.current) setLoading(false);
        }
    }, [paging, type, search]);
    useEffect(() => { void load(); }, [load]);
    // After a change: the page and filter that are open by then.
    const latestLoad = useLatest(load);

    const narrow = (change: () => void) => { change(); setSelected([]); setPaging((current) => ({ ...current, pageIndex: 0 })); };

    const restore = useCallback(async (ids: string[]) => {
        setBusy(true);
        try {
            const result = await apiFetch<RestoreResult>("/recycle-bin/restore", { method: "POST", body: JSON.stringify({ ids }) });
            showBulkResult({ done: "restored", succeeded: result.restored, noun: ["record", "records"], failures: result.failed.map((failure) => ({ label: failure.name || "A record", reason: failure.reason })) });
            setSelected([]);
            await latestLoad.current();
        } catch (restoreError) {
            toast.error((restoreError as Error)?.message || "Couldn't restore");
        } finally {
            setBusy(false);
        }
    }, [latestLoad]);

    const deleteForGood = useCallback(async (ids: string[], name?: string) => {
        const ok = await confirm({
            title: name ? `Delete ${name} for good?` : `Delete ${plural(ids.length, "record", "records")} for good?`,
            description: "Custom fields, scores and attachments go too. This can't be undone.",
            confirmLabel: "Delete for good",
            destructive: true,
            typedConfirmation: ids.length > 25 ? `DELETE ${ids.length}` : undefined,
        });
        if (!ok) return;
        setBusy(true);
        try {
            const result = await apiFetch<{ deleted: number }>("/recycle-bin", { method: "DELETE", body: JSON.stringify({ ids }) });
            toast.success(`${plural(result.deleted, "record", "records")} deleted for good`);
            setSelected([]);
            await latestLoad.current();
        } catch (deleteError) {
            toast.error((deleteError as Error)?.message || "Couldn't delete for good");
        } finally {
            setBusy(false);
        }
    }, [confirm, latestLoad]);

    const columns = useMemo<ColumnDef<RecycleBinEntry, any>[]>(() => [
        { accessorKey: "name", header: "Name", size: 260, cell: ({ row }) => <span className="block truncate text-sm font-medium" title={nameOf(row.original)}>{nameOf(row.original)}</span> },
        { accessorKey: "recordType", header: "Type", size: 120, cell: ({ row }) => <span className="text-sm text-muted-foreground">{typeLabel(row.original)}</span> },
        { accessorKey: "deletedByName", header: "Deleted by", size: 180, cell: ({ row }) => <span className="block truncate text-sm">{row.original.deletedByName ?? "Someone no longer here"}</span> },
        { accessorKey: "deletedAt", header: "Deleted", size: 170, cell: ({ row }) => <span className="whitespace-nowrap text-sm">{formatWorkspaceDateTime(row.original.deletedAt)}</span> },
        { accessorKey: "expiresAt", header: "Time left", size: 130, cell: ({ row }) => <span className={daysLeft(row.original.expiresAt) <= 3 ? "whitespace-nowrap text-sm text-status-warning-foreground" : "whitespace-nowrap text-sm text-muted-foreground"}>{leftText(row.original)}</span> },
    ], []);

    const filtered = type !== "ALL" || !!search.trim();
    return (
        <div className="min-w-0">
            <PageHeader title="Recycle bin" description={`Deleted leads and opportunities stay here for ${RECYCLE_BIN_DAYS} days. Restore one and it's back where it was, with its history.`} />
            <Card className="min-w-0 w-full gap-0 overflow-hidden py-0">
                <DataTable
                    storageKey="settings-recycle-bin-table"
                    data={rows}
                    columns={columns}
                    getRowId={(row) => row.id}
                    loading={loading}
                    error={error}
                    onRetry={load}
                    enableRowSelection
                    rowSelectionIds={selected}
                    onRowSelectionIdsChange={setSelected}
                    totalItems={total}
                    manualPagination
                    pageIndex={paging.pageIndex}
                    pageSize={paging.pageSize}
                    pageSizeOptions={[25, 50, 100]}
                    onPaginationChange={setPaging}
                    toolbarActions={
                        <ListToolbar
                            search={{ value: search, onChange: (value) => narrow(() => setSearch(value)), placeholder: "Search by name", label: "Search the recycle bin" }}
                            quickFilters={TYPES}
                            quickFilter={type}
                            onQuickFilterChange={(value) => narrow(() => setType(value))}
                        />
                    }
                    rowActions={(row) => (
                        <div className="flex items-center gap-1">
                            <Button variant="ghost" size="sm" disabled={busy} onClick={() => restore([row.id])}><ArchiveRestore className="size-4" />Restore</Button>
                            <RowActionsMenu label={`More actions for ${nameOf(row)}`} disabled={busy} actions={[{ key: "delete", label: "Delete for good", destructive: true, onSelect: () => deleteForGood([row.id], nameOf(row)) }]} />
                        </div>
                    )}
                    mobileCard={(row) => (
                        <div className="min-w-0">
                            <div className="truncate text-sm font-medium">{nameOf(row)}</div>
                            <div className="text-xs text-muted-foreground">{[typeLabel(row), `deleted ${formatWorkspaceDateTime(row.deletedAt)}`, row.deletedByName ? `by ${row.deletedByName}` : null].filter(Boolean).join(" · ")}</div>
                            <div className="text-xs text-muted-foreground">Time left: {leftText(row).toLowerCase()}</div>
                        </div>
                    )}
                    emptyState={{
                        icon: <Trash2 className="size-10 text-muted-foreground opacity-50" />,
                        title: filtered ? "Nothing matches" : "The recycle bin is empty",
                        description: filtered ? "Try another name or show all types." : "When someone deletes a lead or an opportunity, it shows here.",
                    }}
                />
            </Card>
            <SelectionBar
                count={selected.length}
                onClear={() => setSelected([])}
                actions={[
                    { label: "Restore", icon: <ArchiveRestore className="size-4" />, disabled: busy, onClick: () => restore(selected) },
                    { label: "Delete for good", icon: <Trash2 className="size-4" />, destructive: true, disabled: busy, onClick: () => deleteForGood(selected) },
                ]}
            />
        </div>
    );
}
