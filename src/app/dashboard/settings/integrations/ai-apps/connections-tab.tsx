"use client";

import { useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Plug } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ListToolbar } from "@/components/common/list-toolbar";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { useActivityFetch } from "../../security/activity-shared";
import { useReloadWhenShown, type TabProps } from "./shared";

type Connection = { id: string; userId: string; userName: string | null; appId: string; appName: string; createdAt: string; lastUsedAt: string | null; expiresAt: string };

/** The server gives the newest 500. */
const MOST_SHOWN = 500;
const lastUsed = (row: Connection) => (row.lastUsedAt ? formatWorkspaceRelativeTime(row.lastUsedAt) : "Not yet");

export function ConnectionsTab({ overview, shown }: TabProps) {
    const confirm = useConfirm();
    const list = useActivityFetch<{ connections: Connection[] }>("/settings/ai-apps/connections");
    useReloadWhenShown(shown, list.retry);
    const [search, setSearch] = useState("");
    const [closing, setClosing] = useState<string | null>(null);
    const all = useMemo(() => list.data?.connections ?? [], [list.data]);
    const rows = useMemo(() => {
        const needle = search.trim().toLowerCase();
        return needle ? all.filter((row) => `${row.userName ?? ""} ${row.appName}`.toLowerCase().includes(needle)) : all;
    }, [all, search]);
    // Kept, but refused on every request until the app is ticked again.
    const isOff = (row: Connection) => !overview.settings.allowedAppIds.includes(row.appId) || !overview.apps.some((app) => app.id === row.appId && app.isActive);

    const disconnect = async (row: Connection) => {
        const who = row.userName ?? "this person";
        if (!(await confirm({ title: `Disconnect ${row.appName} for ${who}?`, description: "It stops working at once. They can connect again while their access is on.", confirmLabel: "Disconnect", destructive: true }))) return;
        setClosing(row.id);
        try {
            await apiFetch(`/settings/ai-apps/connections/${encodeURIComponent(row.id)}`, { method: "DELETE" });
            toast.success(`${row.appName} disconnected for ${who}`);
        } catch (error) {
            toast.error((error as Error)?.message || "The connection couldn't be closed");
        } finally {
            setClosing(null);
            list.retry();
        }
    };

    const appCell = (row: Connection) => <span className="flex min-w-0 items-center gap-2"><span className="truncate">{row.appName}</span>{isOff(row) ? <StatusBadge tone="neutral">App is off</StatusBadge> : null}</span>;
    const columns: ColumnDef<Connection, any>[] = [
        { id: "person", accessorFn: (row) => row.userName ?? "", header: "Person", size: 220, enableSorting: true, cell: ({ row }) => <span className="block truncate font-medium" title={row.original.userName ?? undefined}>{row.original.userName ?? "No name"}</span> },
        { id: "app", accessorKey: "appName", header: "App", size: 200, enableSorting: true, cell: ({ row }) => appCell(row.original) },
        { id: "used", accessorFn: (row) => row.lastUsedAt ?? "", header: "Last used", size: 180, enableSorting: true, cell: ({ row }) => <span title={row.original.lastUsedAt ? formatWorkspaceDateTime(row.original.lastUsedAt) : undefined}>{lastUsed(row.original)}</span> },
        { id: "since", accessorKey: "createdAt", header: "Connected on", size: 175, enableSorting: true, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums">{formatWorkspaceDateTime(row.original.createdAt)}</span> },
        { id: "ends", accessorKey: "expiresAt", header: "Ends on", size: 130, enableSorting: true, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums">{formatWorkspaceDate(row.original.expiresAt)}</span> },
        { id: "close", header: () => <span className="sr-only">Disconnect</span>, meta: { label: "Disconnect" }, size: 120, cell: ({ row }) => <Button size="xs" variant="outline" disabled={closing !== null} isLoading={closing === row.original.id} aria-label={`Disconnect ${row.original.appName} for ${row.original.userName ?? "this person"}`} onClick={() => void disconnect(row.original)}>Disconnect</Button> },
    ];

    return (
        <div className="space-y-2">
            <DataTable
                columns={columns}
                data={rows}
                getRowId={(row) => row.id}
                loading={list.loading && !list.data}
                error={list.failed ? "We couldn't load the connections." : null}
                onRetry={list.retry}
                clientSort
                fixedLayout
                storageKey="ai-apps-connections"
                toolbarActions={<ListToolbar search={{ value: search, onChange: setSearch, placeholder: "Search person or app", label: "Search connections" }} />}
                mobileCard={(row) => (
                    <span className="block space-y-1.5 text-sm">
                        <span className="block break-words font-medium">{row.userName ?? "No name"}</span>
                        {appCell(row)}
                        <span className="block text-xs text-muted-foreground">Last used: {lastUsed(row)} · Ends on {formatWorkspaceDate(row.expiresAt)}</span>
                        <Button size="sm" variant="outline" disabled={closing !== null} isLoading={closing === row.id} onClick={() => void disconnect(row)}>Disconnect</Button>
                    </span>
                )}
                emptyState={search ? { title: "Nothing matches", description: "Try another name or app.", kind: "no-match", action: <Button variant="outline" onClick={() => setSearch("")}>Clear search</Button> }
                    : { title: "No open connections", description: "When someone connects an AI app to the CRM, it shows here.", icon: <Plug /> }}
            />
            {all.length >= MOST_SHOWN ? <p className="text-sm text-muted-foreground">Showing the {MOST_SHOWN} connections used most recently. Turn a person off under People to close all of theirs.</p> : null}
        </div>
    );
}
