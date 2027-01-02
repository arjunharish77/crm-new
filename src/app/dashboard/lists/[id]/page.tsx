"use client";

import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";

import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { LeadStatusBadge } from "@/components/leads/lead-status";
import { useCallback, useEffect, useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useParams, useRouter } from "next/navigation";
import { ListToolbar } from "@/components/common/list-toolbar";
import { useListActions } from "@/components/lists/use-list-actions";
import { StatusBadge } from "@/components/common/status-badge";
import { IconButton } from "@/components/ui/icon-button";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { ColumnDef } from "@tanstack/react-table";
import { AudioLines, Check, Pencil, Plus, RefreshCw, SearchX, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { listErrorMessage } from "@/lib/error-utils";
import { apiFetch } from "@/lib/api";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { useLatest } from "@/hooks/use-latest";
import { useRecordAccess } from "@/hooks/use-record-access";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { DataTable } from "@/components/ui/data-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { StandardDialog } from "@/components/common/standard-dialog";
import { BulkActionsToolbar } from "@/components/bulk-actions/bulk-toolbar";
import { CallWithVoiceBotDialog, useVoiceBotCalling } from "@/components/voice-bots/call-with-voice-bot";
import { fetchMatchingIds, plural } from "@/lib/bulk-selection";
import { formatWorkspaceDate } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { useRecordTitle } from "@/components/app-states/page-title";
import { useConfirm } from "@/components/common/dialogs-provider";
import { PhoneText } from "@/components/common/phone-text";

type LeadRecord = {
    id: string;
    name: string;
    email?: string | null;
    phone?: string | null;
    company?: string | null;
    source?: string | null;
    status?: string | null;
    score?: number | null;
    createdAt?: string;
    updatedAt?: string;
};

type LeadListDetail = {
    id: string;
    name: string;
    description?: string | null;
    type: "SMART" | "STATIC";
    // One page of the list's leads (searched and paged on the server, Section 8 #4).
    leads: LeadRecord[];
    // Leads matching the search that this person can see, across all pages.
    total: number;
    count: number;
    // Members this user can't see (record access); counted, not shown.
    hiddenCount?: number;
    createdBy?: string | null;
    updatedAt?: string;
};

export default function LeadListDetailPage() {
    const confirm = useConfirm();
    const params = useParams<{ id: string }>();
    const listId = params.id;
    const { can } = useRecordAccess();
    const [list, setList] = useState<LeadListDetail | null>(null);
    useRecordTitle(list?.name);
    const [leadsLoading, setLeadsLoading] = useState(false);
    const [leadsError, setLeadsError] = useState<string | null>(null);
    const [allLeads, setAllLeads] = useState<LeadRecord[]>([]);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [addOpen, setAddOpen] = useState(false);
    const [selectedToAdd, setSelectedToAdd] = useState<LeadRecord[]>([]);
    const [search, setSearch] = useState("");
    const [selectedRows, setSelectedRows] = useState<string[]>([]);
    const voiceBotCalling = useVoiceBotCalling();
    const [voiceBotOpen, setVoiceBotOpen] = useState(false);
    const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: 25 });

    const debouncedSearch = useDebouncedValue(search.trim(), 250);
    const nextListSignal = useAbortableRequest();
    const fetchList = useCallback(async () => {
        const signal = nextListSignal();
        setLoading(true);
        setFetchError(null);
        try {
            const params = new URLSearchParams({ page: String(pagination.pageIndex + 1), limit: String(pagination.pageSize) });
            if (debouncedSearch) params.set("q", debouncedSearch);
            const data = await apiFetch<LeadListDetail>(`/lead-lists/${listId}?${params.toString()}`, { signal });
            setList(data);
        } catch (error) {
            if (!signal.aborted) setFetchError(listErrorMessage(error, "This list couldn't be loaded."));
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    }, [listId, pagination.pageIndex, pagination.pageSize, debouncedSearch, nextListSignal]);

    // After a change: the page and search that are open by then.
    const latestFetchList = useLatest(fetchList);
    const router = useRouter();
    const listActions = useListActions({ onRenamed: () => void latestFetchList.current(), onDeleted: () => router.replace("/dashboard/lists") });
    const rights = listActions.rightsFor(list);

    // The add picker searches on the server, 50 at a time (UI/UX plan §5.9: it loaded 5,000 leads).
    const [leadSearch, setLeadSearch] = useState("");
    const debouncedLeadSearch = useDebouncedValue(leadSearch.trim(), 250);
    const nextLeadsSignal = useAbortableRequest();
    const fetchAllLeads = useCallback(async () => {
        const signal = nextLeadsSignal();
        setLeadsLoading(true);
        setLeadsError(null);
        try {
            const params = new URLSearchParams({ page: "1", limit: "50" });
            if (debouncedLeadSearch) params.set("q", debouncedLeadSearch);
            const response = await apiFetch<any>(`/leads?${params.toString()}`, { signal });
            setAllLeads(Array.isArray(response) ? response : response.data ?? []);
        } catch {
            if (!signal.aborted) setLeadsError("Leads couldn't be loaded.");
        } finally {
            if (!signal.aborted) setLeadsLoading(false);
        }
    }, [debouncedLeadSearch, nextLeadsSignal]);

    useEffect(() => {
        fetchList();
    }, [fetchList]);

    useEffect(() => {
        if (addOpen) fetchAllLeads();
    }, [addOpen, fetchAllLeads]);

    // Only this page's leads are known here; picking one that is already in the list is harmless
    // (the server skips it and says how many were added).
    const existingLeadIds = useMemo(() => new Set((list?.leads ?? []).map((lead) => lead.id)), [list?.leads]);
    const addableLeads = useMemo(() => allLeads.filter((lead) => !existingLeadIds.has(lead.id)), [allLeads, existingLeadIds]);

    useEffect(() => {
        setPagination((current) => (current.pageIndex === 0 ? current : { ...current, pageIndex: 0 }));
    }, [debouncedSearch, listId]);

    const addLeads = async () => {
        const leadIds = selectedToAdd.map((lead) => lead.id);
        if (leadIds.length === 0) {
            toast.error("Choose at least one lead");
            return;
        }
        try {
            const result = await apiFetch<{ addedLeadIds?: string[] }>(`/lead-lists/${listId}/members`, {
                method: "POST",
                body: JSON.stringify({ leadIds }),
            });
            const added = Array.isArray(result?.addedLeadIds) ? result.addedLeadIds.length : leadIds.length;
            const already = leadIds.length - added;
            toast.success(`${added} lead${added === 1 ? "" : "s"} added${already ? ` (${already} already in the list)` : ""}`);
            setAddOpen(false);
            setSelectedToAdd([]);
            void latestFetchList.current();
        } catch {
            toast.error("The leads couldn't be added");
        }
    };

    const removeLead = async (leadId: string) => {
        if (!(await confirm({ title: "Remove this lead from the list?", description: "The lead itself isn't deleted.", confirmLabel: "Remove", destructive: true }))) return;
        try {
            await apiFetch(`/lead-lists/${listId}/members/${leadId}`, { method: "DELETE" });
            toast.success("Lead removed from list");
            setSelectedRows((current) => current.filter((id) => id !== leadId));
            void latestFetchList.current();
        } catch {
            toast.error("The lead couldn't be removed");
        }
    };

    const removeSelected = async () => {
        if (!list || list.type !== "STATIC" || selectedRows.length === 0) return;
        if (!(await confirm({ title: `Remove ${selectedRows.length} lead${selectedRows.length === 1 ? "" : "s"} from this list?`, description: "The leads themselves aren't deleted.", confirmLabel: "Remove", destructive: true }))) return;
        try {
            await Promise.all(selectedRows.map((leadId) => apiFetch(`/lead-lists/${listId}/members/${leadId}`, { method: "DELETE" })));
            toast.success("Selected leads removed");
            setSelectedRows([]);
            void latestFetchList.current();
        } catch {
            toast.error("The selected leads couldn't be removed");
        }
    };

    const columns = useMemo<ColumnDef<LeadRecord, any>[]>(() => [
        {
            accessorKey: "name",
            header: "Name",
            size: 240,
            cell: ({ row }) => (
                <HoverLink
                    href={`/dashboard/leads/${row.original.id}`}
                    className="font-medium hover:underline"
                    onClick={(event) => event.stopPropagation()}
                >
                    {row.original.name || "Unnamed lead"}
                </HoverLink>
            ),
        },
        {
            accessorKey: "email",
            header: "Email",
            size: 210,
            cell: ({ row }) => <span className="text-sm text-muted-foreground">{row.original.email || "—"}</span>,
        },
        {
            accessorKey: "phone",
            header: "Phone",
            size: 150,
            cell: ({ row }) => <span className="text-sm text-muted-foreground">{row.original.phone ? <PhoneText value={row.original.phone} /> : "—"}</span>,
        },
        {
            accessorKey: "company",
            header: "Company",
            size: 160,
            cell: ({ row }) => <span className="text-sm text-muted-foreground">{row.original.company || "—"}</span>,
        },
        {
            accessorKey: "status",
            header: "Status",
            size: 130,
            cell: ({ row }) => <LeadStatusBadge value={row.original.status} />,
        },
        {
            accessorKey: "source",
            header: "Source",
            size: 130,
            cell: ({ row }) => <span className="text-sm text-muted-foreground">{row.original.source || "—"}</span>,
        },
        {
            accessorKey: "createdAt",
            header: "Created",
            size: 160,
            cell: ({ row }) => (
                <span className="text-sm text-muted-foreground">
                    {row.original.createdAt ? formatWorkspaceDate(row.original.createdAt) : "—"}
                </span>
            ),
        },
    ], []);

    if (fetchError && !list) return (
        <div className={PAGE_WIDE}>
            <PageHeader title="List" backHref="/dashboard/lists" backLabel="Lists" />
            <ErrorState description={fetchError} onRetry={fetchList} />
        </div>
    );

    // Everyone in the list this person can see (the bot calls them all, not just this page).
    const visibleCount = Math.max(0, (list?.count ?? 0) - (list?.hiddenCount ?? 0));

    const removeButton = (lead: LeadRecord) => list?.type === "STATIC" ? (
        <IconButton label={`Remove ${lead.name || "this lead"} from the list`} variant="ghost" size="icon-sm" onClick={() => removeLead(lead.id)}>
            <X className="size-4" />
        </IconButton>
    ) : null;

    return (
        <div className={PAGE_WIDE}>
            <div className="space-y-3">
                <PageHeader
                    title={list?.name ?? "List"}
                    description={list?.description || undefined}
                    backHref="/dashboard/lists"
                    backLabel="Lists"
                    meta={list ? (
                        <>
                            <StatusBadge tone={list.type === "SMART" ? "info" : "neutral"} label={list.type === "SMART" ? "Smart" : "Static"} />
                            <span>{plural(list.count ?? 0, "lead", "leads")}</span>
                            <span>{list.type === "SMART" ? "Fills itself from its filters" : "Holds the leads you add"}</span>
                        </>
                    ) : undefined}
                    secondaryActions={<>
                        {voiceBotCalling.canBulkCall && visibleCount > 0 ? (
                            <Button variant="outline" onClick={() => setVoiceBotOpen(true)}>
                                <AudioLines className="size-4" />
                                Call with voice bot
                            </Button>
                        ) : null}
                        {can("leads", "export") && visibleCount > 0 ? <QueueExportButton moduleName="LEADS" filters={{ leadListId: listId, q: debouncedSearch || null }} /> : null}
                    </>}
                    menuItems={list ? [
                        ...(rights.rename ? [{ label: "Rename", icon: <Pencil className="size-4" />, onSelect: () => listActions.rename(list) }] : []),
                        ...(rights.remove ? [{ label: "Delete list", icon: <Trash2 className="size-4" />, destructive: true, onSelect: () => void listActions.remove(list) }] : []),
                    ] : undefined}
                    primaryAction={list?.type === "STATIC" ? (
                        <Button onClick={() => setAddOpen(true)}>
                            <Plus className="size-4" />
                            Add leads
                        </Button>
                    ) : null}
                />

                {/* The count covers every member; say why some aren't listed (never look complete when it isn't). */}
                {list?.hiddenCount ? (
                    <p role="status" className="rounded-lg border bg-muted px-3 py-2 text-sm">
                        {`${list.hiddenCount.toLocaleString()} of the ${list.count.toLocaleString()} leads in this list aren't shown because your role can't see them.`}
                    </p>
                ) : null}

                {/* Until the list first arrives a placeholder stands in for the table. The heading above
                    grows when the name, description and counts come in; a table already on screen
                    would be pushed down by that (UI review 23 Dec 2026, S2). Later reloads (search,
                    paging, Refresh) keep the table and its toolbar in place. */}
                {!list ? <TableSkeleton rows={10} columns={8} /> : (
                    <DataTable
                        className="border"
                        storageKey="lead-list-detail-table"
                        data={list?.leads ?? []}
                        columns={columns}
                        loading={loading}
                        error={fetchError}
                        onRetry={fetchList}
                        getRowId={(row) => row.id}
                        enableRowSelection
                        rowSelectionIds={selectedRows}
                        onRowSelectionIdsChange={setSelectedRows}
                        totalItems={list?.total ?? 0}
                        pageIndex={pagination.pageIndex}
                        pageSize={pagination.pageSize}
                        pageSizeOptions={[25, 50, 100]}
                        onPaginationChange={setPagination}
                        rowActions={list?.type === "STATIC" ? removeButton : undefined}
                        toolbarActions={
                            <ListToolbar
                                search={{ value: search, onChange: setSearch, placeholder: "Search leads in this list", label: "Search leads in this list" }}
                                actions={
                                    <Button variant="outline" size="sm" onClick={fetchList} disabled={loading}>
                                        <RefreshCw className={cn("size-4", loading && "animate-spin")} />
                                        Refresh
                                    </Button>
                                }
                            />
                        }
                        mobileCard={(lead) => (
                            <div className="space-y-1">
                                <div className="flex items-start justify-between gap-2">
                                    <HoverLink href={`/dashboard/leads/${lead.id}`} className="min-w-0 break-words font-medium hover:underline">{lead.name || "Unnamed lead"}</HoverLink>
                                    <span className="shrink-0"><LeadStatusBadge value={lead.status} /></span>
                                </div>
                                <div className="truncate text-sm text-muted-foreground">
                                    {lead.company}{lead.company && lead.phone ? " · " : ""}{lead.phone ? <PhoneText value={lead.phone} /> : lead.company ? null : lead.email || "—"}
                                </div>
                            </div>
                        )}
                        emptyState={debouncedSearch ? {
                            icon: <SearchX className="size-10 text-muted-foreground opacity-50" />,
                            title: "No leads match this search",
                            kind: "no-match",
                            action: <Button variant="outline" onClick={() => setSearch("")}>Clear search</Button>,
                        } : list?.type === "STATIC" ? {
                            title: "No leads in this list yet",
                            description: "Add the leads you want to work on together.",
                            action: <Button onClick={() => setAddOpen(true)}>Add leads</Button>,
                        } : {
                            title: "No leads match this list's filters",
                            description: "Leads appear here as soon as they match.",
                        }}
                    />
                )}
            </div>

            {listActions.dialog}

            <CallWithVoiceBotDialog
                open={voiceBotOpen}
                onClose={() => setVoiceBotOpen(false)}
                count={visibleCount}
                noun={["lead", "leads"]}
                resolveTargets={async () => (await fetchMatchingIds(`/lead-lists/${listId}`, "")).map((leadId) => ({ leadId }))}
            />

            <BulkActionsToolbar
                selectedCount={selectedRows.length}
                onClearSelection={() => setSelectedRows([])}
                module="leads"
                onDelete={list?.type === "STATIC" ? removeSelected : undefined}
            />

            <StandardDialog
                open={addOpen}
                onClose={() => setAddOpen(false)}
                title={`Add leads to ${list?.name ?? ""}`}
                maxWidth="md"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setAddOpen(false)}>Cancel</Button>
                        <Button onClick={addLeads} disabled={selectedToAdd.length === 0 || leadsLoading || !!leadsError}>{selectedToAdd.length ? `Add ${plural(selectedToAdd.length, "lead", "leads")}` : "Add leads"}</Button>
                    </>
                }
            >
                <div className="space-y-2">
                    {leadsError && <ErrorState description={leadsError} onRetry={fetchAllLeads} />}
                    <Popover>
                        <PopoverTrigger asChild>
                            <button
                                type="button"
                                className="flex min-h-9 w-full flex-wrap items-center gap-1.5 rounded-md border border-input bg-transparent px-3 py-1.5 text-left text-sm shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                                {selectedToAdd.length === 0 ? (
                                    <span className="text-muted-foreground">Search leads to add</span>
                                ) : (
                                    selectedToAdd.map((lead) => (
                                        <Badge
                                            key={lead.id}
                                            variant="secondary"
                                            className="gap-1"
                                            onClick={(event) => {
                                                event.stopPropagation();
                                                setSelectedToAdd((current) => current.filter((item) => item.id !== lead.id));
                                            }}
                                        >
                                            {lead.name || "Unnamed lead"}
                                            <X className="size-3" />
                                        </Badge>
                                    ))
                                )}
                            </button>
                        </PopoverTrigger>
                        <PopoverContent className="w-[var(--radix-popover-trigger-width)] max-w-[calc(100dvw-2rem)] p-0" align="start">
                            <Command shouldFilter={false}>
                                <CommandInput placeholder="Search leads by name, email or phone…" value={leadSearch} onValueChange={setLeadSearch} />
                                <CommandList>
                                    <CommandEmpty>{leadsLoading ? "Loading leads…" : leadsError || "No leads found."}</CommandEmpty>
                                    <CommandGroup>
                                        {addableLeads.map((lead) => {
                                            const isSelected = selectedToAdd.some((item) => item.id === lead.id);
                                            return (
                                                <CommandItem
                                                    key={lead.id}
                                                    value={`${lead.name || "Unnamed lead"} ${lead.email ?? ""}`}
                                                    onSelect={() => {
                                                        setSelectedToAdd((current) =>
                                                            isSelected
                                                                ? current.filter((item) => item.id !== lead.id)
                                                                : [...current, lead]
                                                        );
                                                    }}
                                                >
                                                    <div className={cn("flex size-4 items-center justify-center rounded-sm border", isSelected ? "border-primary bg-primary text-primary-foreground" : "border-input")}>
                                                        {isSelected ? <Check className="size-3" /> : null}
                                                    </div>
                                                    {lead.name || "Unnamed lead"}{lead.email ? ` (${lead.email})` : ""}
                                                </CommandItem>
                                            );
                                        })}
                                    </CommandGroup>
                                </CommandList>
                            </Command>
                        </PopoverContent>
                    </Popover>
                </div>
            </StandardDialog>
        </div>
    );
}
