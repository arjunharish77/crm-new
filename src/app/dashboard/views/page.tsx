"use client";

import { customFieldFilterFields, useCustomFieldDefinitions } from "@/components/common/custom-field-columns";
import { HoverLink } from "@/components/common/hover-link";

import { ErrorState } from "@/components/common/error-state";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { isPartnerUser } from "@/lib/navigation-access";
import { PageHeader, type PageHeaderMenuItem } from "@/components/layout/page-header";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { ListToolbar } from "@/components/common/list-toolbar";
import { StatusBadge } from "@/components/common/status-badge";
import { LeadStatusBadge } from "@/components/leads/lead-status";
import { endOfWorkspaceToday, taskDueSegment } from "@/components/tasks/task-overdue";
import { cardPillColumn, filterSummary, viewCellKind } from "@/components/views/view-display";
import { formatMoney } from "@/lib/display/format";
import { humanizeEnum } from "@/lib/display/status";
import { plural } from "@/lib/bulk-selection";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DataTable } from "@/components/ui/data-table";
import type { ColumnDef } from "@tanstack/react-table";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/common/empty-state";
import { PhoneText } from "@/components/common/phone-text";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { useCanAnyType, useRecordAccess } from "@/hooks/use-record-access";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { NEW_TAB, SaveViewDialog } from "@/components/views/save-view-dialog";
import { fieldLabel, getSmartViewFields, isSmartViewModule, isSmartViewModuleEnabled, smartViewModuleDisabledReason, smartViewModuleLabel, type CaseViewOptions, type SmartViewReferenceOptions } from "@/components/views/smart-view-fields";
import { useSmartViewFeatures } from "@/components/views/use-smart-view-features";
import { ViewTabStrip } from "@/components/views/view-tab-strip";
import { defaultViewId } from "@/components/views/view-tabs";
import { applySmartViewFilters, unusableCondition } from "@/components/views/smart-view-filtering";
import { unsupportedFilterMessage } from "@/lib/query-filters";
import { SERVER_FILTERED_PATHS, serverListUrl, serverSortKey, toServerQuery, type ServerGroup } from "@/components/views/smart-view-server-query";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useUrlState } from "@/hooks/use-url-state";
import { tableExportRequest } from "@/lib/table-export-keys";
import { viewRecordHref, viewRecordLabel, ViewRowActionsMenu } from "@/components/views/view-row-actions";
import { apiFetch } from "@/lib/api";
import { CLOSED_LEAD, CLOSED_OPPORTUNITY } from "@/lib/closed-links";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { stageTime } from "@/lib/stage-rules";
import { fetchCached } from "@/lib/views-metadata-cache";
import { cn } from "@/lib/utils";
import { FilterConfig } from "@/types/filters";
import { SmartViewModule, SmartViewTab } from "@/types/smart-views";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { LayoutList, Plus, RefreshCw, Star } from "lucide-react";
import { toast } from "sonner";
import { getFavoriteRecords, isFavoriteRecord, recordRecentView, toggleFavoriteRecord } from "@/lib/recent-records";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { useArchiveActions } from "@/hooks/use-archive-actions";
import { UsedByList } from "@/components/common/used-by-note";
import { usedByLines, type UsedBy } from "@/lib/used-by";
import { ArchivedItemsSection } from "@/components/common/archived-items-section";

type ViewRecord = {
    id: string;
    name: string;
    module?: string;
    ownerId?: string;
    isDefault: boolean;
    isPinned?: boolean;
    isShared: boolean;
    scope?: "PRIVATE" | "SHARED" | "ROLE" | "TENANT_DEFAULT";
    tabs?: SmartViewTab[];
    sharedUserIds?: string[];
    sharedTeamIds?: string[];
    sharedSalesGroupIds?: string[];
    sharedRoleIds?: string[];
    displayOrder?: number;
    defaultModule?: string | null;
    defaultPersona?: "ADMIN" | "MANAGER" | "REP" | "PARTNER" | null;
    viewCount?: number;
    lastOpenedAt?: string | null;
    isArchived?: boolean;
    isStale?: boolean;
    possibleDuplicateOfId?: string | null;
    comments?: Array<{ id: string; body: string; createdBy: string; createdAt: string }>;
};

type CurrentUser = {
    id?: string;
    teamId?: string | null;
    isTenantAdmin?: boolean;
    isPlatformAdmin?: boolean;
    role?: string | { name: string; permissions?: any } | null;
};

// Quick actions mutate Lead/Opportunity/Activity/Task records -- gate them by the same
// module write-permission levels the Role admin UI already exposes (leads/opportunities/
// activities). Tasks has no such module axis (confirmed elsewhere: task access is governed
// by recordAccess, not a permission module), so task quick actions are left ungated here and
// rely on the server-side checks each task route already performs.
function hasModuleWriteAccess(user: CurrentUser | null, module: SmartViewModule) {
    if (!user) return false;
    if (user.isTenantAdmin || user.isPlatformAdmin) return true;
    const permissions = user.role && typeof user.role === "object" ? (user.role as any).permissions : null;
    const key = module === "LEADS" ? "leads" : module === "OPPORTUNITIES" ? "opportunities" : module === "ACTIVITIES" ? "activities" : null;
    if (!key) return true;
    const level = permissions?.modules?.[key];
    return level === "write" || level === "full";
}

const EMPTY_FILTERS: FilterConfig = { conditions: [], logic: "AND" };
// Leads, opportunities and activities filter on the server (smart-view-server-query.ts): a tab
// loads one page of matches with the exact total. Other modules, and a tab using a filter the
// server can't apply, filter in the browser, so such a tab must load every record it filters or a
// match past the first page would silently be missing (complete data, UI/UX plan §5.9): it loads
// page by page up to ROW_CAP, and past that says exactly how many records it checked.
const PAGE_SIZE = 500;
const ROW_CAP = 5000;
type Coverage = { checked: number; total: number };

const DEFAULT_COLUMNS: Record<SmartViewModule, string[]> = {
    LEADS: ["name", "email", "status", "source", "score", "createdAt"],
    OPPORTUNITIES: ["title", "amount", "stageId", "priority", "expectedCloseDate"],
    ACTIVITIES: ["typeId", "outcome", "notes", "dueAt", "slaStatus"],
    TASKS: ["title", "status", "priority", "ownerId", "dueAt"],
    CASES: ["subject", "caseNumber", "statusId", "priorityId", "ownerId", "resolutionDueAt"],
    APPLICATIONS: ["applicationNumber", "applicantName", "programName", "stageName", "intakeName", "createdAt"],
    PARTNERS: ["legalBusinessName", "status", "partnerLoginRole", "canAccessPayouts"],
    PAYOUTS: ["partnerId", "status", "amount", "isHeld", "createdAt"],
    REPORTS: ["name", "module", "createdBy", "createdAt"],
};

export default function ViewsPage() {
    const confirm = useConfirm();
    const askText = useAskText();
    const features = useSmartViewFeatures();
    const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    // The signed-in person's profile is already loaded for the whole app, so it isn't asked for again.
    const { user: signedInUser, isLoading: userLoading } = useAuth();
    const currentUser = signedInUser as CurrentUser | null;
    const userLoaded = !userLoading;
    // The user list is for people inside the workspace; the API refuses it to partners.
    const canListUsers = !!signedInUser && !isPartnerUser(signedInUser as Parameters<typeof isPartnerUser>[0]);
    const [views, setViews] = useState<ViewRecord[]>([]);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [builderOpen, setBuilderOpen] = useState(false);
    const [editingView, setEditingView] = useState<ViewRecord | null>(null);
    // Which tab the editor opens on; null is the first one.
    const [builderTab, setBuilderTab] = useState<string | null>(null);
    // The open view and tab are in the address, so Back from a record returns to the same tab and a
    // link opens it. With no view named, the person's default view is open.
    const [viewParam, setViewParam] = useUrlState<string>("viewId", "");
    const [tabParam, setTabParam] = useUrlState<string>("tab", "");
    const [startViewId, setStartViewId] = useState<string | null>(null);
    // "Pin/favorite support" (gap checklist's "recent/favorite records" item) -- a personal,
    // per-browser favorite list, distinct from a SavedView's own `isPinned` field (that one is
    // the view's own creator-set property, shown to everyone it's shared with; this is this
    // viewer's own quick-access list, same as the star toggle Leads/Opportunities detail pages
    // now have).
    const [favoriteViewIds, setFavoriteViewIds] = useState<string[]>([]);
    const [recordsByTab, setRecordsByTab] = useState<Record<string, any[]>>({});
    const [tabErrors, setTabErrors] = useState<Record<string, string | undefined>>({});
    // Tabs whose records this person may not open.
    const [closedTabs, setClosedTabs] = useState<Record<string, string | undefined>>({});
    const [truncatedTabs, setTruncatedTabs] = useState<Record<string, Coverage | undefined>>({});
    const [loadingRecords, setLoadingRecords] = useState(false);
    const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
    const [search, setSearch] = useState("");
    const typedSearch = useDebouncedValue(search, 300);
    // Clearing the search, or opening another tab, counts at once.
    const debouncedSearch = search.trim() ? typedSearch : "";
    // Server-filtered tabs: totals for the tab headers, and the active tab's current page.
    const [tabTotals, setTabTotals] = useState<Record<string, number | undefined>>({});
    const [browserOnlyTabs, setBrowserOnlyTabs] = useState<Record<string, string>>({});
    const [pageState, setPageState] = useState({ pageIndex: 0, pageSize: 50 });
    const [tableSort, setTableSort] = useState<{ id: string; desc: boolean } | null>(null);
    const [serverRows, setServerRows] = useState<any[]>([]);
    const [serverTotal, setServerTotal] = useState(0);
    const [serverLoading, setServerLoading] = useState(false);
    const [serverError, setServerError] = useState<string | null>(null);
    const [chipTotals, setChipTotals] = useState<Record<string, number | null>>({});
    const [refreshToken, setRefreshToken] = useState(0);
    const [users, setUsers] = useState<Array<{ id: string; name?: string | null; email?: string | null }>>([]);
    const [leadLists, setLeadLists] = useState<Array<{ id: string; name: string }>>([]);
    const [activityTypes, setActivityTypes] = useState<Array<{ id: string; name: string }>>([]);
    const [opportunityTypes, setOpportunityTypes] = useState<any[]>([]);
    const [selectedRecordIds, setSelectedRecordIds] = useState<string[]>([]);
    const [showArchived, setShowArchived] = useState(false);
    const [transferDialogOpen, setTransferDialogOpen] = useState(false);
    const [transferTargetUserId, setTransferTargetUserId] = useState("");
    const [commentsDialogOpen, setCommentsDialogOpen] = useState(false);
    const [commentDraft, setCommentDraft] = useState("");
    const [postingComment, setPostingComment] = useState(false);
    const [caseOptions, setCaseOptions] = useState<CaseViewOptions | null>(null);
    const [deepLinkSummary, setDeepLinkSummary] = useState<{ id: string; name: string; ownerId: string; ownerName: string } | null>(null);
    const [requestingAccess, setRequestingAccess] = useState(false);

    const canShareViews = !!(currentUser?.isTenantAdmin || currentUser?.isPlatformAdmin);
    const stagesByOpportunityTypeId = useMemo(
        () => new Map(opportunityTypes.map((type: any) => [type.id, type.stages ?? []])),
        [opportunityTypes]
    );

    const fetchViews = useCallback(async () => {
        setFetchError(null);
        try {
            const data = await apiFetch<ViewRecord[]>("/saved-views?module=ALL");
            // Saved filters of other pages (the audit log) are kept in the same place; they aren't views.
            setViews((Array.isArray(data) ? data : []).filter((view) => normalizeTabs(view).length > 0));
        } catch {
            setFetchError("The views couldn't be loaded.");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        setFavoriteViewIds(getFavoriteRecords().filter((r) => r.type === "view").map((r) => r.id));
    }, []);

    const toggleFavoriteView = () => {
        if (!selectedView) return;
        const next = toggleFavoriteRecord("view", selectedView.id, selectedView.name);
        setFavoriteViewIds(next.filter((r) => r.type === "view").map((r) => r.id));
    };

    useEffect(() => {
        fetchViews();
        apiFetch<any[]>("/lead-lists").then((data) => setLeadLists(Array.isArray(data) ? data : [])).catch(() => setLeadLists([]));
        fetchCached("activity-types", () => apiFetch<any[]>("/activity-types")).then((data) => setActivityTypes(Array.isArray(data) ? data : [])).catch(() => setActivityTypes([]));
        fetchCached("opportunity-types", () => apiFetch<any[]>("/opportunity-types")).then((data) => setOpportunityTypes(Array.isArray(data) ? data : [])).catch(() => setOpportunityTypes([]));
    }, [fetchViews]);

    useEffect(() => {
        if (!canListUsers) return;
        fetchCached("users", () => apiFetch<any[]>("/users")).then((data) => setUsers(Array.isArray(data) ? data : [])).catch(() => setUsers([]));
    }, [canListUsers]);

    // The default view is worked out once, so changing the default doesn't switch the open view.
    useEffect(() => {
        if (!userLoaded || loading || !views.length) return;
        setStartViewId((current) => current ?? defaultViewId(views, currentUser));
    }, [userLoaded, loading, views, currentUser]);

    // A deep-linked View that isn't in this user's normal (access-filtered) list means they
    // don't have access to it -- look up just enough to offer "Request access" without
    // exposing its actual data.
    useEffect(() => {
        if (loading) return;
        if (!viewParam || views.some((view) => view.id === viewParam)) {
            setDeepLinkSummary(null);
            return;
        }
        apiFetch<any>(`/saved-views/${encodeURIComponent(viewParam)}/summary`).then(setDeepLinkSummary).catch(() => setDeepLinkSummary(null));
    }, [viewParam, views, loading]);

    const selectedView = useMemo(
        () => userLoaded ? views.find((view) => view.id === viewParam) ?? views.find((view) => view.id === (startViewId ?? defaultViewId(views, currentUser))) ?? views[0] ?? null : null,
        [viewParam, startViewId, views, userLoaded, currentUser]
    );

    const tabs = useMemo(() => normalizeTabs(selectedView), [selectedView]);
    const activeTab = useMemo(
        () => tabs.find((tab) => tab.id === tabParam) ?? tabs[0] ?? null,
        [tabParam, tabs]
    );
    const selectTab = (id: string) => setTabParam(id === tabs[0]?.id ? "" : id);

    useEffect(() => {
        setSearch("");
        setSelectedRecordIds([]);
    }, [selectedView?.id, activeTab?.id]);

    // The names of case statuses, priorities, types and queues, once a tab lists cases.
    const showsCases = features.casesEnabled && tabs.some((tab) => tab.module === "CASES");
    useEffect(() => {
        if (showsCases) loadCaseOptions().then(setCaseOptions);
    }, [showsCases]);

    // Each server-filtered tab's filter group (null = no filters). A tab missing here filters in
    // the browser.
    const serverQueries = useMemo(() => {
        const queries: Record<string, ServerGroup | null> = {};
        for (const tab of tabs) {
            if (!SERVER_FILTERED_PATHS[tab.module] || browserOnlyTabs[tab.id]) continue;
            const query = toServerQuery(tab.module, tab.filters);
            if (query.ok) queries[tab.id] = query.group;
        }
        return queries;
    }, [tabs, browserOnlyTabs]);
    const isServerTab = useCallback((tabId: string) => Object.prototype.hasOwnProperty.call(serverQueries, tabId), [serverQueries]);
    const activeIsServer = !!activeTab && isServerTab(activeTab.id);
    const activeServerGroup = activeTab && activeIsServer ? serverQueries[activeTab.id] : null;
    // The server refused a filter (it can't apply it): filter that tab in the browser instead.
    const fallBackToBrowser = useCallback((tabId: string, error: any) => {
        if (error?.body?.code !== "FILTER_UNSUPPORTED") return false;
        setBrowserOnlyTabs((current) => ({ ...current, [tabId]: String(error.body.field ?? "") }));
        return true;
    }, []);

    // One tab: how many records match and, when it filters in the browser, the records themselves.
    const loadTab = useCallback(async (tab: SmartViewTab): Promise<{ records: any[]; total?: number; coverage?: Coverage; error?: string; closed?: string } | null> => {
        if (!isSmartViewModuleEnabled(tab.module, features)) {
            return { records: [], closed: smartViewModuleDisabledReason(tab.module) ?? noAccessText(tab.module) };
        }
        try {
            if (isServerTab(tab.id)) {
                const response: any = await apiFetch(serverListUrl(tab.module, [serverQueries[tab.id]], { page: 1, limit: 1 }));
                return { records: [], total: Number(response?.meta?.total ?? 0) };
            }
            const { records, coverage } = await fetchRecordsForTab(tab, currentUser, canListUsers);
            const unusable = unusableCondition(records, tab.filters ?? EMPTY_FILTERS, new Set(getSmartViewFields(tab.module, { modelScoringOn: true }).map((field) => field.key)));
            if (unusable) return { records: [], error: unsupportedFilterMessage(unusable) };
            return { records: applySmartViewFilters(records, tab.filters ?? EMPTY_FILTERS), coverage: coverage.checked < coverage.total ? coverage : undefined };
        } catch (error: any) {
            if (isServerTab(tab.id) && fallBackToBrowser(tab.id, error)) return null; // loaded again, filtered here
            if (error?.status === 403) return { records: [], closed: noAccessText(tab.module) };
            return { records: [], error: error?.status === 408 ? "This tab took too long to load. Add a filter so it has fewer records." : error?.message || `${smartViewModuleLabel(tab.module)} couldn't be loaded.` };
        }
    }, [currentUser, canListUsers, features, isServerTab, serverQueries, fallBackToBrowser]);

    // Tabs show their counts as they arrive, so a slow one doesn't hold up the others. A load for a
    // view that is no longer open is dropped.
    const loadRun = useRef(0);
    const loadRecords = useCallback(async (nextTabs: SmartViewTab[]) => {
        const run = ++loadRun.current;
        if (!nextTabs.length) return;
        setLoadingRecords(true);
        await Promise.all(nextTabs.map(async (tab) => {
            const result = await loadTab(tab);
            if (!result || run !== loadRun.current) return;
            setRecordsByTab((current) => ({ ...current, [tab.id]: result.records }));
            setTabTotals((current) => ({ ...current, [tab.id]: result.total }));
            setTruncatedTabs((current) => ({ ...current, [tab.id]: result.coverage }));
            setTabErrors((current) => ({ ...current, [tab.id]: result.error }));
            setClosedTabs((current) => ({ ...current, [tab.id]: result.closed }));
        }));
        if (run !== loadRun.current) return;
        setLastUpdatedAt(new Date().toISOString());
        setLoadingRecords(false);
    }, [loadTab]);

    // Another view starts empty: older views can share a tab id.
    useEffect(() => {
        setRecordsByTab({});
        setTabTotals({});
        setTruncatedTabs({});
        setTabErrors({});
        setClosedTabs({});
        setBrowserOnlyTabs((current) => (Object.keys(current).length ? {} : current));
    }, [selectedView?.id]);

    useEffect(() => {
        if (!userLoaded) return;
        loadRecords(tabs);
    }, [userLoaded, loadRecords, tabs]);

    const refresh = useCallback(() => {
        loadRecords(tabs);
        setRefreshToken((current) => current + 1);
    }, [loadRecords, tabs]);

    // A new tab starts on page 1 in its own sort order; a new search goes back to page 1.
    useEffect(() => {
        setPageState((current) => ({ ...current, pageIndex: 0 }));
        setServerRows([]);
        setTableSort(activeTab?.sort?.field ? { id: activeTab.sort.field, desc: activeTab.sort.order !== "asc" } : null);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTab?.id, selectedView?.id]);
    useEffect(() => {
        setPageState((current) => ({ ...current, pageIndex: 0 }));
    }, [debouncedSearch]);

    // The active server-filtered tab's page: its matches, searched and sorted on the server.
    useEffect(() => {
        if (!userLoaded || !activeTab || !activeIsServer) return;
        let cancelled = false;
        setServerLoading(true);
        setServerError(null);
        apiFetch<any>(serverListUrl(activeTab.module, [activeServerGroup], {
            page: pageState.pageIndex + 1,
            limit: pageState.pageSize,
            search: debouncedSearch,
            sort: tableSort,
        }))
            .then((response) => {
                if (cancelled) return;
                const data = Array.isArray(response?.data) ? response.data : [];
                setServerRows(decorateRecords(activeTab.module, data, currentUser));
                setServerTotal(Number(response?.meta?.total ?? data.length));
            })
            .catch((error: any) => {
                if (cancelled) return;
                setServerRows([]);
                setServerTotal(0);
                if (!fallBackToBrowser(activeTab.id, error)) setServerError(error?.message || `${smartViewModuleLabel(activeTab.module)} couldn't be loaded.`);
            })
            .finally(() => {
                if (!cancelled) setServerLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [activeTab, activeIsServer, activeServerGroup, pageState, debouncedSearch, tableSort, refreshToken, userLoaded, currentUser, fallBackToBrowser]);

    // Count chips on a server-filtered tab: the tab's filters plus the chip's, counted on the
    // server. A chip the server can't count shows a dash rather than a guess.
    useEffect(() => {
        if (!activeTab || !activeIsServer || !activeTab.countChips?.length) {
            setChipTotals({});
            return;
        }
        let cancelled = false;
        setChipTotals({});
        Promise.all(activeTab.countChips.map(async (chip) => {
            const query = toServerQuery(activeTab.module, { logic: "AND", conditions: [{ id: chip.id, field: chip.field, operator: chip.operator, value: chip.value }] });
            if (!query.ok) return [chip.id, null] as const;
            try {
                const response: any = await apiFetch(serverListUrl(activeTab.module, [activeServerGroup, query.group], { page: 1, limit: 1 }));
                return [chip.id, Number(response?.meta?.total ?? 0)] as const;
            } catch {
                return [chip.id, null] as const;
            }
        })).then((entries) => {
            if (!cancelled) setChipTotals(Object.fromEntries(entries));
        });
        return () => {
            cancelled = true;
        };
    }, [activeTab, activeIsServer, activeServerGroup, refreshToken]);

    const cloneView = async (view: ViewRecord) => {
        try {
            await apiFetch(`/saved-views/${view.id}?action=clone`, { method: "POST" });
            toast.success("View duplicated");
            fetchViews();
        } catch {
            toast.error("The view couldn't be duplicated");
        }
    };

    // Delete moves the view to "Recently deleted" (decision 31): Undo in the toast, restore for 30
    // days. Archive / Show archived is a separate state that stays as it was.
    const [deletedToken, setDeletedToken] = useState(0);
    const { archive: archiveView } = useArchiveActions({ basePath: "/saved-views", archiveKind: "saved-view", noun: "view", onChange: () => { fetchViews(); setDeletedToken((token) => token + 1); } });
    const deleteView = async (view: ViewRecord) => {
        // Asks only when something reads the view; otherwise Undo in the toast is enough.
        const uses = (await apiFetch<{ uses: UsedBy }>(`/saved-views/${view.id}/used-by`).catch(() => null))?.uses ?? [];
        if (usedByLines(uses).length && !(await confirm({ title: `Delete ${view.name}?`, body: <UsedByList uses={uses} advice="Give these another view first. They can't read this one once it's deleted." />, confirmLabel: "Delete", destructive: true }))) return;
        await archiveView({ id: view.id, name: view.name });
    };

    const updateView = async (view: ViewRecord, patch: Partial<ViewRecord>) => {
        try {
            const updated = await apiFetch<ViewRecord>(`/saved-views/${view.id}`, {
                method: "PATCH",
                body: JSON.stringify(patch),
            });
            setViews((current) => current.map((item) => item.id === view.id ? updated : item));
            if (viewParam !== updated.id) setViewParam(updated.id);
            toast.success("View updated");
            fetchViews();
        } catch (error: any) {
            toast.error(error?.message || "The view couldn't be updated");
        }
    };

    const toggleArchiveView = async (view: ViewRecord) => {
        await updateView(view, { isArchived: !view.isArchived });
    };

    const transferOwnership = async () => {
        if (!selectedView || !transferTargetUserId) return;
        await updateView(selectedView, { ownerId: transferTargetUserId });
        setTransferDialogOpen(false);
        setTransferTargetUserId("");
    };

    const openView = (id: string) => {
        setViewParam(id);
        setTabParam("");
        apiFetch(`/saved-views/${id}/open`, { method: "POST" }).catch(() => undefined);
        const view = views.find((v) => v.id === id);
        if (view) recordRecentView("view", id, view.name);
    };

    const postComment = async () => {
        if (!selectedView || !commentDraft.trim()) return;
        setPostingComment(true);
        try {
            const updated = await apiFetch<ViewRecord>(`/saved-views/${selectedView.id}/comments`, {
                method: "POST",
                body: JSON.stringify({ body: commentDraft.trim() }),
            });
            setViews((current) => current.map((item) => item.id === updated.id ? updated : item));
            setCommentDraft("");
        } catch (error: any) {
            toast.error(error?.message || "Failed to add comment");
        } finally {
            setPostingComment(false);
        }
    };

    const requestAccess = async () => {
        if (!deepLinkSummary) return;
        setRequestingAccess(true);
        try {
            await apiFetch(`/saved-views/${deepLinkSummary.id}/request-access`, { method: "POST" });
            toast.success("Access requested");
        } catch (error: any) {
            toast.error(error?.message || "Failed to request access");
        } finally {
            setRequestingAccess(false);
        }
    };

    const renameView = async (view: ViewRecord) => {
        const name = await askText({ title: "Rename view", label: "Name", defaultValue: view.name, required: true, singleLine: true, confirmLabel: "Rename" });
        if (!name?.trim() || name.trim() === view.name) return;
        await updateView(view, { name: name.trim() });
    };

    const moveView = async (view: ViewRecord, direction: -1 | 1) => {
        const ordered = [...views].sort((first, second) =>
            Number(first.displayOrder ?? 1000) - Number(second.displayOrder ?? 1000) || first.name.localeCompare(second.name),
        );
        const index = ordered.findIndex((item) => item.id === view.id);
        const swap = ordered[index + direction];
        if (!swap) return;
        await Promise.all([
            apiFetch(`/saved-views/${view.id}`, {
                method: "PATCH",
                body: JSON.stringify({ displayOrder: swap.displayOrder ?? (index + direction + 1) * 10 }),
            }),
            apiFetch(`/saved-views/${swap.id}`, {
                method: "PATCH",
                body: JSON.stringify({ displayOrder: view.displayOrder ?? (index + 1) * 10 }),
            }),
        ]);
        toast.success("View order updated");
        fetchViews();
    };

    const setPersonaDefault = async (view: ViewRecord, persona: ViewRecord["defaultPersona"]) => {
        await updateView(view, {
            isDefault: true,
            defaultModule: activeTab?.module ?? view.module ?? "LEADS",
            defaultPersona: persona,
        });
    };

    const activeRecords = recordsByTab[activeTab?.id ?? ""] ?? [];
    const visibleRecords = useMemo(() => applySearchAndSort(activeRecords, activeTab, search), [activeRecords, activeTab, search]);
    // Custom fields can be columns of lead and opportunity views.
    const leadCustomFields = useCustomFieldDefinitions("LEAD");
    const opportunityCustomFields = useCustomFieldDefinitions("OPPORTUNITY");
    const statusOptions = useLeadStatusOptions(activeTab);
    const references = useMemo<SmartViewReferenceOptions>(() => ({
        customFields: { LEADS: customFieldFilterFields(leadCustomFields), OPPORTUNITIES: customFieldFilterFields(opportunityCustomFields) },
        leadStatuses: statusOptions,
        modelScoringOn,
        caseOptions,
        users: users.map((user) => ({ label: user.name || user.email || "User", value: user.id })),
        activityTypes: activityTypes.map((type) => ({ label: type.name, value: type.id })),
        stages: opportunityTypes.flatMap((type: any) => (type.stages ?? []).map((stage: any) => ({ label: stage.name || stage.label, value: stage.id }))),
    }), [leadCustomFields, opportunityCustomFields, statusOptions, modelScoringOn, caseOptions, users, activityTypes, opportunityTypes]);
    const columns = useMemo(() => activeTab ? columnsForTab(activeTab, references) : [], [activeTab, references]);
    // What the tab shows, in words, so the filter is never hidden behind a count.
    const summary = useMemo(() => activeTab ? filterSummary(smartViewModuleLabel(activeTab.module), activeTab.filters, getSmartViewFields(activeTab.module, references)) : "", [activeTab, references]);
    // Server-filtered: the page the server returned. In the browser: a page of the filtered rows.
    const tableRows = useMemo(
        () => activeIsServer ? serverRows : visibleRecords.slice(pageState.pageIndex * pageState.pageSize, (pageState.pageIndex + 1) * pageState.pageSize),
        [activeIsServer, serverRows, visibleRecords, pageState],
    );
    const tableTotal = activeIsServer ? serverTotal : visibleRecords.length;
    // The view as a file: its filters and search go along (or, when it filters in the browser, the rows it found).
    const { can } = useRecordAccess();
    const canExportOpportunities = useCanAnyType("opportunities", "export");
    const canExportActivities = useCanAnyType("activities", "export");
    const mayExport = activeTab?.module === "LEADS" ? can("leads", "export") : activeTab?.module === "OPPORTUNITIES" ? canExportOpportunities : activeTab?.module === "ACTIVITIES" ? canExportActivities : true;
    const exportButton = activeTab && mayExport ? (
        <QueueExportButton
            key={activeTab.id}
            {...(activeTab.module === "CASES" || activeTab.module === "APPLICATIONS"
                ? { moduleName: "REPORTS" as const, filters: { ...tableExportRequest(activeTab.module), selectedIds: visibleRecords.map((record) => String(record.id)) } }
                : { moduleName: activeTab.module, filters: activeIsServer ? { urlFilters: JSON.stringify(activeServerGroup ? [activeServerGroup] : []), q: debouncedSearch.trim() || null } : { selectedIds: visibleRecords.map((record) => String(record.id)) } })}
            selectedIds={selectedRecordIds}
            currentPageIds={tableRows.map((record) => record.id)}
            totalItems={tableTotal}
            disabled={!tableTotal}
            size="sm"
        />
    ) : null;
    const tableColumns = useMemo<ColumnDef<any, any>[]>(() => activeTab ? columns.map((column, index) => ({
        id: column.key,
        accessorFn: (record: any) => displayValue(activeTab.module, record, column.key),
        header: column.label,
        enableSorting: activeIsServer && !!serverSortKey(activeTab.module, column.key),
        cell: ({ row }: { row: { original: any } }) => {
            const value = <ViewCell module={activeTab.module} record={row.original} column={column.key} />;
            // The first column opens the record (UI/UX plan §5.9).
            const href = index === 0 ? viewRecordHref(activeTab.module, row.original) : null;
            return href ? <HoverLink href={href} onClick={(event) => event.stopPropagation()} className="font-medium hover:underline">{value}</HoverLink> : value;
        },
    })) : [], [activeTab, columns, activeIsServer]);
    // Precomputed once per (records, chip config) change rather than recalculated on every
    // render (e.g. typing in search, toggling row selection) -- each chip re-scans up to 500
    // records through applySmartViewFilters, which isn't free to redo on unrelated re-renders.
    const chipCounts = useMemo(() => {
        const counts = new Map<string, number>();
        for (const chip of activeTab?.countChips ?? []) counts.set(chip.id, countForChip(activeRecords, chip));
        return counts;
    }, [activeRecords, activeTab?.countChips]);
    const visibleViews = useMemo(() => views.filter((view) => showArchived || !view.isArchived), [views, showArchived]);
    const duplicateOfView = selectedView?.possibleDuplicateOfId ? views.find((view) => view.id === selectedView.possibleDuplicateOfId) : null;
    const sharedWith = selectedView ? sharedWithText(selectedView) : "";
    // The API lets only the owner and admins change a view, so nobody else is offered it.
    const canEditView = !!selectedView && (canShareViews || (!!currentUser?.id && selectedView.ownerId === currentUser.id));
    const isFavorite = !!selectedView && favoriteViewIds.includes(selectedView.id);
    // `tab`: the tab the editor opens on, or NEW_TAB to add one.
    const openBuilder = (view: ViewRecord | null, tab: string | null = null) => {
        setEditingView(view);
        setBuilderTab(tab);
        setBuilderOpen(true);
    };

    const menuItems: PageHeaderMenuItem[] = [];
    if (selectedView && canEditView) {
        menuItems.push(
            { label: "Edit view", onSelect: () => openBuilder(selectedView) },
            { label: "Rename", onSelect: () => renameView(selectedView) },
        );
    }
    if (selectedView) {
        menuItems.push(
            { label: "Duplicate", onSelect: () => cloneView(selectedView) },
            { label: selectedView.comments?.length ? `Comments (${selectedView.comments.length})` : "Comments", onSelect: () => setCommentsDialogOpen(true) },
        );
    }
    if (selectedView && canEditView) {
        menuItems.push(
            { label: "Move up", onSelect: () => moveView(selectedView, -1), separatorBefore: true },
            { label: "Move down", onSelect: () => moveView(selectedView, 1) },
            { label: "Open by default", onSelect: () => setPersonaDefault(selectedView, null) },
        );
        if (canShareViews) {
            menuItems.push(
                { label: "Open by default for admins", onSelect: () => setPersonaDefault(selectedView, "ADMIN") },
                { label: "Open by default for managers", onSelect: () => setPersonaDefault(selectedView, "MANAGER") },
                { label: "Open by default for reps", onSelect: () => setPersonaDefault(selectedView, "REP") },
                { label: "Open by default for partners", onSelect: () => setPersonaDefault(selectedView, "PARTNER") },
            );
        }
    }
    if (showArchived || views.some((view) => view.isArchived)) {
        menuItems.push({ label: showArchived ? "Hide archived views" : "Show archived views", onSelect: () => setShowArchived((current) => !current), separatorBefore: true });
    }
    if (selectedView && canEditView) {
        menuItems.push({ label: selectedView.isArchived ? "Unarchive" : "Archive", onSelect: () => toggleArchiveView(selectedView), separatorBefore: true });
        if (canShareViews) menuItems.push({ label: "Transfer ownership", onSelect: () => { setTransferTargetUserId(""); setTransferDialogOpen(true); } });
        menuItems.push({ label: "Delete", onSelect: () => deleteView(selectedView), destructive: true });
    }

    // "…" while it loads, "Off" when the person can't open that record type, "—" when it couldn't load.
    const tabCount = (tab: SmartViewTab) => {
        if (closedTabs[tab.id]) return "Off";
        if (tabErrors[tab.id]) return "—";
        const count = isServerTab(tab.id) ? tabTotals[tab.id] : recordsByTab[tab.id]?.length;
        return count === undefined ? "…" : `${count.toLocaleString()}${truncatedTabs[tab.id] ? "+" : ""}`;
    };
    const cardPill = activeTab ? cardPillColumn(activeTab.module, columns.map((column) => column.key)) : null;
    const busy = loadingRecords || serverLoading;
    const rowMenu = (record: any) => activeTab ? (
        <ViewRowActionsMenu
            module={activeTab.module}
            record={record}
            quickActions={hasModuleWriteAccess(currentUser, activeTab.module) ? activeTab.quickActions ?? [] : []}
            users={users}
            leadLists={leadLists}
            activityTypes={activityTypes}
            stagesByOpportunityTypeId={stagesByOpportunityTypeId}
            onDone={refresh}
        />
    ) : null;

    return (
        <div className={cn(PAGE_WIDE, "space-y-3")}>
            {deepLinkSummary ? (
                <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted px-3 py-2 text-sm">
                    <span>
                        You don&apos;t have access to &quot;{deepLinkSummary.name}&quot;. It belongs to {deepLinkSummary.ownerName}.
                    </span>
                    <Button size="sm" variant="outline" disabled={requestingAccess} onClick={requestAccess}>
                        {requestingAccess ? "Requesting…" : "Request access"}
                    </Button>
                </div>
            ) : null}

            <PageHeader
                title="Views"
                description={!loading && userLoaded && !fetchError && selectedView && activeTab ? (
                    <>
                        <Select value={selectedView.id} onValueChange={openView}>
                            <SelectTrigger aria-label="View" className="h-8 w-full font-medium text-foreground sm:w-72">
                                <SelectValue placeholder="Choose a view" />
                            </SelectTrigger>
                            <SelectContent>
                                {(visibleViews.some((view) => view.id === selectedView.id) ? visibleViews : [selectedView, ...visibleViews]).map((view) => (
                                    <SelectItem key={view.id} value={view.id}>
                                        {view.name}{view.isArchived ? " (archived)" : ""}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        <Button variant="ghost" size="icon-sm" onClick={toggleFavoriteView} aria-pressed={isFavorite} aria-label={isFavorite ? "Remove from favourites" : "Add to favourites"}>
                            <Star className={cn("size-4", isFavorite ? "fill-amber-500 text-amber-500" : "text-muted-foreground")} />
                        </Button>
                        <span>{sharedWith}</span>
                        {selectedView.isPinned ? <Badge variant="outline">Pinned</Badge> : null}
                        {selectedView.isArchived ? <Badge variant="secondary">Archived</Badge> : null}
                        {selectedView.isStale ? <Badge variant="outline">Not used lately</Badge> : null}
                        {duplicateOfView ? <span>Shows the same as &quot;{duplicateOfView.name}&quot;</span> : null}
                    </>
                ) : undefined}
                primaryAction={<Button onClick={() => openBuilder(null)}><Plus className="size-4" />New view</Button>}
                menuItems={menuItems}
            />

            {loading || !userLoaded ? (
                <div role="status" className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">Loading views…</div>
            ) : fetchError ? (
                <ErrorState description={fetchError} onRetry={fetchViews} />
            ) : views.length === 0 ? (
                <EmptyState
                    icon={<LayoutList className="size-12 text-muted-foreground opacity-50" />}
                    title="No views yet"
                    description={`A view puts your lists side by side as tabs, for example new leads, today's tasks and open cases. ${canShareViews ? "Make one for yourself or share it with your team." : "The ones you make are private to you."}`}
                    action={<Button onClick={() => openBuilder(null)}><Plus className="size-4" />New view</Button>}
                />
            ) : selectedView && activeTab ? (
                <>
                    <ViewTabStrip
                        idPrefix="view"
                        label={`Tabs in ${selectedView.name}`}
                        tabs={tabs.map((tab) => ({ id: tab.id, name: tab.name, module: tab.module, count: tabCount(tab) }))}
                        activeId={activeTab.id}
                        onSelect={selectTab}
                        action={canEditView ? (
                            <Button variant="ghost" size="sm" onClick={() => openBuilder(selectedView, NEW_TAB)}>
                                <Plus className="size-4" />
                                <span className="max-sm:sr-only">Add tab</span>
                            </Button>
                        ) : null}
                    />

                    <div role="tabpanel" id="view-panel" aria-labelledby={`view-tab-${activeTab.id}`} className="space-y-3">
                        {closedTabs[activeTab.id] ? (
                            <ErrorState
                                kind="permission"
                                title={`${smartViewModuleLabel(activeTab.module)} aren't available to you`}
                                description={closedTabs[activeTab.id]}
                                action={canEditView ? <Button variant="outline" size="sm" onClick={() => openBuilder(selectedView, activeTab.id)}>Edit tab</Button> : null}
                            />
                        ) : <>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                            <p className="min-w-0 break-words">{summary}</p>
                            {canEditView ? <Button variant="link" size="sm" className="h-auto p-0" onClick={() => openBuilder(selectedView, activeTab.id)}>Edit tab</Button> : null}
                        </div>

                        {activeTab.countChips?.length ? (
                            <ul aria-label="Counts" className="flex flex-wrap gap-2">
                                {activeTab.countChips.map((chip) => (
                                    <li key={chip.id}>
                                        <Badge variant="secondary">
                                            {chip.label}: {activeIsServer
                                                ? (chipTotals[chip.id] === undefined ? "…" : chipTotals[chip.id] === null ? <span title="This count can't be worked out">—</span> : chipTotals[chip.id]!.toLocaleString())
                                                : (chipCounts.get(chip.id) ?? 0).toLocaleString()}
                                        </Badge>
                                    </li>
                                ))}
                            </ul>
                        ) : null}

                        {!activeIsServer && truncatedTabs[activeTab.id] ? (
                            <p role="status" className="rounded-lg border bg-muted px-3 py-2 text-sm">
                                Checked the first {truncatedTabs[activeTab.id]!.checked.toLocaleString()} of {truncatedTabs[activeTab.id]!.total.toLocaleString()} {smartViewModuleLabel(activeTab.module).toLowerCase()}. Later matches aren&apos;t shown.
                            </p>
                        ) : null}

                        {selectedRecordIds.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2">
                                <span className="text-sm font-medium">{selectedRecordIds.length} selected</span>
                                {exportButton}
                                <Button variant="ghost" size="sm" onClick={() => setSelectedRecordIds([])}>Clear</Button>
                            </div>
                        ) : null}

                        <DataTable
                            key={`${selectedView.id}:${activeTab.id}`}
                            className="border"
                            data={tableRows}
                            columns={tableColumns}
                            getRowId={(record) => String(record.id)}
                            loading={activeIsServer ? serverLoading : recordsByTab[activeTab.id] === undefined}
                            error={tabErrors[activeTab.id] || (activeIsServer ? serverError : null)}
                            onRetry={refresh}
                            toolbarActions={
                                <ListToolbar
                                    search={{ value: search, onChange: setSearch, placeholder: `Search ${smartViewModuleLabel(activeTab.module).toLowerCase()}`, label: `Search ${smartViewModuleLabel(activeTab.module).toLowerCase()} in this view` }}
                                    actions={<>
                                        {selectedRecordIds.length ? null : exportButton}
                                        <Button variant="outline" size="sm" onClick={refresh} disabled={busy} title={lastUpdatedAt ? `Updated ${relativeTime(lastUpdatedAt)}` : undefined}>
                                            <RefreshCw className={cn("size-4", busy && "animate-spin")} />
                                            Refresh
                                        </Button>
                                    </>}
                                />
                            }
                            emptyState={search.trim() ? {
                                title: "Nothing matches this search",
                                description: "Try other words, or clear the search.",
                                kind: "no-match",
                                action: <Button variant="outline" onClick={() => setSearch("")}>Clear search</Button>,
                            } : {
                                title: `No ${smartViewModuleLabel(activeTab.module).toLowerCase()} match this view`,
                                description: "They appear here as soon as they match its filters.",
                            }}
                            enableRowSelection
                            rowSelectionIds={selectedRecordIds}
                            onRowSelectionIdsChange={setSelectedRecordIds}
                            totalItems={tableTotal}
                            pageIndex={pageState.pageIndex}
                            pageSize={pageState.pageSize}
                            pageSizeOptions={[25, 50, 100]}
                            onPaginationChange={({ pageIndex, pageSize }) => setPageState({ pageIndex, pageSize })}
                            sort={activeIsServer ? tableSort : null}
                            onSortChange={activeIsServer ? (next) => { setTableSort(next); setPageState((current) => ({ ...current, pageIndex: 0 })); } : undefined}
                            defaultDensity={activeTab.density === "compact" ? "compact" : "comfortable"}
                            rowActions={(record) => rowMenu(record)}
                            mobileCard={(record) => {
                                const [first, ...others] = columns;
                                const href = viewRecordHref(activeTab.module, record);
                                const title = first ? <ViewCell module={activeTab.module} record={record} column={first.key} /> : viewRecordLabel(record);
                                return (
                                    <div className="space-y-1">
                                        <div className="flex items-start justify-between gap-2">
                                            {href ? <HoverLink href={href} className="min-w-0 break-words font-medium hover:underline">{title}</HoverLink> : <span className="min-w-0 break-words font-medium">{title}</span>}
                                            {cardPill ? <span className="shrink-0"><ViewCell module={activeTab.module} record={record} column={cardPill} /></span> : null}
                                        </div>
                                        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-sm">
                                            {others.filter((column) => column.key !== cardPill).slice(0, 4).map((column) => (
                                                <div key={column.key} className="contents">
                                                    <dt className="text-muted-foreground">{column.label}</dt>
                                                    <dd className="min-w-0 truncate"><ViewCell module={activeTab.module} record={record} column={column.key} /></dd>
                                                </div>
                                            ))}
                                        </dl>
                                    </div>
                                );
                            }}
                        />
                        </>}
                    </div>
                </>
            ) : null}

            <div>
                <ArchivedItemsSection kind="saved-view" basePath="/saved-views" noun="view" title="Recently deleted" refreshToken={deletedToken} onChange={fetchViews} />
            </div>

            <SaveViewDialog
                open={builderOpen}
                onOpenChange={(nextOpen) => {
                    setBuilderOpen(nextOpen);
                    if (!nextOpen) setEditingView(null);
                }}
                module="LEADS"
                filters={EMPTY_FILTERS}
                canShare={canShareViews}
                initialView={editingView}
                startTab={builderTab}
                onSuccess={(saved, tabId) => {
                    setBuilderOpen(false);
                    setEditingView(null);
                    // Show what was just made or changed.
                    if (saved?.id) {
                        setViewParam(saved.id);
                        setTabParam(tabId && tabId !== saved.tabs?.[0]?.id ? tabId : "");
                    }
                    fetchViews();
                }}
            />

            <Dialog open={transferDialogOpen} onOpenChange={setTransferDialogOpen}>
                <DialogContent className="sm:max-w-[425px]">
                    <DialogHeader>
                        <DialogTitle>Transfer ownership</DialogTitle>
                        <DialogDescription>The new owner can edit or delete this view.</DialogDescription>
                    </DialogHeader>
                    <Select value={transferTargetUserId} onValueChange={setTransferTargetUserId}>
                        <SelectTrigger aria-label="New owner" className="w-full"><SelectValue placeholder="Select a user" /></SelectTrigger>
                        <SelectContent>
                            {users.filter((user) => user.id !== selectedView?.ownerId).map((user) => (
                                <SelectItem key={user.id} value={user.id}>{user.name || user.email || "User"}</SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setTransferDialogOpen(false)}>Cancel</Button>
                        <Button disabled={!transferTargetUserId} onClick={transferOwnership}>Transfer</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={commentsDialogOpen} onOpenChange={setCommentsDialogOpen}>
                <DialogContent className="sm:max-w-[425px]">
                    <DialogHeader>
                        <DialogTitle>Comments</DialogTitle>
                        <DialogDescription>Everyone who can open this view sees these.</DialogDescription>
                    </DialogHeader>
                    <div className="max-h-64 space-y-2 overflow-y-auto">
                        {selectedView?.comments?.length ? (
                            selectedView.comments.map((comment) => {
                                const author = users.find((user) => user.id === comment.createdBy);
                                return (
                                    <div key={comment.id} className="rounded-md border bg-surface-container-low px-3 py-2 text-sm">
                                        <div className="flex items-center justify-between text-xs text-muted-foreground">
                                            <span className="font-semibold">{author?.name || author?.email || "Someone"}</span>
                                            <span>{relativeTime(comment.createdAt)}</span>
                                        </div>
                                        <p className="mt-1">{comment.body}</p>
                                    </div>
                                );
                            })
                        ) : (
                            <p className="text-sm text-muted-foreground">No comments yet.</p>
                        )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <Input value={commentDraft} onChange={(event) => setCommentDraft(event.target.value)} aria-label="Comment" className="min-w-0 flex-1" placeholder="Add a comment" />
                        <Button disabled={postingComment || !commentDraft.trim()} onClick={postComment}>
                            {postingComment ? "Posting…" : "Post"}
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>
        </div>
    );
}

const noAccessText = (module: SmartViewModule) => `You can't open ${smartViewModuleLabel(module).toLowerCase()}. Ask an admin if you need them.`;

function normalizeTabs(view: ViewRecord | null): SmartViewTab[] {
    if (!view) return [];
    if (view.tabs?.length) return view.tabs.filter((tab) => isSmartViewModule(tab.module));
    const viewModule = String(view.module ?? "LEADS").toUpperCase();
    if (!isSmartViewModule(viewModule)) return [];
    return [{
        id: `${view.id}-default`,
        name: view.name,
        module: viewModule,
        filters: EMPTY_FILTERS,
        density: "comfortable",
    }];
}

// The names behind a case's ids; without them the list still loads, with a dash for each.
const loadCaseOptions = () => fetchCached("case-options", () => apiFetch<CaseViewOptions>("/cases/options")).catch(() => null);

// Cases carry only ids: their status, priority, type, queue and owner get names here.
async function nameCases(records: any[], canListUsers: boolean) {
    const [options, users] = await Promise.all([loadCaseOptions(), canListUsers ? fetchCached("users", () => apiFetch<any[]>("/users")).catch(() => []) : []]);
    const byId = (rows: unknown) => new Map((Array.isArray(rows) ? rows : []).map((row: any) => [row.id, row]));
    const [statuses, priorities, types, queues, owners] = [byId(options?.statuses), byId(options?.priorities), byId(options?.types), byId(options?.queues), byId(users)];
    return records.map((record) => ({
        ...record,
        status: statuses.get(record.statusId), priority: priorities.get(record.priorityId), type: types.get(record.typeId), queue: queues.get(record.queueId), owner: owners.get(record.ownerId),
    }));
}

async function fetchRecordsForTab(tab: SmartViewTab, currentUser: CurrentUser | null, canListUsers: boolean) {
    const paged = PAGED_ENDPOINTS[tab.module];
    if (paged) {
        const { records: loaded, total } = await fetchAllPages(paged);
        const records = tab.module === "CASES" ? await nameCases(loaded, canListUsers) : loaded;
        return { records: decorateRecords(tab.module, records, currentUser), coverage: { checked: records.length, total } };
    }
    const response = await fetchModuleData(tab.module);
    const records = Array.isArray(response) ? response : Array.isArray(response?.data) ? response.data : [];
    return { records: decorateRecords(tab.module, records, currentUser), coverage: { checked: records.length, total: records.length } };
}

// Browser-filtered tabs load these page by page (up to ROW_CAP, saying how much was checked).
// Tasks used to be one unpaged call that stopped at 500 rows, and Payouts read only the newest
// cycle; both looked complete when they weren't (Section 8 #4).
const PAGED_ENDPOINTS: Partial<Record<SmartViewModule, string>> = {
    LEADS: "/leads",
    OPPORTUNITIES: "/opportunities",
    ACTIVITIES: "/activities",
    TASKS: "/tasks",
    PAYOUTS: "/payouts",
    CASES: "/cases",
    APPLICATIONS: "/applications",
};

// Every page of a paged list, up to ROW_CAP, with the total the server reports.
async function fetchAllPages(path: string): Promise<{ records: any[]; total: number }> {
    const records: any[] = [];
    let total = 0;
    for (let page = 1; records.length < ROW_CAP; page++) {
        const response: any = await apiFetch(`${path}?page=${page}&limit=${PAGE_SIZE}`);
        const data = Array.isArray(response) ? response : Array.isArray(response?.data) ? response.data : [];
        records.push(...data);
        const reported = response?.meta?.total ?? response?.total;
        total = Number(reported ?? records.length);
        // Stop on an empty page or once the reported total is reached (a server may return
        // fewer than PAGE_SIZE per page, so a short page alone doesn't mean the end).
        if (data.length === 0 || records.length >= total || reported === undefined) break;
    }
    return { records, total: Math.max(total, records.length) };
}

// Partners and reports come back whole (every partner profile, every saved report).
async function fetchModuleData(module: SmartViewModule) {
    if (module === "PARTNERS") return apiFetch("/partners");
    if (module === "REPORTS") return apiFetch("/reports/custom");
    return [];
}

function decorateRecords(module: SmartViewModule, records: any[], currentUser: CurrentUser | null) {
    const endOfToday = endOfWorkspaceToday();
    return records.map((record) => decorateRecord(module, record, currentUser, endOfToday));
}

function decorateRecord(module: SmartViewModule, record: any, currentUser: CurrentUser | null, endOfToday: Date) {
    const ownerId = record.ownerId ?? record.owner?.id ?? record.partner?.userId ?? null;
    const ownerSegment = ownerId && currentUser?.id && ownerId === currentUser.id ? "CURRENT_USER" : "OTHER";
    const teamSegment = record.teamId && currentUser?.teamId && record.teamId === currentUser.teamId ? "CURRENT_TEAM" : "OTHER";
    if (module === "TASKS") {
        return { ...record, due: taskDueSegment(record, new Date(), endOfToday), ownerSegment, teamSegment, ownerName: record.owner?.name || record.owner?.email || "Unknown user" };
    }
    if (module === "OPPORTUNITIES") {
        const time = record.stage?.isClosed ? null : stageTime(record.stageSince, record.stage?.rules?.days);
        return { ...record, ownerSegment, teamSegment, stageOverdue: time?.over ? "YES" : "NO", stageName: record.stage?.name || "Unknown stage", leadName: record.leadName || (record.leadNameHidden ? null : record.email || "Unknown lead") };
    }
    if (module === "ACTIVITIES") {
        return {
            ...record,
            ownerSegment,
            teamSegment,
            activityTypeName: record.type?.name || "Unknown activity type",
            leadName: record.lead?.name || record.lead?.email || record.leadName || (record.leadClosed ? CLOSED_LEAD : "Unknown lead"),
            opportunityTitle: record.opportunity?.title || (record.opportunityClosed ? CLOSED_OPPORTUNITY : "Unknown opportunity"),
            creatorName: record.user?.name || record.user?.email || "Unknown user",
        };
    }
    if (module === "CASES") {
        const overdue = !!record.resolutionDueAt && !record.resolvedAt && !record.closedAt && new Date(record.resolutionDueAt).getTime() < Date.now();
        return { ...record, ownerSegment, caseState: record.closedAt ? "CLOSED" : "OPEN", isOverdue: overdue };
    }
    if (module === "APPLICATIONS") {
        return { ...record, ownerSegment, applicantName: record.applicantName ?? (record.leadClosed ? CLOSED_LEAD : null), owner: record.ownerId ? { id: record.ownerId, name: record.ownerName } : null };
    }
    if (module === "PARTNERS") {
        return {
            ...record,
            ownerSegment,
            teamSegment,
            name: record.user?.name || record.legalBusinessName || "Unnamed partner",
            email: record.user?.email,
            partnerOrganizationName: record.organization?.name || record.partnerOrganization?.name || "No organization",
        };
    }
    if (module === "PAYOUTS") {
        return {
            ...record,
            ownerSegment,
            teamSegment,
            amount: record.totalCommissionAmount ?? record.amount,
            partnerName: record.partner?.legalBusinessName || record.partner?.name || record.partner?.user?.name || "Unknown partner",
            partnerOrganizationName: record.partnerOrganization?.name || record.partner?.organization?.name || "No organization",
        };
    }
    const lastActivityAt = record.lastActivityAt ?? record.lastActivity?.createdAt ?? null;
    return {
        ...record,
        ownerSegment,
        teamSegment,
        activitySegment: lastActivityAt ? "TOUCHED" : "UNTOUCHED",
    };
}

function columnsForTab(tab: SmartViewTab, references: SmartViewReferenceOptions = {}) {
    const fields = getSmartViewFields(tab.module, references);
    const validKeys = new Set(fields.map((field) => field.key));
    const configured = (tab.columns?.length ? tab.columns : DEFAULT_COLUMNS[tab.module]).filter((key) => validKeys.has(key));
    const fallback = DEFAULT_COLUMNS[tab.module].filter((key) => validKeys.has(key));
    const safeColumns = configured.length ? configured : fallback;
    return safeColumns.map((key) => ({ key, label: fieldLabel(fields, key) }));
}

function applySearchAndSort(records: any[], tab: SmartViewTab | null, search: string) {
    let next = records;
    const term = search.trim().toLowerCase();
    if (term) {
        next = next.filter((record) => Object.values(flattenForSearch(record)).some((value) => String(value ?? "").toLowerCase().includes(term)));
    }
    if (tab?.sort?.field) {
        const direction = tab.sort.order === "asc" ? 1 : -1;
        next = [...next].sort((a, b) => compareValues(readValue(a, tab.sort!.field), readValue(b, tab.sort!.field)) * direction);
    }
    return next;
}

function countForChip(records: any[], chip: NonNullable<SmartViewTab["countChips"]>[number]) {
    return applySmartViewFilters(records, {
        logic: "AND",
        conditions: [{
            id: chip.id,
            field: chip.field,
            operator: chip.operator,
            value: chip.value,
        }],
    }).length;
}

// "Only you" / "Shared with 2 people and 1 team": who else sees the view.
function sharedWithText(view: ViewRecord) {
    if (!view.isShared) return "Only you can see this view";
    if (view.scope === "TENANT_DEFAULT") return "Shared with everyone";
    const parts = [
        [view.sharedUserIds?.length ?? 0, "person", "people"],
        [view.sharedTeamIds?.length ?? 0, "team", "teams"],
        [view.sharedSalesGroupIds?.length ?? 0, "sales group", "sales groups"],
        [view.sharedRoleIds?.length ?? 0, "role", "roles"],
    ].filter(([count]) => Number(count) > 0).map(([count, one, many]) => plural(Number(count), String(one), String(many)));
    // Sharing with "people, teams or groups" and choosing none means everyone; choosing no role means nobody.
    if (!parts.length) return view.scope === "ROLE" ? "Not shared with anyone yet" : "Shared with everyone";
    return `Shared with ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]}`;
}

function relativeTime(value: string) {
    const seconds = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
    if (seconds < 60) return "less than a minute ago";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
    const days = Math.round(hours / 24);
    return `${days} day${days === 1 ? "" : "s"} ago`;
}

function readValue(record: Record<string, any>, path: string) {
    if (path in record) return record[path];
    return path.split(".").reduce((value, key) => value?.[key], record);
}

// Nobody or nothing set reads as a dash; only a record whose name can't be found says so.
function displayValue(module: SmartViewModule, record: Record<string, any>, key: string) {
    const named = (id: unknown, name: unknown, unknown: string) => name || (id ? unknown : null);
    if (module === "CASES") {
        if (key === "caseNumber") return `#${record.caseNumber}`;
        if (key === "statusId") return named(record.statusId, record.status?.name, "Unknown status");
        if (key === "priorityId") return named(record.priorityId, record.priority?.name, "Unknown priority");
        if (key === "typeId") return named(record.typeId, record.type?.name, "Unknown type");
        if (key === "queueId") return named(record.queueId, record.queue?.name, "Unknown queue");
    }
    if (key === "ownerId") return named(record.ownerId, record.owner?.name || record.owner?.email, "Unknown user");
    if (key === "createdBy") return named(record.createdBy ?? record.userId, record.user?.name || record.user?.email, "Unknown user");
    if (key === "stageId") return named(record.stageId, record.stage?.name, "Unknown stage");
    if (key === "stageOverdue") return record.stageOverdue === "YES" ? "Yes" : "No";
    if (key === "typeId") return named(record.typeId, record.type?.name, "Unknown activity type");
    if (key === "leadId") return named(record.leadId, record.lead?.name || record.lead?.email || record.leadName, record.leadClosed ? CLOSED_LEAD : "Unknown lead");
    if (key === "opportunityId") return named(record.opportunityId, record.opportunity?.title, record.opportunityClosed ? CLOSED_OPPORTUNITY : "Unknown opportunity");
    if (key === "partnerId") return named(record.partnerId, record.partner?.legalBusinessName || record.partner?.user?.name, "Unknown partner");
    if (key === "partnerOrganizationId") return record.partnerOrganization?.name || record.organization?.name || record.partner?.organization?.name || null;
    if (module === "REPORTS" && key === "reportKey") return record.name || record.reportKey || "Report";
    return readValue(record, key);
}

// One value of a record: statuses and priorities as the same pills as the other lists.
function ViewCell({ module, record, column }: { module: SmartViewModule; record: any; column: string }) {
    const value = displayValue(module, record, column);
    if (value === null || value === undefined || value === "") return <span className="text-muted-foreground">—</span>;
    const kind = viewCellKind(module, column);
    if (kind === "leadStatus") return <LeadStatusBadge value={value} />;
    if (kind === "neutralPill") return <StatusBadge tone="neutral" label={humanizeEnum(value)} />;
    if (column === "amount") return <>{formatMoney(value as string | number)}</>;
    if (kind === "namePill") return <StatusBadge tone="neutral" label={String(value)} />;
    if (kind === "words") return <>{humanizeEnum(value)}</>;
    if (kind !== "plain") return <StatusBadge kind={kind} value={value} />;
    if (column === "phone" || column === "requesterPhone") return <PhoneText value={value} />;
    return <>{formatCell(value)}</>;
}

function formatCell(value: unknown) {
    if (value === null || value === undefined || value === "") return <span className="text-muted-foreground">—</span>;
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (typeof value === "number") return Number.isInteger(value) ? value.toLocaleString() : value.toLocaleString(undefined, { maximumFractionDigits: 2 });
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) return formatWorkspaceDateTime(value);
    if (typeof value === "string" && isTechnicalIdentifier(value)) return <span className="text-muted-foreground">Linked record</span>;
    if (Array.isArray(value)) return value.join(", ");
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
}

function isTechnicalIdentifier(value: string) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
        || /^(demo|seed)-[a-z0-9-]+$/i.test(value);
}

function compareValues(a: unknown, b: unknown) {
    if (a === b) return 0;
    if (a === null || a === undefined) return -1;
    if (b === null || b === undefined) return 1;
    const aNumber = Number(a);
    const bNumber = Number(b);
    if (!Number.isNaN(aNumber) && !Number.isNaN(bNumber)) return aNumber - bNumber;
    return String(a).localeCompare(String(b));
}

function flattenForSearch(record: any) {
    return {
        ...record,
        ownerName: record.owner?.name,
        ownerEmail: record.owner?.email,
        leadName: record.leadName ?? record.lead?.name,
        opportunityTitle: record.opportunity?.title,
        partnerName: record.partner?.legalBusinessName || record.partner?.name,
        // Cases: what their columns say ("#42", the status and queue names).
        caseWords: record.caseNumber ? [`#${record.caseNumber}`, record.status?.name, record.priority?.name, record.queue?.name].filter(Boolean).join(" ") : undefined,
    };
}
