"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { PanelsTopLeft, Plus } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { RowActionsMenu, type RowAction } from "@/components/communications/shared/row-actions-menu";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { packOf } from "@/lib/portals/packs";
import { PortalInterviews } from "../interviews/portal-interviews";
import { PortalSubmissions } from "../submissions/portal-submissions";
import { portalApi, saidBy, type PortalCan, type PortalRow } from "../portal-api";
import { NewPortalWindow } from "./new-portal-window";
import { DELETE_WORDS, plainAddress, PortalState } from "./portal-words";

const NONE: PortalRow[] = [];
const TABS = [{ value: "portals", label: "Portals" }, { value: "submissions", label: "Submissions" }, { value: "interviews", label: "Interviews" }] as const;
export function PortalsPage() {
    const router = useRouter(), confirm = useConfirm(), [tab, setTab] = usePageTab<(typeof TABS)[number]["value"]>(TABS, "portals");
    const [answer, setAnswer] = useState<{ portals: PortalRow[]; can: PortalCan } | null>(null), [error, setError] = useState<string | null>(null), [round, setRound] = useState(0), [adding, setAdding] = useState<{ copyOf?: PortalRow } | null>(null);
    useEffect(() => {
        let left = false;
        portalApi.list().then((loaded) => { if (!left) { setAnswer(loaded); setError(null); } }).catch((problem) => { if (!left) setError(saidBy(problem)); });
        return () => { left = true; };
    }, [round]);
    const reload = useCallback(() => setRound((now) => now + 1), []), portals = answer?.portals ?? NONE, can = answer?.can;
    const remove = async (portal: PortalRow) => {
        if (!(await confirm(DELETE_WORDS(portal.name)))) return;
        try { await portalApi.remove(portal.id); toast.success("Portal deleted"); } catch (problem) { toast.error(saidBy(problem)); }
        reload();
    };
    const actionsOf = (portal: PortalRow): RowAction[] => [
        { key: "design", label: can?.build ? "Open the builder" : "Look at the pages", onSelect: () => router.push(`/dashboard/portals/${portal.id}/design`) },
        ...(portal.liveAddress ? [{ key: "visit", label: "Visit the live portal", onSelect: () => { window.open(portal.liveAddress!, "_blank", "noopener"); } }] : []),
        ...(can?.build ? [{ key: "copy", label: "Copy", onSelect: () => setAdding({ copyOf: portal }) }] : []),
        ...(can?.publishLive ? [{ key: "delete", label: "Delete", destructive: true, onSelect: () => void remove(portal) }] : []),
    ];
    const columns = useMemo<ColumnDef<PortalRow, unknown>[]>(() => [
        { accessorKey: "name", header: "Portal", enableSorting: true, size: 260, cell: ({ row: { original: portal } }) => <span className="block truncate text-sm font-medium">{portal.name}</span> },
        { id: "pack", header: "For", size: 120, accessorFn: (portal) => packOf(portal.packKey).label },
        { id: "state", header: "State", size: 150, cell: ({ row: { original: portal } }) => <PortalState status={portal.status} live={portal.liveVersion} /> },
        { id: "staging", header: "Staging", size: 110, cell: ({ row: { original: portal } }) => portal.stagingVersion ? `Version ${portal.stagingVersion}` : "—" },
        { id: "address", header: "Web address", size: 220, cell: ({ row: { original: portal } }) => portal.liveAddress ? <a href={portal.liveAddress} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()} className="block truncate text-primary hover:underline">{plainAddress(portal.liveAddress)}</a> : "—" },
        { accessorKey: "openSubmissions", header: "Open submissions", enableSorting: true, size: 130, cell: ({ row: { original: portal } }) => <span className="tabular-nums">{portal.openSubmissions.toLocaleString()} of {portal.submissions.toLocaleString()}</span> },
        { accessorKey: "draftUpdatedAt", header: "Last changed", enableSorting: true, size: 190, cell: ({ row: { original: portal } }) => <span className="block truncate" title={formatWorkspaceDateTime(portal.draftUpdatedAt)}>{formatWorkspaceRelativeTime(portal.draftUpdatedAt)}{portal.draftUpdatedBy ? ` by ${portal.draftUpdatedBy}` : ""}</span> },
    ], []);
    const add = can?.build ? <Button type="button" onClick={() => setAdding({})}><Plus />New portal</Button> : undefined;
    return (
        <div className={PAGE_WIDE}>
            <PageHeader title="Portals" description="Your own websites where people apply, send requests, add files, pay and follow what happens." primaryAction={add} />
            <PageTabs tabs={TABS} value={tab} onChange={setTab} label="Portals" className="mb-3" />
            <div role="tabpanel" aria-labelledby={`tab-${tab}`}>
            {tab === "submissions" ? <PortalSubmissions /> : tab === "interviews" ? <PortalInterviews /> : <DataTable
                columns={columns} data={portals} getRowId={(portal) => portal.id} loading={!answer && !error} error={answer ? null : error} onRetry={reload} storageKey="portals" clientSort
                onRowClick={(portal) => router.push(`/dashboard/portals/${portal.id}`)} rowActions={(portal) => <RowActionsMenu label={`Actions for ${portal.name}`} actions={actionsOf(portal)} />}
                emptyState={{ icon: <PanelsTopLeft />, title: "No portals yet", description: can?.build ? "Make your first one: it starts with pages and a form that work." : "Somebody who may build portals can make the first one.", action: can?.build ? <Button type="button" variant="outline" onClick={() => setAdding({})}><Plus />New portal</Button> : undefined }}
                mobileCard={(portal) => <div className="min-w-0 space-y-1"><div className="flex items-center justify-between gap-2"><span className="min-w-0 truncate text-sm font-medium">{portal.name}</span><PortalState status={portal.status} live={portal.liveVersion} /></div><p className="truncate text-xs text-muted-foreground">{packOf(portal.packKey).label}, {portal.openSubmissions.toLocaleString()} open {portal.openSubmissions === 1 ? "submission" : "submissions"}</p></div>}
            />}
            </div>
            {adding ? <NewPortalWindow portals={portals} copyOf={adding.copyOf} onClose={() => setAdding(null)} /> : null}
        </div>
    );
}
