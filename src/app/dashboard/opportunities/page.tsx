"use client";

import { buildCustomFieldColumns, customFieldColumnsHidden, customFieldFilterFields, useCustomFieldDefinitions } from "@/components/common/custom-field-columns";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ColumnDef } from "@tanstack/react-table";
import { AudioLines, BarChart3 as AnalyticsIcon, BellOff, Eye, Filter as FilterIcon, History, Kanban as KanbanIcon, List as ListIcon, Mail, MoreHorizontal, Pencil, PencilLine, Phone, Trash2, UserCog } from "lucide-react";
import { CallWithVoiceBotDialog, useVoiceBotCalling } from "@/components/voice-bots/call-with-voice-bot";
import { Opportunity, OpportunityType } from "@/types/opportunities";
import { PaginatedResponse } from "@/types/common";
import { useTeams } from "@/components/records/use-teams";
import { canFilterByOwnerTeam, OWNER_TEAM_FIELD } from "@/lib/owner-team-filter";
import { isPartnerUser } from "@/lib/navigation-access";
import { useAuth } from "@/providers/auth-provider";
import { listErrorMessage } from "@/lib/error-utils";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { DataTable } from "@/components/ui/data-table";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { StandardDialog } from "@/components/common/standard-dialog";
import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import { RecordPicker } from "@/components/common/record-picker";
import { RecordPreviewPopover } from "@/components/common/record-preview-popover";
import { ListToolbar } from "@/components/common/list-toolbar";
import { SelectionBar } from "@/components/common/selection-bar";
import { BulkContactFlagsDialog } from "@/components/leads/bulk-contact-flags-dialog";
import { SegmentedControl } from "@/components/common/page-tabs";
import { StatusBadge } from "@/components/common/status-badge";
import { EmptyState } from "@/components/common/empty-state";
import { useConfirm } from "@/components/common/dialogs-provider";
import { KanbanBoard } from "@/components/opportunities/kanban-board";
import { useStageMove } from "@/components/opportunities/stage-move-dialog";
import dynamic from "next/dynamic";
import { NbaCountChip } from "@/components/next-best-action/nba-count-chip";
import { FeatureGate, useModuleEnabled } from "@/components/auth/feature-gate";
import { AdvancedFilterDrawer, FilterGroup } from "@/components/filters/advanced-filter-drawer";
import { FilterConfig, FilterField } from "@/types/filters";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { ImportButton } from "@/components/imports/import-button";
import { ContextualFormsPanel } from "@/components/forms/contextual-forms-panel";
import { isAbortError, useAbortableRequest } from "@/hooks/use-abortable-request";
import { useUrlState } from "@/hooks/use-url-state";
import { useUrlPaging } from "@/hooks/use-url-paging";
import { useListScrollRestore } from "@/components/records/use-list-url";
import { useCanAnyType, useRecordAccess } from "@/hooks/use-record-access";
import { getSavedViewMode, saveViewMode } from "@/lib/workspace-layout";
import { deleteOpportunitiesInBatches, fetchMatchingIds, plural, reassignOwnersInBatches, showBulkResult } from "@/lib/bulk-selection";
import { chipsFromGroups, groupsToFilterConfig, groupsToQuery, parseGroups } from "@/lib/filter-groups";
import { useRecordsChanged } from "@/lib/records-events";
import { storageGet, storageRemove, storageSet } from "@/lib/storage";
import { formatWorkspaceDate, isPastDate } from "@/lib/date-format";
import { formatCount, formatMoney } from "@/lib/display/format";
import { withoutModelScoreFields } from "@/lib/display/score";
import { statusDisplay } from "@/lib/display/status";
import { STAGE_OVERDUE_OPTIONS } from "@/lib/stage-rules";
import { NEXT_TASK_OPTIONS } from "@/lib/next-task";
import { pickableTypes } from "@/lib/type-choices";
import { cn } from "@/lib/utils";
import { CreateOpportunityDialog } from "./create-opportunity-dialog";
import { EditOpportunityDialog } from "./edit-opportunity-dialog";
import { PhoneText } from "@/components/common/phone-text";
import { WhatsAppMenuItem } from "@/components/leads/whatsapp-menu-item";
import { useClickToCall } from "@/hooks/use-click-to-call";
import { useEmailComposer } from "@/components/communications/composer/use-email-composer";
import { EmailComposerDialog } from "@/components/communications/composer/email-composer-dialog";
import { boardTypeToOpen } from "@/components/opportunities/board-type";

// Stage charts load only when someone opens them (round-2 plan P4).
const OpportunityStageAnalytics = dynamic(() => import("@/components/opportunities/opportunity-stage-analytics").then((mod) => mod.OpportunityStageAnalytics), { ssr: false });

// "Update a field" and "Recent bulk changes" are downloaded when first opened.
const BulkFieldUpdateDialog = lazyWindow(() => import("@/components/records/bulk-field-update-dialog").then((loaded) => loaded.BulkFieldUpdateDialog));
const BulkChangesDialog = lazyWindow(() => import("@/components/records/bulk-changes-dialog").then((loaded) => loaded.BulkChangesDialog));

const SELECTED_TYPE_STORAGE_KEY = "unnatify.opportunities.selectedTypeId";
const BOARD_TYPE_STORAGE_KEY = "unnatify.opportunities.boardTypeId";
const VIEWS = ["all", "OPEN", "WON", "LOST"] as const;
type View = (typeof VIEWS)[number];
type Mode = "LIST" | "KANBAN" | "ANALYTICS";
const SORTABLE = ["title", "amount", "stage", "priority", "owner", "expectedCloseDate", "createdAt"];
const DEFAULT_HIDDEN = { leadName: false, phone: false, email: false, pendingNbaCount: false, createdAt: false };

const BAND_DOT: Record<string, string> = {
    success: "bg-status-success-foreground", warning: "bg-status-warning-foreground", danger: "bg-status-danger-foreground",
    info: "bg-status-info-foreground", neutral: "bg-status-neutral-foreground", accent: "bg-status-accent-foreground",
};

// Opportunities list and board (UI/UX plan Phase 2): the same one-row toolbar as Leads, quick
// views Open / Won / Lost (instead of a wall of per-stage chips), ₹ values, the compact Score
// column, row click opens the record, and a board you can drive with the keyboard.
export default function OpportunitiesPage() {
    const router = useRouter();
    const confirm = useConfirm();
    const [stageMoveDialog, askStageMove] = useStageMove();
    const nextFetchSignal = useAbortableRequest();
    const nextCountSignal = useAbortableRequest();
    // Buttons the person can't use are hidden (role module level + permission template actions, per type).
    const { can, canChangeOwner } = useRecordAccess();

    const [search, setSearch] = useUrlState<string>("q", "");
    const [view, setView] = useUrlState<View>("view", "all", { allowed: VIEWS });
    const [sortParam, setSortParam] = useUrlState<string>("sort", "");
    const sort = useMemo(() => {
        const id = sortParam.replace(/^-/, "");
        return SORTABLE.includes(id) ? { id, desc: sortParam.startsWith("-") } : null;
    }, [sortParam]);
    const [mode, setModeState] = useState<Mode>(() => {
        const saved = getSavedViewMode("opportunities");
        return saved === "KANBAN" || saved === "ANALYTICS" ? saved : "LIST";
    });
    const setMode = (next: Mode) => { setModeState(next); saveViewMode("opportunities", next); };

    // Search, filters, type and page are all in the address, so going back from a record shows the same list.
    const [urlFilters, setUrlFilters] = useUrlState<string>("filters", "");
    const filterGroups = useMemo<FilterGroup[]>(() => parseGroups(urlFilters), [urlFilters]);
    const filters = useMemo<FilterConfig>(() => groupsToFilterConfig(filterGroups), [filterGroups]);
    const [filterOpen, setFilterOpen] = useState(false);
    const [data, setData] = useState<Opportunity[]>([]);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [totalItems, setTotalItems] = useState(0);
    const { paging, ready, firstPage, changePaging } = useUrlPaging();
    const [counts, setCounts] = useState<Record<View, number>>({ all: 0, OPEN: 0, WON: 0, LOST: 0 });
    const [opportunityTypes, setOpportunityTypes] = useState<OpportunityType[]>([]);
    const [typesLoaded, setTypesLoaded] = useState(false);
    const [chosenTypeId, setSelectedTypeId] = useUrlState<string>("type", "ALL");
    // The board shows one type at a time: with "All types" chosen it opens the last used type, else the
    // one with the most open deals. The list keeps "All types".
    const [boardTypeId, setBoardTypeId] = useState<string | null>(null);
    const selectedTypeId = mode === "KANBAN" && chosenTypeId === "ALL" ? boardTypeId ?? "ALL" : chosenTypeId;
    const findingBoardType = mode === "KANBAN" && selectedTypeId === "ALL" && (!typesLoaded || opportunityTypes.length > 0);
    const [users, setUsers] = useState<any[]>([]);
    const { user } = useAuth();
    const teamFilterOn = canFilterByOwnerTeam(user);
    const teams = useTeams(teamFilterOn);

    const [selectedRows, setSelectedRows] = useState<string[]>([]);
    const [isAllSelected, setIsAllSelected] = useState(false);
    const [bulkAssignOpen, setBulkAssignOpen] = useState(false);
    const [bulkAssignUserId, setBulkAssignUserId] = useState<string | null>(null);
    const [bulkAssignReason, setBulkAssignReason] = useState("");
    const [bulkBusy, setBulkBusy] = useState(false);
    const [opportunityToEdit, setOpportunityToEdit] = useState<Opportunity | null>(null);
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const { call: placeClickToCall } = useClickToCall();
    const callOpportunity = (opportunity: Opportunity) => void placeClickToCall(opportunity.phone || null, { ...(opportunity.lead ? { leadId: opportunity.leadId } : {}), opportunityId: opportunity.id, label: opportunity.leadName || opportunity.title });
    const [emailTarget, setEmailTarget] = useState<{ opportunity: Opportunity; at: number } | null>(null);
    const listComposer = useEmailComposer("OPPORTUNITY", emailTarget?.opportunity.id ?? null, emailTarget?.opportunity.email ?? null);
    useEffect(() => {
        if (!emailTarget) return;
        listComposer.openComposer().then((reason) => { if (reason) toast.error(reason); });
        // Once per click (the composer itself changes as it loads).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [emailTarget?.at]);

    const filtersWithView = useCallback((viewValue: View) => {
        const groups = parseGroups(urlFilters);
        if (viewValue !== "all") groups.push({ id: "view", logic: "AND", conditions: [{ id: "view", field: "stageCategory", operator: "equals", value: viewValue } as any] });
        return groups.length ? JSON.stringify(groups) : "";
    }, [urlFilters]);

    const listParams = useCallback((extra: Record<string, string> = {}, viewValue: View = view) => {
        const params = new URLSearchParams(extra);
        if (selectedTypeId !== "ALL") params.set("opportunityTypeId", selectedTypeId);
        const applied = filtersWithView(viewValue);
        if (applied) params.set("filters", applied);
        if (search.trim()) params.set("q", search.trim());
        return params;
    }, [selectedTypeId, filtersWithView, search, view]);

    const fetchData = useCallback(async () => {
        if (!ready || findingBoardType) return;
        setLoading(true);
        setFetchError(null);
        const signal = nextFetchSignal();
        try {
            const params = listParams({
                page: mode === "LIST" ? String(paging.page + 1) : "1",
                limit: mode === "LIST" ? String(paging.pageSize) : "500",
            });
            if (sort) { params.set("sort", sort.id); params.set("dir", sort.desc ? "desc" : "asc"); }
            const response = await apiFetch<PaginatedResponse<Opportunity> | Opportunity[]>(`/opportunities?${params.toString()}`, { signal });
            if ('meta' in response && response.data) {
                setData(response.data);
                setTotalItems(response.meta.total);
            } else if (Array.isArray(response)) {
                setData(response);
                setTotalItems(response.length);
            }
        } catch (error) {
            if (isAbortError(error)) return;
            setFetchError(listErrorMessage(error, "Opportunities couldn't be loaded."));
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    }, [listParams, mode, paging, sort, nextFetchSignal, findingBoardType, ready]);
    useEffect(() => { fetchData(); }, [fetchData]);
    useListScrollRestore(!loading && data.length > 0);
    useRecordsChanged(["opportunity"], fetchData);

    // Counts for the quick views, for the current type and search.
    const fetchCounts = useCallback(async () => {
        if (!ready || findingBoardType) return;
        const signal = nextCountSignal();
        const entries = await Promise.all(VIEWS.map(async (value) => {
            try {
                const params = listParams({ page: "1", limit: "1" }, value);
                const response = await apiFetch<PaginatedResponse<Opportunity>>(`/opportunities?${params.toString()}`, { signal });
                return [value, Number(response?.meta?.total ?? 0)] as const;
            } catch {
                return [value, 0] as const;
            }
        }));
        if (!signal.aborted) setCounts(Object.fromEntries(entries) as Record<View, number>);
    }, [listParams, nextCountSignal, findingBoardType, ready]);
    useEffect(() => { fetchCounts(); }, [fetchCounts]);

    // Partners may not list the workspace's people, so they don't ask.
    const canListUsers = !!user && !isPartnerUser(user as Parameters<typeof isPartnerUser>[0]);
    useEffect(() => {
        if (!canListUsers) return;
        apiFetch<any[]>("/users").then((rows) => setUsers(Array.isArray(rows) ? rows : [])).catch(() => undefined);
    }, [canListUsers]);

    useEffect(() => {
        apiFetch<OpportunityType[]>("/opportunity-types").then((rows) => {
            const types = Array.isArray(rows) ? rows : [];
            setOpportunityTypes(types);
            const saved = storageGet(SELECTED_TYPE_STORAGE_KEY);
            // A link with its own type or filters is shown as it is, not with the type used last time.
            const params = new URLSearchParams(window.location.search);
            const linkedType = params.get("type");
            if (linkedType && !types.some((type) => type.id === linkedType)) setSelectedTypeId("ALL");
            const fromLink = params.has("filters") || !!linkedType;
            if (saved && !fromLink && types.some((type) => type.id === saved)) setSelectedTypeId(saved);
        }).catch(() => undefined).finally(() => setTypesLoaded(true));
        // Once, when the page opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        if (mode !== "KANBAN" || chosenTypeId !== "ALL" || boardTypeId || !opportunityTypes.length) return;
        const lastUsed = storageGet(BOARD_TYPE_STORAGE_KEY);
        if (opportunityTypes.length === 1 || opportunityTypes.some((type) => type.id === lastUsed)) {
            setBoardTypeId(boardTypeToOpen(opportunityTypes, lastUsed));
            return;
        }
        let active = true;
        const open = JSON.stringify([{ id: "view", logic: "AND", conditions: [{ id: "view", field: "stageCategory", operator: "equals", value: "OPEN" }] }]);
        Promise.all(opportunityTypes.map((type) => apiFetch<PaginatedResponse<Opportunity>>(`/opportunities?${new URLSearchParams({ page: "1", limit: "1", opportunityTypeId: type.id, filters: open }).toString()}`)
            .then((response) => [type.id, Number(response?.meta?.total ?? 0)] as const)
            .catch(() => [type.id, 0] as const)))
            .then((entries) => { if (active) setBoardTypeId(boardTypeToOpen(opportunityTypes, null, Object.fromEntries(entries))); });
        return () => { active = false; };
    }, [mode, chosenTypeId, boardTypeId, opportunityTypes]);

    const resetPaging = () => {
        firstPage();
        setSelectedRows([]);
        setIsAllSelected(false);
    };

    const handleTypeChange = (value: string) => {
        setSelectedTypeId(value);
        if (value === "ALL") storageRemove(SELECTED_TYPE_STORAGE_KEY);
        else {
            storageSet(SELECTED_TYPE_STORAGE_KEY, value);
            storageSet(BOARD_TYPE_STORAGE_KEY, value);
            setBoardTypeId(value);
        }
        resetPaging();
    };

    const applyFilterGroups = useCallback((groups: FilterGroup[]) => {
        setUrlFilters(groupsToQuery(groups));
        firstPage();
        setSelectedRows([]);
        setIsAllSelected(false);
    }, [setUrlFilters, firstPage]);

    const previewFilterCount = useCallback(async (groups: FilterGroup[]) => {
        const params = new URLSearchParams({ page: "1", limit: "1" });
        if (selectedTypeId !== "ALL") params.set("opportunityTypeId", selectedTypeId);
        const query = groupsToQuery(groups);
        if (query) params.set("filters", query);
        const response = await apiFetch<PaginatedResponse<Opportunity> | Opportunity[]>(`/opportunities?${params.toString()}`);
        return "meta" in response ? response.meta.total : Array.isArray(response) ? response.length : 0;
    }, [selectedTypeId]);

    const selectedType = useMemo(() => opportunityTypes.find((type) => type.id === selectedTypeId) ?? null, [opportunityTypes, selectedTypeId]);
    const allStages = useMemo(() => opportunityTypes.flatMap((type: any) => type.stages ?? []), [opportunityTypes]);
    // The type picked in the toolbar narrows the checks; "All types" uses the module-wide setting.
    const scopeTypeId = selectedTypeId !== "ALL" ? selectedTypeId : null;
    const canCreate = opportunityTypes.length ? pickableTypes(opportunityTypes).some((type) => can("opportunities", "create", type.id)) : can("opportunities", "create");
    const canExportAny = useCanAnyType("opportunities", "export");
    const canExport = scopeTypeId ? can("opportunities", "export", scopeTypeId) : canExportAny;
    const canDelete = can("opportunities", "delete", scopeTypeId);
    const canEditScope = can("opportunities", "edit", scopeTypeId);
    const canAssign = canChangeOwner("opportunities", scopeTypeId);

    // Won and Lost ask for a reason (UI/UX plan §11.4); it is kept on the stage history.
    const updateOpportunityStage = async (id: string, stageId: string) => {
        const opportunity = data.find((item) => item.id === id);
        const stage = allStages.find((item: any) => item.id === stageId);
        if (!opportunity || !stage || opportunity.stageId === stageId) return;
        if (!can("opportunities", "edit", opportunity.opportunityTypeId)) { toast.error("You can't change this opportunity's stage."); return; }
        const answer = await askStageMove(opportunity, stage);
        if (answer === null) return;
        const previous = opportunity.stageId;
        setData((current) => current.map((item) => (item.id === id ? { ...item, stageId, stage, stageSince: new Date().toISOString() } : item)));
        try {
            if (answer === "plain") await apiFetch(`/opportunities/${id}`, { method: 'PATCH', body: JSON.stringify({ stageId }) });
            else fetchData(); // Filled in on the way: the amount, a date or a custom field.
            fetchCounts();
            toast.success(`${opportunity.title}: ${stage.label || stage.name}`, {
                duration: 6000,
                action: stage.isClosed ? undefined : {
                    label: "Undo",
                    onClick: async () => {
                        try {
                            await apiFetch(`/opportunities/${id}`, { method: 'PATCH', body: JSON.stringify({ stageId: previous }) });
                            fetchData();
                        } catch {
                            toast.error("Couldn't undo");
                        }
                    },
                },
            });
        } catch (error: any) {
            setData((current) => current.map((item) => (item.id === id ? opportunity : item)));
            toast.error(error?.message || "Couldn't change the stage");
        }
    };

    // The Score column and score filters are model-based; they exist only while model scoring is on.
    const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    const columns = useMemo<ColumnDef<Opportunity, any>[]>(() => [
        {
            accessorKey: 'title', id: "title", header: 'Opportunity', enableSorting: true, size: 240,
            cell: ({ row }) => (
                <div className="min-w-0 max-w-60">
                    <Link href={`/dashboard/opportunities/${row.original.id}`} onClick={(event) => event.stopPropagation()} className="block truncate font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        {row.original.title}
                    </Link>
                    {row.original.leadName ? <span className="block truncate text-xs text-muted-foreground">{row.original.leadName}</span> : null}
                </div>
            ),
        },
        // The student's name, phone and email are its own (owner, 27 Dec 2026): in the column picker.
        {
            accessorKey: 'leadName', id: "leadName", header: 'Lead name', size: 180,
            cell: ({ row }) => row.original.leadName ? <span className="block max-w-56 truncate" title={row.original.leadName}>{row.original.leadName}</span> : <span className="text-muted-foreground">{row.original.leadNameHidden ? "Hidden" : "—"}</span>,
        },
        {
            accessorKey: 'phone', id: "phone", header: 'Phone', size: 164,
            cell: ({ row }) => row.original.phone ? <span className={cn("tabular-nums", row.original.phoneReviewReason && "text-status-warning-foreground")}><PhoneText value={row.original.phone} /></span> : <span className="text-muted-foreground">{row.original.phoneHidden ? "Hidden" : "—"}</span>,
        },
        {
            accessorKey: 'email', id: "email", header: 'Email', size: 200,
            cell: ({ row }) => row.original.email ? <span className="block max-w-56 truncate" title={row.original.email}>{row.original.email}</span> : <span className="text-muted-foreground">{row.original.emailHidden ? "Hidden" : "—"}</span>,
        },
        {
            accessorKey: 'amount', id: "amount", meta: { label: "Value" }, header: () => <span className="block text-right">Value</span>, enableSorting: true, size: 120,
            cell: ({ row }) => <span className="block text-right tabular-nums">{formatMoney(row.original.amount ?? 0)}</span>,
        },
        {
            accessorKey: 'stage', id: "stage", header: 'Stage', enableSorting: true, size: 170,
            cell: ({ row }) => {
                const stage: any = row.original.stage;
                if (!stage) return <span className="text-muted-foreground">—</span>;
                return <StatusBadge tone={stage.isClosed ? (stage.isWon ? "success" : "danger") : "neutral"} dotColor={stage.isClosed ? null : stage.color} label={stage.label || stage.name} />;
            },
        },
        {
            accessorKey: 'priority', id: "priority", header: 'Priority', enableSorting: true, size: 100,
            cell: ({ row }) => {
                const shown = statusDisplay("priority", row.original.priority);
                return <span className={cn(shown.tone === "danger" ? "text-destructive" : "text-muted-foreground")}>{shown.label}</span>;
            },
        },
        {
            accessorKey: 'ownerName', id: "owner", header: 'Owner', enableSorting: true, size: 140,
            cell: ({ row }) => row.original.ownerName ? <span className="block max-w-32 truncate">{row.original.ownerName}</span> : <span className="text-muted-foreground">Unassigned</span>,
        },
        {
            accessorKey: 'expectedCloseDate', id: "expectedCloseDate", header: 'Close date', enableSorting: true, size: 120,
            cell: ({ row }) => {
                const value = row.original.expectedCloseDate;
                if (!value) return <span className="text-muted-foreground">—</span>;
                const overdue = isPastDate(value) && !(row.original.stage as any)?.isClosed;
                return <span className={cn(overdue ? "text-destructive" : "text-muted-foreground")}>{overdue ? "Overdue · " : ""}{formatWorkspaceDate(value)}</span>;
            },
        },
        {
            accessorKey: 'predictiveScore', id: "score", header: 'Score', size: 80,
            cell: ({ row }) => {
                const score = row.original.predictiveScore;
                const value = score?.winProbability ?? null;
                if (!score || value === null) return <span className="text-muted-foreground">—</span>;
                const band = statusDisplay("scoreBand", score.scoreBand);
                return (
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <span className="inline-flex items-center gap-1.5 tabular-nums" tabIndex={0}>
                                <span aria-hidden className={cn("size-2 rounded-full", BAND_DOT[band.tone])} />
                                {Math.round(value)}<span className="sr-only">, {band.label}</span>
                            </span>
                        </TooltipTrigger>
                        <TooltipContent>{band.label} · {Math.round(value)}% likely to win · {Math.round(score.confidence ?? 0)}% confidence</TooltipContent>
                    </Tooltip>
                );
            },
        },
        { accessorKey: 'pendingNbaCount', id: "pendingNbaCount", header: 'Next best action', size: 130, cell: ({ row }) => <NbaCountChip count={row.original.pendingNbaCount} /> },
        { accessorKey: 'createdAt', id: "createdAt", header: 'Created', enableSorting: true, size: 120, cell: ({ row }) => <span className="text-muted-foreground">{formatWorkspaceDate(row.original.createdAt)}</span> },
    ], []);
    // Custom fields as list columns, hidden until turned on in the column picker.
    const customFieldDefinitions = useCustomFieldDefinitions("OPPORTUNITY");
    const allColumns = useMemo(() => [...columns.filter((column) => modelScoringOn || column.id !== "score"), ...buildCustomFieldColumns<Opportunity>(customFieldDefinitions)], [columns, customFieldDefinitions, modelScoringOn]);
    const columnDefaults = useMemo(() => ({ ...DEFAULT_HIDDEN, ...customFieldColumnsHidden(customFieldDefinitions) }), [customFieldDefinitions]);

    const filterFields = useMemo<FilterField[]>(() => withoutModelScoreFields([
        { key: "title", label: "Title", type: "text" },
        { key: "leadName", label: "Lead name", type: "text" },
        { key: "phone", label: "Phone", type: "text" },
        { key: "email", label: "Email", type: "text" },
        { key: "amount", label: "Value", type: "number" },
        { key: "priority", label: "Priority", type: "select", options: [{ label: "Low", value: "LOW" }, { label: "Medium", value: "MEDIUM" }, { label: "High", value: "HIGH" }] },
        { key: "stageId", label: "Stage", type: "select", options: (selectedType?.stages ?? allStages).map((stage: any) => ({ label: stage.label || stage.name, value: stage.id })) },
        { key: "expectedCloseDate", label: "Expected close date", type: "date" },
        { key: "closedAt", label: "Closed on", type: "date" },
        { key: "predictiveScoreBand", label: "Score band", type: "select", options: [{ label: "Hot", value: "HOT" }, { label: "Warm", value: "WARM" }, { label: "Cold", value: "COLD" }, { label: "At risk", value: "RISK" }] },
        { key: "predictiveWinProbability", label: "Likelihood to win", type: "number" },
        { key: "predictiveStallRisk", label: "Stall risk", type: "number" },
        { key: "ownerId", label: "Owner", type: "user", options: users.map((u) => ({ label: u.name || u.email, value: u.id })) },
        ...(teamFilterOn ? [{ key: OWNER_TEAM_FIELD, label: "Owner's team", type: "select" as const, options: teams.map((team) => ({ label: team.name, value: team.id })) }] : []),
        { key: "createdAt", label: "Created", type: "date" },
        { key: "lastActivityAt", label: "Last activity", type: "date" },
        { key: "nextTaskState", label: "Next task", type: "select", options: NEXT_TASK_OPTIONS },
        { key: "stageSince", label: "In its stage since", type: "date" },
        { key: "stageOverdue", label: "Over its stage's time limit", type: "select", options: STAGE_OVERDUE_OPTIONS },
        { key: "tags", label: "Tags", type: "tags" },
        ...customFieldFilterFields(customFieldDefinitions),
    ], modelScoringOn), [selectedType, allStages, users, teamFilterOn, teams, customFieldDefinitions, modelScoringOn]);

    const fieldLabels: Record<string, string> = { [OWNER_TEAM_FIELD]: "Owner's team", opportunityTypeId: "Type", stageCategory: "Outcome", ...Object.fromEntries(filterFields.map((field) => [field.key, field.label])) };
    const chips = chipsFromGroups(filterGroups, applyFilterGroups, {
        field: (field) => fieldLabels[field] ?? field,
        value: (field, value) => {
            if (field === "stageId") return allStages.find((stage: any) => stage.id === value)?.name ?? "a stage";
            if (field === "ownerId") return users.find((user) => user.id === value)?.name ?? "a user";
            if (field === OWNER_TEAM_FIELD) return teams.find((team) => team.id === value)?.name ?? "a team";
            if (field === "opportunityTypeId") return opportunityTypes.find((type) => type.id === value)?.name ?? "a type";
            if (field === "stageCategory") return ({ OPEN: "Open", WON: "Won", LOST: "Lost" } as Record<string, string>)[String(value)] ?? String(value ?? "");
            if (field === "stageOverdue") return value === "YES" ? "Yes" : "No";
            if (field === "nextTaskState") return NEXT_TASK_OPTIONS.find((option) => option.value === value)?.label ?? "";
            if (field === "priority") return statusDisplay("priority", value).label;
            return String(value ?? "");
        },
    });

    const selectedCount = isAllSelected ? totalItems : selectedRows.length;
    const voiceBotCalling = useVoiceBotCalling();
    const [voiceBotOpen, setVoiceBotOpen] = useState(false);
    const [contactFlagsOpen, setContactFlagsOpen] = useState(false);
    const [fieldUpdateOpen, setFieldUpdateOpen] = useState(false);
    const fieldUpdateOpened = useOpenedOnce(fieldUpdateOpen);
    const [bulkChangesOpen, setBulkChangesOpen] = useState(false);
    const bulkChangesOpened = useOpenedOnce(bulkChangesOpen);
    const clearSelection = () => { setSelectedRows([]); setIsAllSelected(false); };
    const getSelectedIds = async () => (isAllSelected ? fetchMatchingIds("/opportunities", listParams()) : selectedRows.map(String));
    const withSelection = async (run: (ids: string[]) => Promise<void>) => {
        let ids: string[];
        try {
            ids = await getSelectedIds();
        } catch (error: any) {
            toast.error(error?.message || "Couldn't work out which opportunities are selected");
            return;
        }
        if (ids.length) await run(ids);
    };

    const handleDelete = () => withSelection(async (ids) => {
        const ok = await confirm({
            title: `Delete ${plural(ids.length, "opportunity", "opportunities")}?`,
            description: `${ids.length === 1 ? "It goes to the recycle bin for 30 days with its tasks and notes, where an admin can restore it" : "They go to the recycle bin for 30 days with their tasks and notes, where an admin can restore them"}. One that still has commission entries isn't deleted.`,
            confirmLabel: `Delete ${plural(ids.length, "opportunity", "opportunities")}`,
            destructive: true,
            typedConfirmation: ids.length > 25 ? `DELETE ${ids.length}` : undefined,
        });
        if (!ok) return;
        // One request per 1,000 records (Section 8 #5); each failure comes back with its reason.
        const { deleted, failed } = await deleteOpportunitiesInBatches(ids);
        const titles = new Map(data.map((opportunity) => [String(opportunity.id), opportunity.title]));
        showBulkResult({
            done: "deleted",
            succeeded: deleted,
            noun: ["opportunity", "opportunities"],
            failures: failed.map((failure) => ({ label: titles.get(failure.id) || "An opportunity", reason: failure.reason })),
        });
        clearSelection();
        fetchData();
        fetchCounts();
    });

    const handleBulkAssign = () => withSelection(async (ids) => {
        if (!bulkAssignUserId || !bulkAssignReason.trim()) return;
        setBulkBusy(true);
        try {
            const outcome = await reassignOwnersInBatches("OPPORTUNITY", ids, bulkAssignUserId, bulkAssignReason.trim());
            const message = `${plural(outcome.reassigned, "opportunity", "opportunities")} reassigned` +
                (outcome.pendingApproval ? `, ${outcome.pendingApproval.toLocaleString()} sent for approval` : "") +
                (outcome.failed ? `, ${outcome.failed.toLocaleString()} failed` : "");
            if (outcome.failed) toast.warning(message); else toast.success(message);
            setBulkAssignOpen(false);
            clearSelection();
            fetchData();
        } finally {
            setBulkBusy(false);
        }
    });

    const hasNarrowing = !!search.trim() || view !== "all" || chips.length > 0;

    const toolbar = (
        <ListToolbar
            search={{ value: search, onChange: (value) => { setSearch(value); resetPaging(); }, placeholder: "Search title or lead", label: "Search opportunities", inputId: "opportunities-search" }}
            quickFilters={[
                { value: "all", label: "All", count: counts.all },
                { value: "OPEN", label: "Open", count: counts.OPEN },
                { value: "WON", label: "Won", count: counts.WON },
                { value: "LOST", label: "Lost", count: counts.LOST },
            ]}
            quickFilter={view}
            onQuickFilterChange={(value) => { setView(value as View); resetPaging(); }}
            chips={chips}
            onClearAll={() => applyFilterGroups([])}
            actions={<>
                {opportunityTypes.length > 0 && (
                    <div className="flex items-center gap-1.5">
                        {mode === "KANBAN" ? <Label htmlFor="opportunities-type" className="text-sm text-muted-foreground">Opportunity type</Label> : null}
                        <Select value={mode === "KANBAN" && selectedTypeId === "ALL" ? "" : selectedTypeId} onValueChange={(value) => { if (value) handleTypeChange(value); }}>
                            <SelectTrigger id="opportunities-type" size="sm" aria-label={mode === "KANBAN" ? undefined : "Opportunity type"} className="w-48"><SelectValue placeholder="Choose a type" /></SelectTrigger>
                            <SelectContent>
                                {mode === "KANBAN" ? null : <SelectItem value="ALL">All types</SelectItem>}
                                {opportunityTypes.map((type) => <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                )}
                <Button variant="outline" size="sm" onClick={() => setFilterOpen(true)}><FilterIcon className="size-4" />Filters{chips.length ? ` (${chips.length})` : ""}</Button>
            </>}
        />
    );

    return (
        <FeatureGate feature="opportunityEnabled" fallback={<EmptyState title="Opportunities aren't turned on" description="Ask an admin to turn on the Opportunities module." />}>
            <div className="flex h-full flex-grow flex-col">
                <PageHeader
                    title="Opportunities"
                    meta={<span className="tabular-nums">{formatCount(counts.all)} {counts.all === 1 ? "opportunity" : "opportunities"}</span>}
                    primaryAction={canCreate ? <CreateOpportunityDialog onSuccess={() => { fetchData(); fetchCounts(); }} /> : undefined}
                    menuItems={canEditScope ? [{ label: "Recent bulk changes", icon: <History className="size-4" />, onSelect: () => setBulkChangesOpen(true) }] : undefined}
                    secondaryActions={<>
                        <SegmentedControl
                            label="View"
                            value={mode}
                            onChange={setMode}
                            options={[
                                { value: "LIST", label: "List", icon: <ListIcon /> },
                                { value: "KANBAN", label: "Board", icon: <KanbanIcon /> },
                                { value: "ANALYTICS", label: "Analytics", icon: <AnalyticsIcon /> },
                            ]}
                        />
                        <ImportButton module="OPPORTUNITY" />
                        {canExport ? <QueueExportButton
                            moduleName="OPPORTUNITIES"
                            filters={{ ...filters, opportunityTypeId: selectedTypeId !== "ALL" ? selectedTypeId : null, viewMode: mode, urlFilters: filtersWithView(view), q: search.trim() || null }}
                            selectedIds={isAllSelected ? [] : selectedRows}
                            currentPageIds={data.map((opportunity) => opportunity.id)}
                            totalItems={totalItems}
                        /> : null}
                        <ContextualFormsPanel placement="OPPORTUNITY_CREATE" context={{}} requireModules={["lead", "opportunity"]} triggerLabel="Lead + opportunity" autoOpenSingle onSaved={fetchData} />
                    </>}
                />

                {mode === "LIST" ? (
                    <DataTable
                        storageKey="opportunities-table"
                        data={data}
                        columns={allColumns}
                        defaultColumnVisibility={columnDefaults}
                        loading={loading}
                        error={fetchError}
                        onRetry={fetchData}
                        getRowId={(row) => row.id}
                        onRowClick={(row) => router.push(`/dashboard/opportunities/${row.id}`)}
                        sort={sort}
                        onSortChange={(next) => { setSortParam(next ? `${next.desc ? "-" : ""}${next.id}` : ""); resetPaging(); }}
                        enableRowSelection
                        rowSelectionIds={selectedRows}
                        onRowSelectionIdsChange={(ids) => { setSelectedRows(ids); if (isAllSelected) setIsAllSelected(false); }}
                        totalItems={totalItems}
                        isAllSelected={isAllSelected}
                        onSelectAllFiltered={() => { setSelectedRows(data.map((item) => item.id)); setIsAllSelected(true); }}
                        onClearSelection={clearSelection}
                        pageIndex={paging.page}
                        pageSize={paging.pageSize}
                        pageSizeOptions={[25, 50, 100]}
                        onPaginationChange={changePaging}
                        toolbarActions={toolbar}
                        rowActions={(opportunity) => (
                            <>
                                <RecordPreviewPopover entityType="opportunity" entityId={opportunity.id}>
                                    <IconButton label={`Preview ${opportunity.title}`} onClick={(event) => event.stopPropagation()}><Eye className="size-4" /></IconButton>
                                </RecordPreviewPopover>
                                <DropdownMenu>
                                    <DropdownMenuTrigger asChild>
                                        <Button variant="ghost" size="icon-sm" aria-label={`More actions for ${opportunity.title}`}><MoreHorizontal className="size-4" /></Button>
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent align="end">
                                        {can("opportunities", "edit", opportunity.opportunityTypeId) ? <DropdownMenuItem onSelect={() => setOpportunityToEdit(opportunity)}><Pencil className="size-4" />Edit</DropdownMenuItem> : null}
                                        {telephonyEnabled && !opportunity.phoneReviewReason && (opportunity.phone || opportunity.phoneHidden) ? <DropdownMenuItem onSelect={() => callOpportunity(opportunity)}><Phone className="size-4" />Call</DropdownMenuItem> : null}
                                        <DropdownMenuItem onSelect={() => setEmailTarget({ opportunity, at: Date.now() })}><Mail className="size-4" />Send email</DropdownMenuItem>
                                        {opportunity.leadId ? <WhatsAppMenuItem lead={{ ...opportunity, id: opportunity.leadId }} opportunityId={opportunity.id} /> : null}
                                        {opportunity.lead ? <DropdownMenuItem asChild><Link href={`/dashboard/leads/${opportunity.leadId}`}>Open lead</Link></DropdownMenuItem> : null}
                                    </DropdownMenuContent>
                                </DropdownMenu>
                            </>
                        )}
                        mobileCard={(opportunity) => (
                            <div className="space-y-1">
                                <div className="flex items-start justify-between gap-2">
                                    <span className="min-w-0 truncate font-medium">{opportunity.title}</span>
                                    <span className="shrink-0 tabular-nums">{formatMoney(opportunity.amount ?? 0)}</span>
                                </div>
                                <div className="truncate text-sm text-muted-foreground">{[opportunity.leadName, (opportunity.stage as any)?.name].filter(Boolean).join(" · ")}</div>
                                <div className="text-xs text-muted-foreground">{opportunity.ownerName ?? "Unassigned"}{opportunity.expectedCloseDate ? ` · closes ${formatWorkspaceDate(opportunity.expectedCloseDate)}` : ""}</div>
                            </div>
                        )}
                        emptyState={hasNarrowing ? {
                            title: "No opportunities match", description: "Try another search, view or filter.", kind: "no-match",
                            action: <Button variant="outline" onClick={() => { setSearch(""); setView("all"); applyFilterGroups([]); }}>Clear search and filters</Button>,
                        } : {
                            title: "No opportunities yet", description: "Create one from a lead, or add one here.",
                            ...(canCreate ? { action: <CreateOpportunityDialog onSuccess={fetchData} /> } : {}),
                        }}
                    />
                ) : mode === "KANBAN" ? (
                    <div className="space-y-3">
                        <div className="rounded-xl border bg-card px-3 py-1.5">{toolbar}</div>
                        {findingBoardType ? (
                            <div className="h-80 animate-pulse rounded-xl bg-muted" aria-busy="true" />
                        ) : !selectedType ? (
                            <EmptyState icon={<KanbanIcon />} title="No opportunity types to show" description="Each type has its own stages, and the board shows one type at a time." />
                        ) : loading ? (
                            <div className="h-80 animate-pulse rounded-xl bg-muted" aria-busy="true" />
                        ) : (
                            <KanbanBoard opportunities={data} opportunityType={selectedType} onDragEnd={updateOpportunityStage} onEdit={canEditScope ? setOpportunityToEdit : undefined} dragDisabled={!canEditScope} />
                        )}
                        {totalItems > data.length ? <p className="text-sm text-muted-foreground">The board shows the first {data.length.toLocaleString()} of {totalItems.toLocaleString()}. Narrow the view or use the list for the rest.</p> : null}
                    </div>
                ) : (
                    <OpportunityStageAnalytics />
                )}

                {stageMoveDialog}
                <SelectionBar
                    count={selectedCount}
                    totalMatching={totalItems}
                    allMatchingSelected={isAllSelected}
                    onSelectAllMatching={() => { setSelectedRows(data.map((item) => item.id)); setIsAllSelected(true); }}
                    onClear={clearSelection}
                    actions={[
                        ...(canEditScope ? [{ label: "Update a field", icon: <PencilLine className="size-4" />, onClick: () => setFieldUpdateOpen(true) }] : []),
                        ...(canAssign ? [{ label: "Assign", icon: <UserCog className="size-4" />, onClick: () => { setBulkAssignUserId(null); setBulkAssignReason(""); setBulkAssignOpen(true); } }] : []),
                        ...(canEditScope ? [{ label: "Do not contact", icon: <BellOff className="size-4" />, onClick: () => setContactFlagsOpen(true) }] : []),
                        ...(voiceBotCalling.canBulkCall || (voiceBotCalling.canCall && selectedCount === 1)
                            ? [{ label: "Call with voice bot", icon: <AudioLines className="size-4" />, onClick: () => setVoiceBotOpen(true) }]
                            : []),
                        ...(canDelete ? [{ label: "Delete", icon: <Trash2 className="size-4" />, onClick: handleDelete, destructive: true }] : []),
                    ]}
                />

                <BulkContactFlagsDialog
                    open={contactFlagsOpen}
                    onClose={() => setContactFlagsOpen(false)}
                    count={selectedCount}
                    entityType="OPPORTUNITY"
                    resolveIds={getSelectedIds}
                    recordLabel={(id) => data.find((item) => String(item.id) === id)?.title}
                    onDone={() => { clearSelection(); fetchData(); }}
                />

                {fieldUpdateOpened ? (
                    <BulkFieldUpdateDialog
                        open={fieldUpdateOpen}
                        onClose={() => setFieldUpdateOpen(false)}
                        module="OPPORTUNITY"
                        count={selectedCount}
                        typeId={scopeTypeId}
                        // "Select all matching" sends the list's own type, search and filters; the server finds the opportunities.
                        selection={() => (isAllSelected ? { all: true, filters: filtersWithView(view), q: search.trim() || null, opportunityTypeId: scopeTypeId } : { ids: selectedRows.map(String) })}
                        onChanged={() => { clearSelection(); fetchData(); fetchCounts(); }}
                        onShowRecent={() => setBulkChangesOpen(true)}
                    />
                ) : null}
                {bulkChangesOpened ? <BulkChangesDialog open={bulkChangesOpen} onClose={() => setBulkChangesOpen(false)} module="OPPORTUNITY" onChanged={() => { fetchData(); fetchCounts(); }} /> : null}

                <CallWithVoiceBotDialog
                    open={voiceBotOpen}
                    onClose={() => setVoiceBotOpen(false)}
                    count={selectedCount}
                    noun={["opportunity", "opportunities"]}
                    recordName={selectedCount === 1 && !isAllSelected ? data.find((item) => String(item.id) === String(selectedRows[0]))?.title ?? null : null}
                    resolveTargets={async () => (await getSelectedIds()).map((opportunityId) => ({ opportunityId }))}
                    onQueued={clearSelection}
                />

                <StandardDialog
                    open={bulkAssignOpen}
                    onClose={() => setBulkAssignOpen(false)}
                    title={`Assign ${plural(selectedCount, "opportunity", "opportunities")}`}
                    maxWidth="xs"
                    actions={<>
                        <Button variant="outline" onClick={() => setBulkAssignOpen(false)}>Cancel</Button>
                        <Button onClick={handleBulkAssign} isLoading={bulkBusy} disabled={!bulkAssignUserId || !bulkAssignReason.trim()}>Assign</Button>
                    </>}
                >
                    <div className="space-y-4 pb-1">
                        <div className="space-y-1.5">
                            <Label htmlFor="opportunity-bulk-owner">New owner</Label>
                            <RecordPicker id="opportunity-bulk-owner" entity="user" value={bulkAssignUserId} allowClear={false} onChange={(id) => setBulkAssignUserId(id)} placeholder="Choose a person" />
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor="opportunity-bulk-reason">Reason <span aria-hidden className="text-destructive">*</span></Label>
                            <Textarea id="opportunity-bulk-reason" aria-required placeholder="Why are these opportunities being reassigned?" rows={2} value={bulkAssignReason} onChange={(event) => setBulkAssignReason(event.target.value)} />
                        </div>
                    </div>
                </StandardDialog>

                <EmailComposerDialog composer={listComposer} recordLabel={emailTarget?.opportunity.leadName || emailTarget?.opportunity.title || "Opportunity"} onSent={fetchData} />
                {opportunityToEdit && (
                    <EditOpportunityDialog open={!!opportunityToEdit} onOpenChange={(open) => { if (!open) setOpportunityToEdit(null); }} opportunity={opportunityToEdit} onSuccess={() => { setOpportunityToEdit(null); fetchData(); }} />
                )}

                <AdvancedFilterDrawer open={filterOpen} onClose={() => setFilterOpen(false)} initialGroups={filterGroups} storageKey="opportunities" previewCount={previewFilterCount} fields={filterFields} onApply={applyFilterGroups} />
            </div>
        </FeatureGate>
    );
}
