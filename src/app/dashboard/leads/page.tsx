'use client';

import { buildCustomFieldColumns, customFieldColumnsHidden, customFieldFilterFields, useCustomFieldDefinitions } from "@/components/common/custom-field-columns";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AudioLines, BellOff, Eye, Filter as FilterIcon, History, ListPlus, Mail, MoreHorizontal, Pencil, PencilLine, Phone, PhoneCall, Tag, Trash2, UserCog } from "lucide-react";
import { Lead } from "@/types/leads";
import { PaginatedResponse } from "@/types/common";
import { useTeams } from "@/components/records/use-teams";
import { canFilterByOwnerTeam, OWNER_TEAM_FIELD } from "@/lib/owner-team-filter";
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
import { StandardDialog } from "@/components/common/standard-dialog";
import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import { RecordPicker } from "@/components/common/record-picker";
import { ListToolbar } from "@/components/common/list-toolbar";
import { SelectionBar } from "@/components/common/selection-bar";
import { useConfirm } from "@/components/common/dialogs-provider";
import { LeadStatusBadge, LeadStatusSelect } from "@/components/leads/lead-status";
import { AdvancedFilterDrawer, FilterGroup } from "@/components/filters/advanced-filter-drawer";
import { chipsFromGroups, groupsToFilterConfig, groupsToQuery, parseGroups } from "@/lib/filter-groups";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { ImportButton } from "@/components/imports/import-button";
import { ContextualFormsPanel } from "@/components/forms/contextual-forms-panel";
import { isAbortError, useAbortableRequest } from "@/hooks/use-abortable-request";
import { useListScrollRestore, useListUrl } from "@/components/records/use-list-url";
import { OwnerFilter, ownerFilterGroup, seesOthersRecords } from "@/components/records/owner-filter";
import { useLeadSources } from "@/components/leads/use-lead-sources";
import { shortTimeAgo } from "@/components/leads/lead-times";
import { LogCallOutcomeDialog } from "@/components/telephony/log-call-outcome-dialog";
import { WhatsAppMenuItem } from "@/components/leads/whatsapp-menu-item";
import { isPartnerUser } from "@/lib/navigation-access";
import { useAuth } from "@/providers/auth-provider";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { useRegisterShortcut } from "@/lib/keyboard-shortcuts";
import { fetchMatchingIds, plural, reassignOwnersInBatches, showBulkResult } from "@/lib/bulk-selection";
import { formatCount } from "@/lib/display/format";
import { withoutModelScoreFields } from "@/lib/display/score";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { emitRecordsChanged, useRecordsChanged } from "@/lib/records-events";
import { CreateTaskDialog } from "@/components/tasks/create-task-dialog";
import { CallWithVoiceBotDialog, useVoiceBotCalling } from "@/components/voice-bots/call-with-voice-bot";
import { BulkContactFlagsDialog } from "@/components/leads/bulk-contact-flags-dialog";
import { CreateLeadDialog } from "./create-lead-dialog";
import { EditLeadDialog } from "./edit-lead-dialog";
import { buildLeadColumns, LEAD_DEFAULT_HIDDEN } from "./columns";
import { PhoneText } from "@/components/common/phone-text";
import { useClickToCall } from "@/hooks/use-click-to-call";
import { useRecordAccess } from "@/hooks/use-record-access";
import { NEXT_TASK_OPTIONS } from "@/lib/next-task";
import { useEmailComposer } from "@/components/communications/composer/use-email-composer";
import { EmailComposerDialog } from "@/components/communications/composer/email-composer-dialog";

// The quick preview (contact card, timeline) is downloaded when a row's preview is first opened.
const loadRecordPreview = () => import("@/components/common/record-preview").then((loaded) => loaded.RecordPreview);
const RecordPreview = lazyWindow(loadRecordPreview);
// "Update a field" and "Recent bulk changes" are downloaded when first opened.
const BulkFieldUpdateDialog = lazyWindow(() => import("@/components/records/bulk-field-update-dialog").then((loaded) => loaded.BulkFieldUpdateDialog));
const BulkChangesDialog = lazyWindow(() => import("@/components/records/bulk-changes-dialog").then((loaded) => loaded.BulkChangesDialog));

const CATEGORY_VIEWS = ["all", "OPEN", "CONVERTED", "LOST"] as const;
type CategoryView = (typeof CATEGORY_VIEWS)[number];
const SORTABLE = ["name", "status", "owner", "lastActivityAt", "score", "source", "createdAt"];

// Leads list (UI/UX plan Phase 2, decisions 5, 6, 21): one-row toolbar with search and quick
// views by status category, 25 rows, the agreed default columns, row click opens the lead,
// and a selection bar with status, owner, list and delete actions.
export default function LeadsPage() {
    const router = useRouter();
    const { user } = useAuth();
    const confirm = useConfirm();
    const nextFetchSignal = useAbortableRequest();
    const { statuses, display } = useLeadStatuses();
    // Buttons the person can't use are hidden (role module level + permission template actions).
    const { can, canChangeOwner, canWriteNotes } = useRecordAccess();
    const canCreate = can("leads", "create");
    const canEdit = can("leads", "edit");
    const canDelete = can("leads", "delete");
    const canExport = can("leads", "export");
    const canAssign = canChangeOwner("leads");
    const canAddToList = canWriteNotes("leads");
    // Score band, confidence and likelihood filters are model-based; they exist only while model scoring is on.
    const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    // Phone number -> click-to-call (Yes/No first; by record when the number is hidden); email -> Send email.
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const { call: placeClickToCall } = useClickToCall();
    const callLead = useCallback((lead: Lead) => {
        if (lead.phoneReviewReason || (!lead.phone && !lead.phoneHidden)) return;
        void placeClickToCall(lead.phone || null, { leadId: lead.id, label: lead.name });
    }, [placeClickToCall]);
    const [emailTarget, setEmailTarget] = useState<{ lead: Lead; at: number } | null>(null);
    const listComposer = useEmailComposer("LEAD", emailTarget?.lead.id ?? null, emailTarget?.lead.email ?? null);
    useEffect(() => {
        if (!emailTarget) return;
        listComposer.openComposer().then((reason) => { if (reason) toast.error(reason); });
        // Once per click (the composer itself changes as it loads).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [emailTarget?.at]);

    // Disposition from a row, under the lead page's rules.
    const [dispositionLead, setDispositionLead] = useState<Lead | null>(null);

    // Search, view, owner, filters, sort and page live in the URL, so going back from a lead returns to the same list (P1).
    const { state: listUrl, ready: urlReady, update: updateListUrl } = useListUrl<CategoryView>(CATEGORY_VIEWS);
    const { q: search, view: categoryView, sort: sortParam, owner, filters: urlFilters, page: pageIndex, size: pageSize } = listUrl;
    // Only for people whose access goes past their own leads.
    const showOwnerFilter = seesOthersRecords(user);
    const sort = useMemo(() => {
        const id = sortParam.replace(/^-/, "");
        return SORTABLE.includes(id) ? { id, desc: sortParam.startsWith("-") } : null;
    }, [sortParam]);

    const filterGroups = useMemo(() => parseGroups(urlFilters), [urlFilters]);
    const filters = useMemo(() => groupsToFilterConfig(filterGroups), [filterGroups]);
    const [data, setData] = useState<Lead[]>([]);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [totalItems, setTotalItems] = useState(0);
    const [statusCounts, setStatusCounts] = useState<Array<{ status: string; count: number }>>([]);

    const [isAllSelected, setIsAllSelected] = useState(false);
    const [selectedRows, setSelectedRows] = useState<string[]>([]);
    const [quickViewLeadId, setQuickViewLeadId] = useState<string | null>(null);
    const previewOpened = useOpenedOnce(!!quickViewLeadId);
    const [leadToEdit, setLeadToEdit] = useState<Lead | null>(null);
    const [taskLead, setTaskLead] = useState<Lead | null>(null);
    const [filterOpen, setFilterOpen] = useState(false);
    const [users, setUsers] = useState<any[]>([]);
    const teamFilterOn = canFilterByOwnerTeam(user);
    const teams = useTeams(teamFilterOn);

    const [addToListOpen, setAddToListOpen] = useState(false);
    const [staticLists, setStaticLists] = useState<any[]>([]);
    const [targetListId, setTargetListId] = useState("");
    const [bulkAssignOpen, setBulkAssignOpen] = useState(false);
    const [bulkAssignUserId, setBulkAssignUserId] = useState<string | null>(null);
    const [bulkAssignReason, setBulkAssignReason] = useState("");
    const [bulkStatusOpen, setBulkStatusOpen] = useState(false);
    const [bulkStatus, setBulkStatus] = useState("");
    const [bulkBusy, setBulkBusy] = useState(false);

    // The quick view (All / Open / Converted / Lost) and the owner choice are more filter groups on top of the drawer's.
    const effectiveFilters = useMemo(() => {
        const groups = parseGroups(urlFilters);
        if (categoryView !== "all") groups.push({ id: "category", logic: "AND", conditions: [{ id: "category", field: "statusCategory", operator: "equals", value: categoryView } as any] });
        const ownerGroup = ownerFilterGroup(owner, user?.id);
        if (ownerGroup) groups.push(ownerGroup);
        return groups.length ? JSON.stringify(groups) : "";
    }, [urlFilters, categoryView, owner, user?.id]);
    // "Me" needs the signed-in person before the list can be asked for.
    const listReady = urlReady && (owner !== "me" || !!user?.id);

    const listParams = useCallback((extra: Record<string, string> = {}) => {
        const params = new URLSearchParams(extra);
        if (effectiveFilters) params.set("filters", effectiveFilters);
        if (search.trim()) params.set("q", search.trim());
        return params;
    }, [effectiveFilters, search]);

    const fetchData = useCallback(async () => {
        if (!listReady) return;
        setLoading(true);
        setFetchError(null);
        const signal = nextFetchSignal();
        try {
            const params = listParams({ page: String(pageIndex + 1), limit: String(pageSize) });
            if (sort) { params.set("sort", sort.id); params.set("dir", sort.desc ? "desc" : "asc"); }
            const response = await apiFetch<PaginatedResponse<Lead> | Lead[]>(`/leads?${params.toString()}`, { signal });
            if ('meta' in response && response.data) {
                setData(response.data);
                setTotalItems(response.meta.total);
            } else if (Array.isArray(response)) {
                setData(response);
                setTotalItems(response.length);
            }
        } catch (error) {
            // A superseded request: the newer call owns loading and state.
            if (isAbortError(error)) return;
            setFetchError(listErrorMessage(error, "Leads couldn't be loaded."));
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    }, [listReady, listParams, pageIndex, pageSize, sort, nextFetchSignal]);
    useEffect(() => { fetchData(); }, [fetchData]);
    // Refetch when the header's Create menu adds a lead (no full reload).
    useRecordsChanged(["lead"], fetchData);

    const fetchCounts = useCallback(() => {
        apiFetch<Array<{ status: string; count: number }>>("/leads/status-counts")
            .then((rows) => setStatusCounts(Array.isArray(rows) ? rows : []))
            .catch(() => setStatusCounts([]));
    }, []);
    useEffect(() => { fetchCounts(); }, [fetchCounts]);

    // Partners may not list the workspace's people, so they don't ask.
    const canListUsers = !!user && !isPartnerUser(user as Parameters<typeof isPartnerUser>[0]);
    useEffect(() => {
        if (!canListUsers) return;
        apiFetch<any[]>("/users").then((rows) => setUsers(Array.isArray(rows) ? rows : [])).catch(() => undefined);
    }, [canListUsers]);

    useEffect(() => {
        apiFetch<any[]>("/lead-lists").then((lists) => {
            const staticOnly = Array.isArray(lists) ? lists.filter((list) => list.type === "STATIC") : [];
            setStaticLists(staticOnly);
            if (staticOnly[0]?.id) setTargetListId((current) => current || staticOnly[0].id);
        }).catch(() => undefined);
    }, []);

    // Any change to what's listed starts at page 1 (updateListUrl) and clears the selection.
    const changeList = useCallback((patch: Parameters<typeof updateListUrl>[0]) => {
        updateListUrl(patch);
        setSelectedRows([]);
        setIsAllSelected(false);
    }, [updateListUrl]);
    const applyFilterGroups = useCallback((groups: FilterGroup[]) => changeList({ filters: groupsToQuery(groups) }), [changeList]);
    useListScrollRestore(!loading && data.length > 0);
    const leadSources = useLeadSources(filterOpen);

    const previewFilterCount = useCallback(async (groups: FilterGroup[]) => {
        const params = new URLSearchParams({ page: "1", limit: "1" });
        const query = groupsToQuery(groups);
        if (query) params.set("filters", query);
        const response = await apiFetch<PaginatedResponse<Lead> | Lead[]>(`/leads?${params.toString()}`);
        return "meta" in response ? response.meta.total : Array.isArray(response) ? response.length : 0;
    }, []);

    const categoryCounts = useMemo(() => {
        const totals = { all: 0, OPEN: 0, CONVERTED: 0, LOST: 0 } as Record<CategoryView, number>;
        for (const row of statusCounts) {
            totals.all += Number(row.count ?? 0);
            totals[display(row.status).category] += Number(row.count ?? 0);
        }
        return totals;
    }, [statusCounts, display]);

    const handleStatusChange = async (lead: Lead, status: string) => {
        try {
            await apiFetch(`/leads/${lead.id}`, { method: "PATCH", body: JSON.stringify({ status }) });
        } catch (error: any) {
            toast.error(error?.message || "Couldn't change the status");
            throw error;
        }
        const previous = lead.status;
        setData((current) => current.map((item) => (item.id === lead.id ? { ...item, status } : item)));
        fetchCounts();
        toast.success(`${lead.name}: ${display(status).label}`, {
            duration: 6000,
            action: {
                label: "Undo",
                onClick: async () => {
                    try {
                        await apiFetch(`/leads/${lead.id}`, { method: "PATCH", body: JSON.stringify({ status: previous }) });
                        setData((current) => current.map((item) => (item.id === lead.id ? { ...item, status: previous } : item)));
                        fetchCounts();
                    } catch {
                        toast.error("Couldn't undo");
                    }
                },
            },
        });
    };

    // The columns are rebuilt only when the status list changes; the status menu calls the
    // latest handler through this ref, so it refreshes the counts for the current filters.
    const statusChangeRef = useRef(handleStatusChange);
    useEffect(() => { statusChangeRef.current = handleStatusChange; });
    const callLeadRef = useRef(callLead);
    useEffect(() => { callLeadRef.current = callLead; });
    const columns = useMemo(() => buildLeadColumns({
        onStatusChange: canEdit ? (lead, status) => statusChangeRef.current(lead, status) : undefined,
        onCall: telephonyEnabled ? (lead) => callLeadRef.current(lead) : undefined,
        onEmail: (lead) => setEmailTarget({ lead, at: Date.now() }),
    }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [display, telephonyEnabled, canEdit]);
    // Custom fields as list columns, hidden until turned on in the column picker.
    const customFieldDefinitions = useCustomFieldDefinitions("LEAD");
    const allColumns = useMemo(() => [...columns, ...buildCustomFieldColumns<Lead>(customFieldDefinitions)], [columns, customFieldDefinitions]);
    const columnDefaults = useMemo(() => ({ ...LEAD_DEFAULT_HIDDEN, ...customFieldColumnsHidden(customFieldDefinitions) }), [customFieldDefinitions]);

    const handleSelectAllFiltered = () => {
        setSelectedRows(data.map((lead) => lead.id));
        setIsAllSelected(true);
    };
    const clearSelection = () => {
        setSelectedRows([]);
        setIsAllSelected(false);
    };
    const selectedCount = isAllSelected ? totalItems : selectedRows.length;
    const voiceBotCalling = useVoiceBotCalling();
    const [voiceBotOpen, setVoiceBotOpen] = useState(false);
    const [contactFlagsOpen, setContactFlagsOpen] = useState(false);
    const [fieldUpdateOpen, setFieldUpdateOpen] = useState(false);
    const fieldUpdateOpened = useOpenedOnce(fieldUpdateOpen);
    const [bulkChangesOpen, setBulkChangesOpen] = useState(false);
    const bulkChangesOpened = useOpenedOnce(bulkChangesOpen);

    useRegisterShortcut({ id: "leads-refresh", combo: { key: "r" }, description: "Refresh this list", group: "Leads", handler: () => fetchData() });
    useRegisterShortcut({ id: "leads-select-all", combo: { key: "a" }, description: "Select all matching leads", group: "Leads", handler: () => handleSelectAllFiltered() });
    useRegisterShortcut({ id: "leads-search", combo: { key: "/" }, description: "Search leads", group: "Leads", handler: () => document.getElementById("leads-search")?.focus() });

    // "Select all N matching" resolves to exactly the leads the current search, view and filters match.
    const getSelectedLeadIds = async () => {
        if (!isAllSelected) return selectedRows.map(String);
        return fetchMatchingIds("/leads", listParams());
    };
    const withSelection = async (run: (ids: string[]) => Promise<void>) => {
        let ids: string[];
        try {
            ids = await getSelectedLeadIds();
        } catch (error: any) {
            toast.error(error?.message || "Couldn't work out which leads are selected");
            return;
        }
        if (!ids.length) return;
        await run(ids);
    };

    const handleDelete = () => withSelection(async (ids) => {
        const ok = await confirm({
            title: `Delete ${plural(ids.length, "lead", "leads")}?`,
            description: `${ids.length === 1 ? "It goes to the recycle bin for 30 days with its tasks and notes, where an admin can restore it" : "They go to the recycle bin for 30 days with their tasks and notes, where an admin can restore them"}. A lead that still has opportunities isn't deleted.`,
            confirmLabel: `Delete ${plural(ids.length, "lead", "leads")}`,
            destructive: true,
            typedConfirmation: ids.length > 25 ? `DELETE ${ids.length}` : undefined,
        });
        if (!ok) return;
        try {
            const { deleted, failed } = await apiFetch<{ deleted: number; failed: Array<{ id: string; reason: string }> }>('/leads/bulk', { method: 'DELETE', body: JSON.stringify({ ids }) });
            const names = new Map(data.map((lead) => [String(lead.id), lead.name]));
            showBulkResult({ done: "deleted", succeeded: deleted, noun: ["lead", "leads"], failures: failed.map((failure) => ({ label: names.get(failure.id) || "A lead", reason: failure.reason })) });
            clearSelection();
            fetchData();
            fetchCounts();
        } catch {
            toast.error("Couldn't delete the leads");
        }
    });

    const handleAddToList = () => withSelection(async (leadIds) => {
        if (!targetListId) { toast.error("Choose a list"); return; }
        setBulkBusy(true);
        try {
            await apiFetch(`/lead-lists/${targetListId}/members`, { method: "POST", body: JSON.stringify({ leadIds }) });
            const list = staticLists.find((item) => item.id === targetListId);
            toast.success(`${plural(leadIds.length, "lead", "leads")} added to ${list?.name ?? "the list"}`);
            setAddToListOpen(false);
            clearSelection();
        } catch {
            toast.error("Couldn't add the leads to the list");
        } finally {
            setBulkBusy(false);
        }
    });

    // Decision 17: a reason is required for bulk reassignment.
    const handleBulkAssign = () => withSelection(async (leadIds) => {
        if (!bulkAssignUserId || !bulkAssignReason.trim()) return;
        setBulkBusy(true);
        try {
            const outcome = await reassignOwnersInBatches("LEAD", leadIds, bulkAssignUserId, bulkAssignReason.trim());
            const message = `${plural(outcome.reassigned, "lead", "leads")} reassigned` +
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

    const handleBulkStatus = () => withSelection(async (ids) => {
        if (!bulkStatus) return;
        if (ids.length > 1000) { toast.error("At most 1,000 leads can be changed at once. Narrow the selection."); return; }
        setBulkBusy(true);
        try {
            const result = await apiFetch<{ updated: number; failed: Array<{ id: string; reason: string }> }>("/leads/bulk/status", { method: "POST", body: JSON.stringify({ ids, status: bulkStatus }) });
            const names = new Map(data.map((lead) => [lead.id, lead.name]));
            showBulkResult({
                done: `set to ${display(bulkStatus).label}`,
                succeeded: result.updated,
                noun: ["lead", "leads"],
                failures: result.failed.map((failure) => ({ label: names.get(failure.id) ?? "A lead", reason: failure.reason })),
            });
            setBulkStatusOpen(false);
            clearSelection();
            fetchData();
            fetchCounts();
        } catch (error: any) {
            toast.error(error?.message || "Couldn't change the statuses");
        } finally {
            setBulkBusy(false);
        }
    });

    const fieldLabels: Record<string, string> = { name: "Name", email: "Email", phone: "Phone", status: "Status", statusCategory: "Status type", source: "Source", ownerId: "Owner", [OWNER_TEAM_FIELD]: "Owner's team", createdAt: "Created", lastActivityAt: "Last activity", nextTaskState: "Next task", tags: "Tags", company: "Company", score: "Score", predictiveScoreBand: "Score band", predictiveConfidence: "Score confidence", predictiveConversionProbability: "Likelihood", predictiveStallRisk: "Stall risk" };
    const chips = chipsFromGroups(filterGroups, applyFilterGroups, {
        field: (field) => fieldLabels[field] ?? field,
        value: (field, value) => field === "nextTaskState" ? NEXT_TASK_OPTIONS.find((option) => option.value === value)?.label ?? "" : field === "status" ? display(value).label : field === "ownerId" ? users.find((user) => user.id === value)?.name ?? "a user" : field === OWNER_TEAM_FIELD ? teams.find((team) => team.id === value)?.name ?? "a team" : String(value ?? ""),
    });
    const activeFilterCount = chips.length;

    const hasNarrowing = !!search.trim() || categoryView !== "all" || !!owner || activeFilterCount > 0;
    // The counts beside the views are for every lead, so they are left out while one person's leads are shown.
    const viewCount = (view: CategoryView) => (owner ? undefined : categoryCounts[view]);

    return (
        <div className="flex h-full w-full flex-col">
            <PageHeader
                title="Leads"
                meta={<span className="tabular-nums">{formatCount(categoryCounts.all)} {categoryCounts.all === 1 ? "lead" : "leads"}</span>}
                primaryAction={canCreate ? <CreateLeadDialog onSuccess={() => { fetchData(); fetchCounts(); }} /> : undefined}
                menuItems={canEdit ? [{ label: "Recent bulk changes", icon: <History className="size-4" />, onSelect: () => setBulkChangesOpen(true) }] : undefined}
                secondaryActions={<>
                    <ImportButton module="LEAD" />
                    {canExport ? <QueueExportButton
                        moduleName="LEADS"
                        filters={{ ...filters, urlFilters: effectiveFilters, q: search.trim() || null }}
                        selectedIds={isAllSelected ? [] : selectedRows}
                        currentPageIds={data.map((lead) => lead.id)}
                        totalItems={totalItems}
                    /> : null}
                    <ContextualFormsPanel
                        placement="LEAD_CREATE"
                        context={{}}
                        requireModules={["lead", "opportunity"]}
                        triggerLabel="Lead + opportunity"
                        autoOpenSingle
                        onSaved={fetchData}
                    />
                </>}
            />

            <AdvancedFilterDrawer
                open={filterOpen}
                onClose={() => setFilterOpen(false)}
                initialGroups={filterGroups}
                storageKey="leads"
                previewCount={previewFilterCount}
                suggestions={{ source: leadSources }}
                fields={withoutModelScoreFields([
                    { label: 'Name', key: 'name', type: 'text' },
                    { label: 'Email', key: 'email', type: 'text' },
                    { label: 'Phone', key: 'phone', type: 'text' },
                    { label: 'Company', key: 'company', type: 'text' },
                    { label: 'Status', key: 'status', type: 'select', options: statuses.map((status) => ({ label: status.label, value: status.key })) },
                    { label: 'Status type', key: 'statusCategory', type: 'select', options: [{ label: 'Open', value: 'OPEN' }, { label: 'Converted', value: 'CONVERTED' }, { label: 'Lost', value: 'LOST' }] },
                    { label: 'Source', key: 'source', type: 'text' },
                    { label: 'Owner', key: 'ownerId', type: 'user', options: users.map((u) => ({ label: u.name || u.email, value: u.id })) },
                    ...(teamFilterOn ? [{ label: "Owner's team", key: OWNER_TEAM_FIELD, type: 'select' as const, options: teams.map((team) => ({ label: team.name, value: team.id })) }] : []),
                    { label: 'Created', key: 'createdAt', type: 'date' },
                    { label: 'Last activity', key: 'lastActivityAt', type: 'date' },
                    { label: 'Next task', key: 'nextTaskState', type: 'select', options: NEXT_TASK_OPTIONS },
                    { label: 'Tags', key: 'tags', type: 'tags' },
                    { label: 'Score', key: 'score', type: 'number' },
                    { label: 'Score band', key: 'predictiveScoreBand', type: 'select', options: [{ label: 'Hot', value: 'HOT' }, { label: 'Warm', value: 'WARM' }, { label: 'Cold', value: 'COLD' }, { label: 'At risk', value: 'RISK' }] },
                    { label: 'Score confidence', key: 'predictiveConfidence', type: 'number' },
                    { label: 'Likelihood to convert', key: 'predictiveConversionProbability', type: 'number' },
                    { label: 'Stall risk', key: 'predictiveStallRisk', type: 'number' },
                    ...customFieldFilterFields(customFieldDefinitions),
                ], modelScoringOn)}
                onApply={applyFilterGroups}
            />

            <DataTable
                storageKey="leads-table"
                fixedLayout
                data={data}
                columns={allColumns}
                defaultColumnVisibility={columnDefaults}
                loading={loading}
                error={fetchError}
                onRetry={fetchData}
                getRowId={(row) => row.id}
                onRowClick={(row) => router.push(`/dashboard/leads/${row.id}`)}
                sort={sort}
                onSortChange={(next) => changeList({ sort: next ? `${next.desc ? "-" : ""}${next.id}` : "" })}
                enableRowSelection
                rowSelectionIds={selectedRows}
                onRowSelectionIdsChange={(ids) => {
                    setSelectedRows(ids);
                    if (isAllSelected) setIsAllSelected(false);
                }}
                totalItems={totalItems}
                isAllSelected={isAllSelected}
                onSelectAllFiltered={handleSelectAllFiltered}
                onClearSelection={clearSelection}
                pageIndex={pageIndex}
                pageSize={pageSize}
                pageSizeOptions={[25, 50, 100]}
                onPaginationChange={(next) => updateListUrl({ page: next.pageIndex, size: next.pageSize })}
                toolbarActions={
                    <ListToolbar
                        search={{ value: search, onChange: (value) => changeList({ q: value }), placeholder: "Search name, email, phone, company", label: "Search leads", inputId: "leads-search", wide: true }}
                        quickFilters={[
                            { value: "all", label: "All", count: viewCount("all") },
                            { value: "OPEN", label: "Open", count: viewCount("OPEN") },
                            { value: "CONVERTED", label: "Converted", count: viewCount("CONVERTED") },
                            { value: "LOST", label: "Lost", count: viewCount("LOST") },
                        ]}
                        quickFilter={categoryView}
                        onQuickFilterChange={(value) => changeList({ view: value as CategoryView })}
                        besideQuickFilters={showOwnerFilter ? <OwnerFilter value={owner} onChange={(value) => changeList({ owner: value })} users={users} currentUserId={user?.id} /> : null}
                        chips={chips}
                        onClearAll={() => applyFilterGroups([])}
                        actions={<Button variant="outline" size="sm" onClick={() => setFilterOpen(true)}><FilterIcon className="size-4" />Filters{activeFilterCount ? ` (${activeFilterCount})` : ""}</Button>}
                    />
                }
                rowActions={(lead) => (
                    <>
                        <IconButton label={`Preview ${lead.name}`} onClick={() => setQuickViewLeadId(lead.id)}><Eye className="size-4" /></IconButton>
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon-sm" aria-label={`More actions for ${lead.name}`}><MoreHorizontal className="size-4" /></Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                                {canEdit ? <DropdownMenuItem onSelect={() => setLeadToEdit(lead)}><Pencil className="size-4" />Edit</DropdownMenuItem> : null}
                                {telephonyEnabled && !lead.phoneReviewReason && (lead.phone || lead.phoneHidden) ? <DropdownMenuItem onSelect={() => callLead(lead)}><Phone className="size-4" />Call</DropdownMenuItem> : null}
                                {telephonyEnabled ? <DropdownMenuItem onSelect={() => setDispositionLead(lead)}><PhoneCall className="size-4" />Disposition</DropdownMenuItem> : null}
                                {/* The composer re-checks the address and Do not Email and says why when the lead can't be emailed. */}
                                <DropdownMenuItem onSelect={() => setEmailTarget({ lead, at: Date.now() })}><Mail className="size-4" />Send email</DropdownMenuItem>
                                <WhatsAppMenuItem lead={lead} />
                                <DropdownMenuItem onSelect={() => setTaskLead(lead)}><ListPlus className="size-4" />Add task</DropdownMenuItem>
                            </DropdownMenuContent>
                        </DropdownMenu>
                    </>
                )}
                mobileCard={(lead) => (
                    <div className="space-y-1">
                        <div className="flex items-start justify-between gap-2">
                            <span className="min-w-0 truncate font-medium">{lead.name}</span>
                            <LeadStatusBadge value={lead.status} />
                        </div>
                        <div className="truncate text-sm text-muted-foreground">{lead.company || lead.phone ? <>{lead.company}{lead.company && lead.phone ? " · " : ""}{lead.phone ? <PhoneText value={lead.phone} /> : null}{lead.phone && lead.phoneReviewReason ? <span className="text-status-warning-foreground"> · Needs review</span> : null}</> : lead.email}</div>
                        <div className="text-xs text-muted-foreground">
                            {lead.ownerName ?? "Unassigned"}{lead.lastActivityAt ? ` · ${shortTimeAgo(lead.lastActivityAt)}` : ""}
                        </div>
                    </div>
                )}
                emptyState={hasNarrowing ? {
                    title: "No leads match",
                    description: "Try another search, view or filter.",
                    kind: "no-match",
                    action: <Button variant="outline" onClick={() => changeList({ q: "", view: "all", owner: "", filters: "" })}>Clear search and filters</Button>,
                } : {
                    title: "No leads yet",
                    description: "Add your first lead, or connect a form or integration to bring them in.",
                    ...(canCreate ? { action: <CreateLeadDialog onSuccess={fetchData} /> } : {}),
                }}
            />

            <SelectionBar
                // Leaves the bottom right corner to the WhatsApp chat button.
                className="max-md:in-data-[chat-button=on]:bottom-36 md:in-data-[chat-button=on]:max-w-[calc(100vw-176px)]"
                count={selectedCount}
                totalMatching={totalItems}
                allMatchingSelected={isAllSelected}
                onSelectAllMatching={handleSelectAllFiltered}
                onClear={clearSelection}
                actions={[
                    ...(canEdit ? [{ label: "Change status", icon: <Tag className="size-4" />, onClick: () => { setBulkStatus(""); setBulkStatusOpen(true); } }] : []),
                    ...(canEdit ? [{ label: "Update a field", icon: <PencilLine className="size-4" />, onClick: () => setFieldUpdateOpen(true) }] : []),
                    ...(canAssign ? [{ label: "Assign", icon: <UserCog className="size-4" />, onClick: () => { setBulkAssignUserId(null); setBulkAssignReason(""); setBulkAssignOpen(true); } }] : []),
                    ...(canAddToList ? [{ label: "Add to list", icon: <ListPlus className="size-4" />, onClick: () => setAddToListOpen(true) }] : []),
                    ...(canEdit ? [{ label: "Do not contact", icon: <BellOff className="size-4" />, onClick: () => setContactFlagsOpen(true) }] : []),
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
                entityType="LEAD"
                resolveIds={getSelectedLeadIds}
                recordLabel={(id) => data.find((lead) => String(lead.id) === id)?.name}
                onDone={() => { clearSelection(); fetchData(); }}
            />

            {fieldUpdateOpened ? (
                <BulkFieldUpdateDialog
                    open={fieldUpdateOpen}
                    onClose={() => setFieldUpdateOpen(false)}
                    module="LEAD"
                    count={selectedCount}
                    // "Select all matching" sends the list's own search and filters; the server finds the leads.
                    selection={() => (isAllSelected ? { all: true, filters: effectiveFilters, q: search.trim() || null } : { ids: selectedRows.map(String) })}
                    onChanged={() => { clearSelection(); fetchData(); fetchCounts(); }}
                    onShowRecent={() => setBulkChangesOpen(true)}
                />
            ) : null}
            {bulkChangesOpened ? <BulkChangesDialog open={bulkChangesOpen} onClose={() => setBulkChangesOpen(false)} module="LEAD" onChanged={() => { fetchData(); fetchCounts(); }} /> : null}

            <CallWithVoiceBotDialog
                open={voiceBotOpen}
                onClose={() => setVoiceBotOpen(false)}
                count={selectedCount}
                noun={["lead", "leads"]}
                recordName={selectedCount === 1 && !isAllSelected ? data.find((lead) => String(lead.id) === String(selectedRows[0]))?.name ?? null : null}
                resolveTargets={async () => (await getSelectedLeadIds()).map((leadId) => ({ leadId }))}
                onQueued={clearSelection}
            />

            <StandardDialog
                open={bulkStatusOpen}
                onClose={() => setBulkStatusOpen(false)}
                title={`Change status of ${plural(selectedCount, "lead", "leads")}`}
                maxWidth="xs"
                actions={<>
                    <Button variant="outline" onClick={() => setBulkStatusOpen(false)}>Cancel</Button>
                    <Button disabled={!bulkStatus} isLoading={bulkBusy} onClick={handleBulkStatus}>Change status</Button>
                </>}
            >
                <div className="space-y-1.5 pb-1">
                    <Label htmlFor="bulk-lead-status">New status</Label>
                    <Select value={bulkStatus} onValueChange={setBulkStatus}>
                        <SelectTrigger id="bulk-lead-status" className="w-full"><SelectValue placeholder="Choose a status" /></SelectTrigger>
                        <SelectContent>
                            {statuses.filter((status) => status.isActive).map((status) => (
                                <SelectItem key={status.key} value={status.key}>{status.label}</SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </div>
            </StandardDialog>

            <StandardDialog
                open={addToListOpen}
                onClose={() => setAddToListOpen(false)}
                title={`Add ${plural(selectedCount, "lead", "leads")} to a list`}
                maxWidth="xs"
                actions={<>
                    <Button variant="outline" onClick={() => setAddToListOpen(false)}>Cancel</Button>
                    <Button onClick={handleAddToList} isLoading={bulkBusy} disabled={!targetListId}>Add to list</Button>
                </>}
            >
                <div className="space-y-1.5 pb-1">
                    <Label htmlFor="bulk-lead-list">List</Label>
                    <Select value={targetListId} onValueChange={setTargetListId}>
                        <SelectTrigger id="bulk-lead-list" className="w-full"><SelectValue placeholder="Choose a list" /></SelectTrigger>
                        <SelectContent>
                            {staticLists.map((list) => <SelectItem key={list.id} value={list.id}>{list.name}</SelectItem>)}
                        </SelectContent>
                    </Select>
                    {staticLists.length === 0 ? <p className="text-xs text-muted-foreground">There are no static lists yet. <Link href="/dashboard/lists" className="text-primary hover:underline">Create one in Lists</Link>.</p> : null}
                </div>
            </StandardDialog>

            <StandardDialog
                open={bulkAssignOpen}
                onClose={() => setBulkAssignOpen(false)}
                title={`Assign ${plural(selectedCount, "lead", "leads")}`}
                maxWidth="xs"
                actions={<>
                    <Button variant="outline" onClick={() => setBulkAssignOpen(false)}>Cancel</Button>
                    <Button onClick={handleBulkAssign} isLoading={bulkBusy} disabled={!bulkAssignUserId || !bulkAssignReason.trim()}>Assign</Button>
                </>}
            >
                <div className="space-y-4 pb-1">
                    <div className="space-y-1.5">
                        <Label htmlFor="bulk-lead-owner">New owner</Label>
                        <RecordPicker id="bulk-lead-owner" entity="user" value={bulkAssignUserId} allowClear={false} onChange={(id) => setBulkAssignUserId(id)} placeholder="Choose a person" />
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="bulk-lead-reason">Reason <span aria-hidden className="text-destructive">*</span></Label>
                        <Textarea id="bulk-lead-reason" aria-required placeholder="Why are these leads being reassigned?" rows={2} value={bulkAssignReason} onChange={(event) => setBulkAssignReason(event.target.value)} />
                    </div>
                </div>
            </StandardDialog>

            <EmailComposerDialog composer={listComposer} recordLabel={emailTarget?.lead.name || "Lead"} onSent={fetchData} />
            {telephonyEnabled ? <LogCallOutcomeDialog open={!!dispositionLead} onClose={() => setDispositionLead(null)} leadId={dispositionLead?.id} onLogged={() => { fetchData(); fetchCounts(); }} /> : null}

            {previewOpened ? <RecordPreview entityId={quickViewLeadId} isOpen={!!quickViewLeadId} onClose={() => setQuickViewLeadId(null)} onEdit={canEdit ? (lead) => { setQuickViewLeadId(null); setLeadToEdit(lead); } : undefined} /> : null}

            <CreateTaskDialog open={!!taskLead} onClose={() => setTaskLead(null)} leadId={taskLead?.id} recordName={taskLead?.name || "Lead"} onCreated={() => emitRecordsChanged("task")} />
            {leadToEdit && (
                <EditLeadDialog open={!!leadToEdit} onOpenChange={(open) => { if (!open) setLeadToEdit(null); }} lead={leadToEdit} onSuccess={() => { setLeadToEdit(null); fetchData(); }} />
            )}
        </div>
    );
}

