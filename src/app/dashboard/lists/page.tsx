"use client";

import { PageHeader } from "@/components/layout/page-header";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useRouter } from "next/navigation";
import { ColumnDef } from "@tanstack/react-table";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { useLeadSources } from "@/components/leads/use-lead-sources";
import { ListFilter, ListPlus, Plus } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { toast } from "sonner";
import { DataTable } from "@/components/ui/data-table";
import { StatusBadge } from "@/components/common/status-badge";
import { ListToolbar } from "@/components/common/list-toolbar";
import { useListActions } from "@/components/lists/use-list-actions";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { plural } from "@/lib/bulk-selection";
import { NEXT_TASK_OPTIONS } from "@/lib/next-task";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StandardDialog } from "@/components/common/standard-dialog";
import { AdvancedFilterDrawer, FilterGroup } from "@/components/filters/advanced-filter-drawer";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { FilterField } from "@/types/filters";

const LEAD_FILTER_FIELDS: FilterField[] = [
    { label: "Name", key: "name", type: "text" },
    { label: "Email", key: "email", type: "text" },
    {
        label: "Status",
        key: "status",
        type: "select",
        options: [],
    },
    { label: "Source", key: "source", type: "text" },
    { label: "Score", key: "score", type: "number" },
    { label: "Created", key: "createdAt", type: "date" },
    { label: "Last activity", key: "lastActivityAt", type: "date" },
    { label: "Next task", key: "nextTaskState", type: "select", options: NEXT_TASK_OPTIONS },
    { label: "Tags", key: "tags", type: "tags" },
];

type LeadListSummary = {
    id: string;
    name: string;
    description?: string | null;
    type: "SMART" | "STATIC";
    count?: number;
    createdBy?: string | null;
    isActive?: boolean;
    updatedAt?: string;
    createdAt?: string;
};

function ListTypeBadge({ type }: { type: LeadListSummary["type"] }) {
    return <StatusBadge tone={type === "SMART" ? "info" : "neutral"} label={type === "SMART" ? "Smart" : "Static"} />;
}

export default function LeadListsPage() {
    const router = useRouter();
    const mountedRef = useRef(false);
    const [lists, setLists] = useState<LeadListSummary[]>([]);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [open, setOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const [filterOpen, setFilterOpen] = useState(false);
    const leadSources = useLeadSources(filterOpen);
    const [form, setForm] = useState({ name: "", description: "", type: "SMART" });
    const [filters, setFilters] = useState<FilterGroup[]>([]);
    // The workspace's statuses; an archived one this list still filters on stays, marked.
    const statusOptions = useLeadStatusOptions(filters);
    const leadFilterFields = useMemo(() => LEAD_FILTER_FIELDS.map((field) => (field.key === "status" ? { ...field, options: statusOptions } : field)), [statusOptions]);
    const [search, setSearch] = useState("");
    const [typeFilter, setTypeFilter] = useState<"ALL" | "SMART" | "STATIC">("ALL");
    const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: 25 });

    const fetchLists = useCallback(async () => {
        if (mountedRef.current) {
            setLoading(true);
            setFetchError(null);
        }
        try {
            const data = await apiFetch("/lead-lists");
            if (mountedRef.current) {
                setLists(Array.isArray(data) ? data : []);
            }
        } catch {
            if (mountedRef.current) {
                setFetchError("The lists couldn't be loaded.");
            }
        } finally {
            if (mountedRef.current) {
                setLoading(false);
            }
        }
    }, []);

    const listActions = useListActions({ onRenamed: fetchLists, onDeleted: fetchLists });

    useEffect(() => {
        mountedRef.current = true;
        fetchLists();
        return () => {
            mountedRef.current = false;
        };
    }, [fetchLists]);

    // Lets the global create menu (header.tsx) open this page's own real "New list" dialog on
    // load -- read via window.location, not next/navigation's useSearchParams, matching this
    // app's existing convention (views/page.tsx, tasks/page.tsx) since this page isn't wrapped
    // in a Suspense boundary.
    useEffect(() => {
        if (new URLSearchParams(window.location.search).get("create") === "1") {
            setOpen(true);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const createList = async () => {
        if (!form.name.trim()) {
            toast.error("Give the list a name");
            return;
        }
        setSaving(true);
        try {
            await apiFetch("/lead-lists", {
                method: "POST",
                body: JSON.stringify({
                    ...form,
                    filters: form.type === "SMART" ? filters : [],
                }),
            });
            toast.success("List created");
            setOpen(false);
            setForm({ name: "", description: "", type: "SMART" });
            setFilters([]);
            fetchLists();
        } catch {
            toast.error("The list couldn't be created");
        } finally {
            setSaving(false);
        }
    };

    const typeCounts = useMemo(() => ({
        ALL: lists.length,
        SMART: lists.filter((list) => list.type === "SMART").length,
        STATIC: lists.filter((list) => list.type === "STATIC").length,
    }), [lists]);
    const filteredLists = useMemo(() => {
        const term = search.trim().toLowerCase();
        return lists.filter((list) => {
            if (typeFilter !== "ALL" && list.type !== typeFilter) return false;
            if (!term) return true;
            return `${list.name} ${list.description ?? ""}`.toLowerCase().includes(term);
        });
    }, [lists, search, typeFilter]);

    useEffect(() => {
        setPagination((current) => ({ ...current, pageIndex: 0 }));
    }, [search, typeFilter]);

    const paginatedLists = useMemo(() => {
        const start = pagination.pageIndex * pagination.pageSize;
        return filteredLists.slice(start, start + pagination.pageSize);
    }, [filteredLists, pagination]);

    const columns = useMemo<ColumnDef<LeadListSummary, any>[]>(() => [
        {
            accessorKey: "name",
            header: "List",
            size: 320,
            cell: ({ row }) => (
                <div className="min-w-0">
                    <HoverLink
                        href={`/dashboard/lists/${row.original.id}`}
                        className="font-medium hover:underline"
                        onClick={(event) => event.stopPropagation()}
                    >
                        {row.original.name}
                    </HoverLink>
                    {row.original.description ? <span className="ml-2 text-muted-foreground">{row.original.description}</span> : null}
                </div>
            ),
        },
        {
            accessorKey: "type",
            header: "Type",
            size: 130,
            cell: ({ row }) => <ListTypeBadge type={row.original.type} />,
        },
        {
            accessorKey: "count",
            header: "Leads",
            size: 100,
            cell: ({ row }) => <span className="tabular-nums">{(row.original.count ?? 0).toLocaleString()}</span>,
        },
        {
            accessorKey: "updatedAt",
            header: "Last changed",
            size: 180,
            cell: ({ row }) => row.original.updatedAt
                ? <span className="text-muted-foreground">{formatWorkspaceDateTime(row.original.updatedAt)}</span>
                : <span className="text-muted-foreground">—</span>,
        },
    ], []);

    const conditionCount = filters.reduce((sum, group) => sum + group.conditions.length, 0);
    const narrowed = !!search.trim() || typeFilter !== "ALL";

    return (
        <div className={PAGE_WIDE}>
            <PageHeader
                title="Lists"
                description="Smart lists fill themselves from filters. Static lists hold the leads you pick."
                primaryAction={<Button onClick={() => setOpen(true)}><Plus className="size-4" />New list</Button>}
            />

            <DataTable exportName="Lead lists"
                className="border"
                storageKey="lead-lists-table"
                data={paginatedLists}
                columns={columns}
                loading={loading}
                error={fetchError}
                onRetry={fetchLists}
                getRowId={(row) => row.id}
                totalItems={filteredLists.length}
                pageIndex={pagination.pageIndex}
                pageSize={pagination.pageSize}
                pageSizeOptions={[25, 50, 100]}
                onPaginationChange={setPagination}
                onRowClick={(row) => router.push(`/dashboard/lists/${row.id}`)}
                rowActions={(list) => {
                    const rights = listActions.rightsFor(list);
                    if (!rights.rename && !rights.remove) return null;
                    return (
                        <RowActionsMenu
                            label={`More actions for ${list.name}`}
                            actions={[
                                ...(rights.rename ? [{ key: "rename", label: "Rename", onSelect: () => listActions.rename(list) }] : []),
                                ...(rights.remove ? [{ key: "delete", label: "Delete", destructive: true, onSelect: () => void listActions.remove(list) }] : []),
                            ]}
                        />
                    );
                }}
                toolbarActions={
                    <ListToolbar
                        search={{ value: search, onChange: setSearch, placeholder: "Search lists", label: "Search lists" }}
                        quickFilters={[
                            { value: "ALL", label: "All", count: loading || fetchError ? undefined : typeCounts.ALL },
                            { value: "SMART", label: "Smart", count: loading || fetchError ? undefined : typeCounts.SMART },
                            { value: "STATIC", label: "Static", count: loading || fetchError ? undefined : typeCounts.STATIC },
                        ]}
                        quickFilter={typeFilter}
                        onQuickFilterChange={setTypeFilter}
                    />
                }
                mobileCard={(list) => (
                    <div className="space-y-1">
                        <div className="flex items-start justify-between gap-2">
                            <span className="min-w-0 break-words font-medium">{list.name}</span>
                            <ListTypeBadge type={list.type} />
                        </div>
                        {list.description ? <div className="truncate text-sm text-muted-foreground">{list.description}</div> : null}
                        <div className="text-xs text-muted-foreground">{plural(list.count ?? 0, "lead", "leads")}</div>
                    </div>
                )}
                emptyState={narrowed ? {
                    title: "No lists match",
                    description: "Try another search or type.",
                    kind: "no-match",
                    action: <Button variant="outline" onClick={() => { setSearch(""); setTypeFilter("ALL"); }}>Clear search and type</Button>,
                } : {
                    icon: <ListFilter className="size-10 text-muted-foreground opacity-50" />,
                    title: "No lists yet",
                    description: "Group leads to call, message or export them together.",
                    action: <Button onClick={() => setOpen(true)}>New list</Button>,
                }}
            />

            <StandardDialog
                open={open}
                onClose={() => setOpen(false)}
                title="New list"
                icon={<ListPlus className="size-5" />}
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
                        <Button onClick={createList} disabled={saving}>{saving ? "Creating…" : "Create list"}</Button>
                    </>
                }
            >
                <div className="space-y-4">
                    <div className="space-y-2">
                        <Label htmlFor="list-name">Name</Label>
                        <Input id="list-name" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
                    </div>
                    <div className="space-y-2">
                        <Label htmlFor="list-description">Description (optional)</Label>
                        <Input id="list-description" value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} />
                    </div>
                    <div className="space-y-2">
                        <Label htmlFor="list-type">Type</Label>
                        <Select value={form.type} onValueChange={(value) => setForm({ ...form, type: value })}>
                            <SelectTrigger id="list-type" className="w-full">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="SMART">Smart: fills itself from filters</SelectItem>
                                <SelectItem value="STATIC">Static: you pick the leads</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                    {form.type === "SMART" && (
                        <div className="flex flex-wrap items-center gap-2">
                            <Button variant="outline" size="sm" onClick={() => setFilterOpen(true)}>{conditionCount ? "Change filters" : "Choose filters"}</Button>
                            <span className="text-sm text-muted-foreground">{conditionCount ? plural(conditionCount, "filter", "filters") : "Without filters, every lead is in the list."}</span>
                        </div>
                    )}
                </div>
            </StandardDialog>

            {listActions.dialog}

            <AdvancedFilterDrawer
                open={filterOpen}
                onClose={() => setFilterOpen(false)}
                initialGroups={filters}
                storageKey="lists"
                suggestions={{ source: leadSources }}
                previewCount={async (groups) => {
                    const nonEmpty = groups
                        .map((group) => ({ ...group, conditions: group.conditions.filter((condition) => condition.field) }))
                        .filter((group) => group.conditions.length > 0);
                    const params = new URLSearchParams({ page: "1", limit: "1" });
                    if (nonEmpty.length) params.set("filters", JSON.stringify(nonEmpty));
                    const response = await apiFetch<{ meta?: { total: number } } | any[]>(`/leads?${params.toString()}`);
                    return Array.isArray(response) ? response.length : response.meta?.total ?? 0;
                }}
                fields={leadFilterFields}
                onApply={setFilters}
            />
        </div>
    );
}
