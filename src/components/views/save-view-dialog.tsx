"use client";

import { customFieldFilterFields } from "@/components/common/custom-field-columns";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { FilterBuilder } from "@/components/filters/filter-builder";
import { SourceValue } from "@/components/leads/source-values";
import { isSourceField } from "@/lib/source-match";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { firstTabNoteFor, moveTabTo } from "@/components/views/view-tabs";
import { fieldLabel, getSmartViewFields, getSmartViewQuickActions, isSmartViewModuleEnabled, SMART_VIEW_MODULE_OPTIONS, smartViewModuleLabel, type CaseViewOptions, SmartViewReferenceOptions } from "@/components/views/smart-view-fields";
import { useSmartViewFeatures } from "@/components/views/use-smart-view-features";
import { ViewTabStrip } from "@/components/views/view-tab-strip";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { ArrowLeft, ArrowRight, ChevronDown, Loader2, Plus, Trash2 } from "lucide-react";
import { useAuth } from "@/providers/auth-provider";
import { isPartnerUser, isWorkspaceAdmin } from "@/lib/navigation-access";
import { WORKING_ROW_ACTIONS } from "@/components/views/view-row-actions";
import { cn } from "@/lib/utils";
import { usedByLines, type UsedBy } from "@/lib/used-by";
import { FilterConfig } from "@/types/filters";
import { SmartViewCountChip, SmartViewModule, SmartViewScope, SmartViewSort, SmartViewTab } from "@/types/smart-views";
import { apiFetch } from "@/lib/api";
import { sharedGet } from "@/lib/shared-lists";
import { fetchCached, SHORT_AGE_MS } from "@/lib/views-metadata-cache";
import { toast } from "sonner";

interface SaveViewDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    module: string;
    filters: FilterConfig;
    density?: "compact" | "comfortable" | "spacious";
    columns?: string[];
    sort?: SmartViewSort | null;
    groupBy?: string | null;
    canShare?: boolean;
    initialView?: SavedViewForDialog | null;
    /** The tab to open on, or NEW_TAB to start with another one added. */
    startTab?: string | null;
    /** The saved view, and the tab that was open. */
    onSuccess: (savedView: any, tabId?: string) => void;
}

export const NEW_TAB = "new-tab";

const EMPTY_FILTERS: FilterConfig = { conditions: [], logic: "AND" };

type SavedViewForDialog = {
    id: string;
    name: string;
    isDefault?: boolean;
    isPinned?: boolean;
    isShared?: boolean;
    scope?: SmartViewScope;
    tabs?: SmartViewTab[];
    sharedUserIds?: string[];
    sharedTeamIds?: string[];
    sharedSalesGroupIds?: string[];
    sharedRoleIds?: string[];
};

function normalizeModule(module: string): SmartViewModule {
    const normalized = module.toUpperCase();
    return SMART_VIEW_MODULE_OPTIONS.some((option) => option.value === normalized)
        ? normalized as SmartViewModule
        : "LEADS";
}

function createTab(module: string, filters: FilterConfig, overrides: Partial<SmartViewTab> = {}): SmartViewTab {
    const smartModule = normalizeModule(overrides.module ?? module);
    return {
        id: overrides.id ?? `tab-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        name: overrides.name ?? smartViewModuleLabel(smartModule),
        module: smartModule,
        filters: overrides.filters ?? filters,
        density: overrides.density,
        columns: overrides.columns,
        sort: overrides.sort,
        groupBy: overrides.groupBy,
        chart: overrides.chart ?? { type: "none", metric: "count", field: null },
        countChips: overrides.countChips ?? [],
        quickActions: overrides.quickActions,
    };
}

function cloneDialogTabs(view: SavedViewForDialog, module: string, filters: FilterConfig, density: SmartViewTab["density"]): SmartViewTab[] {
    if (!view.tabs?.length) return [createTab(module, filters, { name: view.name, density })];
    return view.tabs.map((tab) => createTab(tab.module, tab.filters ?? EMPTY_FILTERS, {
        ...tab,
        filters: tab.filters ?? EMPTY_FILTERS,
        columns: Array.isArray(tab.columns) ? tab.columns : [],
        sort: tab.sort ?? null,
        groupBy: tab.groupBy ?? null,
        chart: tab.chart ?? { type: "none", metric: "count", field: null },
        countChips: Array.isArray(tab.countChips) ? tab.countChips : [],
        quickActions: Array.isArray(tab.quickActions) ? tab.quickActions : [],
    }));
}

export function SaveViewDialog({
    open,
    onOpenChange,
    module,
    filters,
    density = "comfortable",
    columns = [],
    sort = null,
    groupBy = null,
    canShare = true,
    initialView = null,
    startTab = null,
    onSuccess,
}: SaveViewDialogProps) {
    const features = useSmartViewFeatures();
    const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    const [loading, setLoading] = useState(false);
    const [name, setName] = useState("");
    const [isDefault, setIsDefault] = useState(false);
    const [isPinned, setIsPinned] = useState(false);
    const [scope, setScope] = useState<"PRIVATE" | "SHARED" | "ROLE" | "TENANT_DEFAULT">("PRIVATE");
    const [users, setUsers] = useState<Array<{ id: string; name?: string; email?: string }>>([]);
    const [teams, setTeams] = useState<Array<{ id: string; name?: string }>>([]);
    const [salesGroups, setSalesGroups] = useState<Array<{ id: string; name?: string }>>([]);
    const [roles, setRoles] = useState<Array<{ id: string; name?: string }>>([]);
    const [sharedUserIds, setSharedUserIds] = useState<string[]>([]);
    const [sharedTeamIds, setSharedTeamIds] = useState<string[]>([]);
    const [sharedSalesGroupIds, setSharedSalesGroupIds] = useState<string[]>([]);
    const [sharedRoleIds, setSharedRoleIds] = useState<string[]>([]);
    const [previewRecipients, setPreviewRecipients] = useState<Array<{ id: string; name?: string; email?: string }> | null>(null);
    const [previewLoading, setPreviewLoading] = useState(false);
    const [tabs, setTabs] = useState<SmartViewTab[]>([]);
    const statusOptions = useLeadStatusOptions(tabs);
    const [activeTabId, setActiveTabId] = useState("");
    const [moreOpen, setMoreOpen] = useState(false);
    const [referenceOptions, setReferenceOptions] = useState<Omit<SmartViewReferenceOptions, "users">>({});
    const wasOpenRef = useRef(false);
    const isEditing = Boolean(initialView?.id);
    // What reads this view: a change here also changes who a campaign reaches.
    const [readers, setReaders] = useState<{ id: string; lines: string[] } | null>(null);
    const viewId = open ? initialView?.id : undefined;
    useEffect(() => {
        if (!viewId) return;
        let current = true;
        apiFetch<{ uses: UsedBy }>(`/saved-views/${viewId}/used-by`).then((found) => { if (current) setReaders({ id: viewId, lines: usedByLines(found.uses) }); }).catch(() => undefined);
        return () => { current = false; };
    }, [viewId]);
    // Only ask for lists this person may read: the user list is refused to partners, partner records
    // to anyone but admins, and people, teams and roles are needed only to share a view.
    const { user } = useAuth();
    const viewer = user as Parameters<typeof isPartnerUser>[0];
    const canListUsers = !!viewer && !isPartnerUser(viewer);
    const canListPartners = isWorkspaceAdmin(viewer);
    const tabModules = new Set(tabs.map((tab) => tab.module));
    const needsPartners = canListPartners && (tabModules.has("PARTNERS") || tabModules.has("PAYOUTS"));
    const needsReports = tabModules.has("REPORTS");
    const needsCases = !!features.casesEnabled && tabModules.has("CASES");
    // Cases, applications and partner records are offered only to people who can open them.
    const offersModule = (option: SmartViewModule) =>
        option === "PARTNERS" ? canListPartners : option === "CASES" ? !!features.casesEnabled : option === "APPLICATIONS" ? !!features.applicationsEnabled : true;
    // What the form started with, to ask before changes are thrown away.
    const [startedWith, setStartedWith] = useState("");
    const current = useMemo(
        () => JSON.stringify([name, isDefault, isPinned, scope, sharedUserIds, sharedTeamIds, sharedSalesGroupIds, sharedRoleIds, tabs]),
        [name, isDefault, isPinned, scope, sharedUserIds, sharedTeamIds, sharedSalesGroupIds, sharedRoleIds, tabs],
    );
    const canDismiss = useEditorDismissGuard(open && !!startedWith && current !== startedWith, open && loading);
    const requestClose = () => { if (canDismiss(requestClose)) onOpenChange(false); };

    useEffect(() => {
        const wasOpen = wasOpenRef.current;
        wasOpenRef.current = open;

        if (open && !wasOpen) {
            const started = (view: SavedViewForDialog | null, startTabs: SmartViewTab[]) => JSON.stringify([
                view?.name ?? "", Boolean(view?.isDefault), Boolean(view?.isPinned), view && canShare ? (view.scope ?? (view.isShared ? "SHARED" : "PRIVATE")) : "PRIVATE",
                view?.sharedUserIds ?? [], view?.sharedTeamIds ?? [], view?.sharedSalesGroupIds ?? [], view?.sharedRoleIds ?? [], startTabs,
            ]);
            if (initialView) {
                const nextTabs = cloneDialogTabs(initialView, module, filters, density);
                setName(initialView.name ?? "");
                setIsDefault(Boolean(initialView.isDefault));
                setIsPinned(Boolean(initialView.isPinned));
                setScope(canShare ? (initialView.scope ?? (initialView.isShared ? "SHARED" : "PRIVATE")) : "PRIVATE");
                setSharedUserIds(initialView.sharedUserIds ?? []);
                setSharedTeamIds(initialView.sharedTeamIds ?? []);
                setSharedSalesGroupIds(initialView.sharedSalesGroupIds ?? []);
                setSharedRoleIds(initialView.sharedRoleIds ?? []);
                const added = startTab === NEW_TAB ? createTab(module, EMPTY_FILTERS) : null;
                const shown = added ? [...nextTabs, added] : nextTabs;
                setTabs(shown);
                setActiveTabId(added?.id ?? shown.find((tab) => tab.id === startTab)?.id ?? shown[0]?.id ?? "");
                setStartedWith(started(initialView, shown));
            } else {
                const firstTab = createTab(module, filters, {
                    density,
                    columns,
                    sort,
                    groupBy,
                });
                setTabs([firstTab]);
                setActiveTabId(firstTab.id);
                setStartedWith(started(null, [firstTab]));
            }
            setMoreOpen(false);
        } else if (!open && wasOpen) {
            setName("");
            setIsDefault(false);
            setIsPinned(false);
            setScope(canShare ? "PRIVATE" : "PRIVATE");
            setSharedUserIds([]);
            setSharedTeamIds([]);
            setSharedSalesGroupIds([]);
            setSharedRoleIds([]);
            setTabs([]);
            setActiveTabId("");
            setStartedWith("");
            setMoreOpen(false);
        }
    }, [canShare, columns, density, filters, groupBy, initialView, module, open, sort, startTab]);

    useEffect(() => {
        if (!canShare && scope !== "PRIVATE") {
            setScope("PRIVATE");
            setIsDefault(false);
            setSharedUserIds([]);
            setSharedTeamIds([]);
            setSharedSalesGroupIds([]);
            setSharedRoleIds([]);
        }
    }, [canShare, scope]);

    useEffect(() => {
        if (!open) return;
        Promise.all([
            canListUsers ? fetchCached("users", () => apiFetch<any[]>("/users")).catch(() => []) : [],
            canShare ? fetchCached("teams", () => apiFetch<any[]>("/teams")).catch(() => []) : [],
            canShare ? fetchCached("sales-groups", () => apiFetch<any[]>("/sales-groups")).catch(() => []) : [],
            canShare ? fetchCached("roles", () => apiFetch<any[]>("/roles")).catch(() => []) : [],
        ]).then(([userData, teamData, groupData, roleData]) => {
            setUsers(Array.isArray(userData) ? userData : []);
            setTeams(Array.isArray(teamData) ? teamData : []);
            setSalesGroups(Array.isArray(groupData) ? groupData : []);
            setRoles(Array.isArray(roleData) ? roleData : []);
        });
    }, [open, canListUsers, canShare]);

    useEffect(() => {
        if (!open) return;
        Promise.all([
            fetchCached("opportunity-types", () => apiFetch<any[]>("/opportunity-types")).catch(() => []),
            fetchCached("activity-types", () => apiFetch<any[]>("/activity-types")).catch(() => []),
            needsPartners ? fetchCached("partners", () => apiFetch<any[]>("/partners")).catch(() => []) : [],
            needsReports ? fetchCached("reports/custom", () => apiFetch<any[]>("/reports/custom")).catch(() => []) : [],
            fetchCached("custom-fields:LEAD", () => sharedGet<any[]>("/custom-fields?objectType=LEAD"), SHORT_AGE_MS).catch(() => []),
            fetchCached("custom-fields:OPPORTUNITY", () => sharedGet<any[]>("/custom-fields?objectType=OPPORTUNITY"), SHORT_AGE_MS).catch(() => []),
            needsCases ? fetchCached("case-options", () => apiFetch<CaseViewOptions>("/cases/options")).catch(() => null) : null,
        ]).then(([opportunityTypeData, activityTypeData, partnerData, reportData, leadCustomFields, opportunityCustomFields, caseOptions]) => {
            const opportunityTypes = Array.isArray(opportunityTypeData) ? opportunityTypeData : [];
            const activityTypes = Array.isArray(activityTypeData) ? activityTypeData : [];
            const partners = Array.isArray(partnerData) ? partnerData : [];
            const reports = Array.isArray(reportData) ? reportData : [];
            const organizations = partners
                .map((partner) => partner.organization || partner.partnerOrganization)
                .filter(Boolean);

            const activeOnly = (rows: unknown) => (Array.isArray(rows) ? rows : []).filter((field: any) => field.isActive !== false);
            setReferenceOptions({
                caseOptions,
                customFields: {
                    LEADS: customFieldFilterFields(activeOnly(leadCustomFields)),
                    OPPORTUNITIES: customFieldFilterFields(activeOnly(opportunityCustomFields)),
                },
                stages: opportunityTypes.flatMap((type: any) => (type.stages ?? []).map((stage: any) => ({ label: `${type.name}: ${stage.name}`, value: stage.id }))).filter((option: any) => option.value),
                activityTypes: activityTypes.map((type: any) => ({ label: type.name || "Activity type", value: type.id })).filter((option: any) => option.value),
                partners: partners.map((partner: any) => ({ label: partner.legalBusinessName || partner.user?.name || partner.user?.email || "Partner", value: partner.id })).filter((option: any) => option.value),
                partnerOrganizations: organizations
                    .map((organization: any) => ({ label: organization.name || "Partner organization", value: organization.id }))
                    .filter((option: any, index: number, list: any[]) => option.value && list.findIndex((item) => item.value === option.value) === index),
                reports: reports.map((report: any) => ({ label: report.name || report.reportKey || "Report", value: report.reportKey || report.id })).filter((option: any) => option.value),
            });
        });
    }, [open, needsPartners, needsReports, needsCases]);

    const onSubmit = async () => {
        if (name.trim().length < 2) {
            toast.error("Give the view a name of at least two letters");
            return;
        }
        if (tabs.length === 0) {
            toast.error("Add at least one tab");
            return;
        }

        setLoading(true);
        try {
            const normalizedTabs = tabs.map((tab) => ({
                ...tab,
                name: tab.name.trim() || smartViewModuleLabel(tab.module),
                filters: tab.filters ?? EMPTY_FILTERS,
            }));
            const savedView = await apiFetch(isEditing ? `/saved-views/${initialView?.id}` : "/saved-views", {
                method: isEditing ? "PATCH" : "POST",
                body: JSON.stringify({
                    name: name.trim(),
                    isDefault,
                    isPinned,
                    scope,
                    isShared: scope !== "PRIVATE",
                    module,
                    filters: normalizedTabs[0]?.filters ?? filters,
                    tabs: normalizedTabs,
                    sharedUserIds,
                    sharedTeamIds,
                    sharedSalesGroupIds,
                    sharedRoleIds,
                    density,
                    columns,
                    sort,
                    groupBy,
                }),
            });
            toast.success(isEditing ? "View updated" : "View saved");
            onSuccess(savedView, isEditing ? activeTab?.id : undefined);
            onOpenChange(false);
        } catch (error: any) {
            toast.error(error?.message || "The view couldn't be saved");
        } finally {
            setLoading(false);
        }
    };

    const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null;
    const activeIndex = activeTab ? tabs.indexOf(activeTab) : -1;
    const firstTabNote = firstTabNoteFor(tabs);

    const updateTab = (tabId: string, patch: Partial<SmartViewTab>) => {
        setTabs((current) => current.map((tab) => tab.id === tabId ? { ...tab, ...patch } : tab));
    };

    const addTab = () => {
        const nextTab = createTab(module, EMPTY_FILTERS);
        setTabs((current) => [...current, nextTab]);
        setActiveTabId(nextTab.id);
        document.getElementById("save-view-tab-name")?.focus();
    };

    const duplicateTab = () => {
        if (!activeTab) return;
        const copy = createTab(activeTab.module, activeTab.filters, { ...structuredClone(activeTab), id: undefined, name: `${activeTab.name.trim() || smartViewModuleLabel(activeTab.module)} copy` });
        setTabs((current) => [...current.slice(0, activeIndex + 1), copy, ...current.slice(activeIndex + 1)]);
        setActiveTabId(copy.id);
        document.getElementById("save-view-tab-name")?.focus();
    };

    const moveTab = (by: -1 | 1) => setTabs((current) => moveTabTo(current, activeIndex, activeIndex + by));

    const removeTab = (tabId: string) => {
        const index = tabs.findIndex((tab) => tab.id === tabId);
        const next = tabs.filter((tab) => tab.id !== tabId);
        if (index < 0 || !next.length) return;
        setTabs(next);
        // The tab next to it opens.
        setActiveTabId(next[Math.min(index, next.length - 1)].id);
    };

    const changeActiveTabModule = (nextModule: SmartViewModule) => {
        if (!activeTab) return;
        // A tab still called after its record type keeps doing so.
        const renamed = !activeTab.name.trim() || activeTab.name === smartViewModuleLabel(activeTab.module) ? { name: smartViewModuleLabel(nextModule) } : {};
        updateTab(activeTab.id, {
            ...renamed,
            module: nextModule,
            filters: EMPTY_FILTERS,
            columns: [],
            sort: null,
            groupBy: null,
            chart: { type: "none", metric: "count", field: null },
            countChips: [],
            quickActions: [],
        });
    };

    const activeFields = activeTab ? getSmartViewFields(activeTab.module, {
        ...referenceOptions,
        modelScoringOn,
        leadStatuses: statusOptions,
        users: users.map((user) => ({ label: user.name || user.email || "User", value: user.id })).filter((option) => option.value),
    }) : [];
    const activeQuickActions = activeTab ? getSmartViewQuickActions(activeTab.module).filter((action) => WORKING_ROW_ACTIONS.has(action.value)) : [];

    const updateActiveTabColumns = (fieldKey: string, checked: boolean) => {
        if (!activeTab) return;
        const currentColumns = activeTab.columns ?? [];
        updateTab(activeTab.id, {
            columns: checked
                ? [...new Set([...currentColumns, fieldKey])]
                : currentColumns.filter((column) => column !== fieldKey),
        });
    };

    const updateActiveQuickActions = (action: string, checked: boolean) => {
        if (!activeTab) return;
        const currentActions = activeTab.quickActions ?? [];
        updateTab(activeTab.id, {
            quickActions: checked
                ? [...new Set([...currentActions, action])]
                : currentActions.filter((item) => item !== action),
        });
    };

    const addCountChip = () => {
        if (!activeTab) return;
        const field = activeFields[0]?.key ?? "status";
        const nextChip: SmartViewCountChip = {
            id: `chip-${Date.now()}-${Math.random().toString(16).slice(2)}`,
            label: fieldLabel(activeFields, field),
            field,
            operator: "equals",
            value: "",
        };
        updateTab(activeTab.id, { countChips: [...(activeTab.countChips ?? []), nextChip] });
    };

    const updateCountChip = (chipId: string, patch: Partial<SmartViewCountChip>) => {
        if (!activeTab) return;
        updateTab(activeTab.id, {
            countChips: (activeTab.countChips ?? []).map((chip) => chip.id === chipId ? { ...chip, ...patch } : chip),
        });
    };

    const removeCountChip = (chipId: string) => {
        if (!activeTab) return;
        updateTab(activeTab.id, {
            countChips: (activeTab.countChips ?? []).filter((chip) => chip.id !== chipId),
        });
    };

    const toggleSelected = (values: string[], value: string, checked: boolean) =>
        checked ? [...new Set([...values, value])] : values.filter((item) => item !== value);

    const renderTargetMenu = (
        label: string,
        items: Array<{ id: string; name?: string; email?: string }>,
        values: string[],
        onChange: (values: string[]) => void
    ) => (
        <div className="space-y-1.5">
            <Label>{label}</Label>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button variant="outline" aria-label={`${label}: ${values.length} chosen`} className="w-full justify-between">
                        {values.length === 0 ? `Choose ${label.toLowerCase()}` : `${values.length} chosen`}
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-64 w-72 overflow-y-auto">
                    {items.length === 0 ? (
                        <div className="px-2 py-1.5 text-xs text-muted-foreground">No options available</div>
                    ) : items.map((item) => (
                        <DropdownMenuCheckboxItem
                            key={item.id}
                            checked={values.includes(item.id)}
                            onCheckedChange={(checked) => onChange(toggleSelected(values, item.id, Boolean(checked)))}
                        >
                            {item.name || item.email || "Unnamed"}
                        </DropdownMenuCheckboxItem>
                    ))}
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );

    useEffect(() => {
        setPreviewRecipients(null);
    }, [sharedUserIds, sharedTeamIds, sharedSalesGroupIds, sharedRoleIds]);

    const previewShare = async () => {
        setPreviewLoading(true);
        try {
            const recipients = await apiFetch<Array<{ id: string; name?: string; email?: string }>>("/saved-views/preview-share", {
                method: "POST",
                body: JSON.stringify({ sharedUserIds, sharedTeamIds, sharedSalesGroupIds, sharedRoleIds }),
            });
            setPreviewRecipients(Array.isArray(recipients) ? recipients : []);
        } catch {
            toast.error("The people couldn't be loaded");
        } finally {
            setPreviewLoading(false);
        }
    };

    const columnCount = activeTab?.columns?.length ?? 0;
    // Settings tucked away that this tab already uses, so nobody has to open the section to find out.
    const moreInUse = [
        activeTab?.sort?.field ? "sorting" : null,
        activeTab?.countChips?.length ? "counts" : null,
        activeTab?.quickActions?.some((action) => WORKING_ROW_ACTIONS.has(action)) ? "row actions" : null,
    ].filter(Boolean);

    return (
        <StandardDialog
            open={open}
            onClose={requestClose}
            title={isEditing ? "Edit view" : "New view"}
            subtitle="A view holds one or more tabs. Each tab is its own list, of any record type."
            maxWidth="md"
            actions={
                <>
                    <Button variant="outline" onClick={requestClose} disabled={loading}>
                        Cancel
                    </Button>
                    <Button onClick={onSubmit} disabled={loading}>
                        {loading ? <Loader2 className="size-4 animate-spin" /> : null}
                        {isEditing ? "Save changes" : "Save view"}
                    </Button>
                </>
            }
        >
            <div className="space-y-4">
                {readers && readers.id === viewId && readers.lines.length ? (
                    <p role="note" className="break-words rounded-md bg-muted px-3 py-2 text-sm">Used by {readers.lines.join("; ")}. A change here also changes who they reach or what they show.</p>
                ) : null}
                <div className="space-y-1.5">
                    <Label htmlFor="save-view-name">View name</Label>
                    <Input id="save-view-name" placeholder="My day" value={name} onChange={(event) => setName(event.target.value)} autoFocus={!startTab} />
                </div>

                {activeTab ? (
                    <div>
                        <ViewTabStrip
                            idPrefix="save-view"
                            label="Tabs in this view"
                            tabs={tabs.map((tab) => ({ id: tab.id, name: tab.name.trim() || smartViewModuleLabel(tab.module), module: tab.module }))}
                            activeId={activeTab.id}
                            onSelect={setActiveTabId}
                            action={
                                <Button type="button" variant="ghost" size="sm" onClick={addTab}>
                                    <Plus className="size-4" />
                                    <span className="max-sm:sr-only">Add tab</span>
                                </Button>
                            }
                        />
                        <div role="tabpanel" id="save-view-panel" aria-labelledby={`save-view-tab-${activeTab.id}`} className="space-y-4 rounded-b-lg border border-t-0 p-3 sm:p-4">
                            <div className="grid gap-3 sm:grid-cols-3">
                                <div className="space-y-1.5">
                                    <Label htmlFor="save-view-tab-name">Tab name</Label>
                                    <Input id="save-view-tab-name" value={activeTab.name} placeholder={smartViewModuleLabel(activeTab.module)} autoFocus={!!startTab} onChange={(event) => updateTab(activeTab.id, { name: event.target.value })} />
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="save-view-module">Shows</Label>
                                    <Select value={activeTab.module} onValueChange={(value) => changeActiveTabModule(value as SmartViewModule)}>
                                        <SelectTrigger id="save-view-module" className="w-full"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            {SMART_VIEW_MODULE_OPTIONS
                                                .filter((option) => option.value === activeTab.module || offersModule(option.value))
                                                .map((option) => {
                                                    const enabled = isSmartViewModuleEnabled(option.value, features);
                                                    return (
                                                        <SelectItem key={option.value} value={option.value} disabled={!enabled && option.value !== activeTab.module}>
                                                            {option.label}{!enabled ? " (turned off)" : ""}
                                                        </SelectItem>
                                                    );
                                                })}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-1.5">
                                    <p className="text-sm font-medium leading-none">Columns</p>
                                    {columnMenu()}
                                </div>
                            </div>

                            <div className="space-y-1.5">
                                {activeTab.filters?.conditions?.length ? null : <p className="text-sm text-muted-foreground">No filters yet, so every record you can see is shown.</p>}
                                <FilterBuilder
                                    key={activeTab.id}
                                    fields={activeFields}
                                    value={activeTab.filters}
                                    onChange={(nextFilters) => updateTab(activeTab.id, { filters: nextFilters })}
                                />
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                                <Button type="button" variant="ghost" size="sm" className="-ml-2 h-auto min-h-8 whitespace-normal text-left" aria-expanded={moreOpen} aria-controls="save-view-more" onClick={() => setMoreOpen((current) => !current)}>
                                    <ChevronDown className={cn("size-4 transition-transform", moreOpen && "rotate-180")} />
                                    More for this tab
                                    {!moreOpen && moreInUse.length ? <span className="font-normal text-muted-foreground">In use: {moreInUse.join(", ")}</span> : null}
                                </Button>
                                <div className="flex flex-wrap items-center gap-1">
                                    {tabs.length > 1 ? (
                                        <>
                                            <Button type="button" variant="ghost" size="icon-sm" aria-label="Move tab left" title="Move tab left" disabled={activeIndex === 0} onClick={() => moveTab(-1)}><ArrowLeft className="size-4" /></Button>
                                            <Button type="button" variant="ghost" size="icon-sm" aria-label="Move tab right" title="Move tab right" disabled={activeIndex === tabs.length - 1} onClick={() => moveTab(1)}><ArrowRight className="size-4" /></Button>
                                        </>
                                    ) : null}
                                    <Button type="button" variant="ghost" size="sm" onClick={duplicateTab}>Duplicate tab</Button>
                                    {tabs.length > 1 ? <Button type="button" variant="ghost" size="sm" onClick={() => removeTab(activeTab.id)}>Remove tab</Button> : null}
                                </div>
                            </div>

                            {moreOpen ? (
                                <div id="save-view-more" className="space-y-4">
                                    <div className="grid gap-3 sm:grid-cols-3">
                                        <div className="space-y-1.5">
                                            <Label htmlFor="save-view-sort">Sort by</Label>
                                            <Select
                                                value={activeTab.sort?.field ?? "__none__"}
                                                onValueChange={(value) => updateTab(activeTab.id, { sort: value === "__none__" ? null : { field: value, order: activeTab.sort?.order ?? "desc" } })}
                                            >
                                                <SelectTrigger id="save-view-sort" className="w-full"><SelectValue /></SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value="__none__">Usual order</SelectItem>
                                                    {activeFields.map((field) => <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>)}
                                                </SelectContent>
                                            </Select>
                                        </div>
                                        <div className="space-y-1.5">
                                            <Label htmlFor="save-view-order">Order</Label>
                                            <Select
                                                value={activeTab.sort?.order ?? "desc"}
                                                disabled={!activeTab.sort?.field}
                                                onValueChange={(value) => updateTab(activeTab.id, { sort: activeTab.sort?.field ? { field: activeTab.sort.field, order: value as "asc" | "desc" } : null })}
                                            >
                                                <SelectTrigger id="save-view-order" className="w-full"><SelectValue /></SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value="asc">Lowest or oldest first</SelectItem>
                                                    <SelectItem value="desc">Highest or newest first</SelectItem>
                                                </SelectContent>
                                            </Select>
                                        </div>
                                        <div className="space-y-1.5">
                                            <Label htmlFor="save-view-density">Row height</Label>
                                            <Select
                                                value={activeTab.density === "compact" ? "compact" : "comfortable"}
                                                onValueChange={(value) => updateTab(activeTab.id, { density: value as SmartViewTab["density"] })}
                                            >
                                                <SelectTrigger id="save-view-density" className="w-full"><SelectValue /></SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value="comfortable">Comfortable</SelectItem>
                                                    <SelectItem value="compact">Compact</SelectItem>
                                                </SelectContent>
                                            </Select>
                                        </div>
                                    </div>

                                    <div className="space-y-2">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div>
                                                <p className="text-sm font-medium">Counts above the list</p>
                                                <p className="text-sm text-muted-foreground">For example: Hot leads, 12.</p>
                                            </div>
                                            <Button type="button" variant="outline" size="sm" onClick={addCountChip}>
                                                <Plus className="size-4" />
                                                Add count
                                            </Button>
                                        </div>
                                        {(activeTab.countChips ?? []).map((chip) => {
                                            const options = activeFields.find((field) => field.key === chip.field)?.options ?? [];
                                            return (
                                                <div key={chip.id} className="grid gap-2 rounded-lg border p-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_8rem_minmax(0,1fr)_auto] sm:items-center">
                                                    <Input aria-label="Count name" value={chip.label} placeholder="Name" onChange={(event) => updateCountChip(chip.id, { label: event.target.value })} />
                                                    <Select value={chip.field} onValueChange={(value) => updateCountChip(chip.id, { field: value, label: chip.label || fieldLabel(activeFields, value) })}>
                                                        <SelectTrigger aria-label="Field to count by" className="w-full"><SelectValue /></SelectTrigger>
                                                        <SelectContent>
                                                            {activeFields.map((field) => <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>)}
                                                        </SelectContent>
                                                    </Select>
                                                    <Select value={chip.operator} onValueChange={(value) => updateCountChip(chip.id, { operator: value as SmartViewCountChip["operator"] })}>
                                                        <SelectTrigger aria-label="How to compare" className="w-full"><SelectValue /></SelectTrigger>
                                                        <SelectContent>
                                                            <SelectItem value="equals">Is</SelectItem>
                                                            <SelectItem value="not_equals">Is not</SelectItem>
                                                            <SelectItem value="contains">Contains</SelectItem>
                                                            <SelectItem value="greater_than">More than</SelectItem>
                                                            <SelectItem value="less_than">Less than</SelectItem>
                                                        </SelectContent>
                                                    </Select>
                                                    {isSourceField(chip.field) && chip.operator !== "contains" ? (
                                                        <SourceValue ariaLabel="Value" value={chip.value ?? ""} placeholder="Choose a value" onChange={(value) => updateCountChip(chip.id, { value })} />
                                                    ) : options.length > 0 ? (
                                                        <Select value={chip.value || "__none__"} onValueChange={(value) => updateCountChip(chip.id, { value: value === "__none__" ? "" : value })}>
                                                            <SelectTrigger aria-label="Value" className="w-full"><SelectValue /></SelectTrigger>
                                                            <SelectContent>
                                                                <SelectItem value="__none__">Choose a value</SelectItem>
                                                                {options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                                                            </SelectContent>
                                                        </Select>
                                                    ) : (
                                                        <Input aria-label="Value" value={chip.value} placeholder="Value" onChange={(event) => updateCountChip(chip.id, { value: event.target.value })} />
                                                    )}
                                                    <Button type="button" variant="ghost" size="icon-sm" onClick={() => removeCountChip(chip.id)} aria-label={`Remove count ${chip.label}`}>
                                                        <Trash2 className="size-4" />
                                                    </Button>
                                                </div>
                                            );
                                        })}
                                    </div>

                                    {activeQuickActions.length ? (
                                        <fieldset className="space-y-2">
                                            <legend className="text-sm font-medium">Actions in each row&apos;s menu</legend>
                                            <div className="flex flex-wrap gap-x-5 gap-y-2">
                                                {activeQuickActions.map((action) => (
                                                    <label key={action.value} className="flex items-center gap-2 text-sm">
                                                        <Checkbox checked={(activeTab.quickActions ?? []).includes(action.value)} onCheckedChange={(checked) => updateActiveQuickActions(action.value, Boolean(checked))} />
                                                        {action.label}
                                                    </label>
                                                ))}
                                            </div>
                                        </fieldset>
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                        {firstTabNote ? <p className="mt-2 text-sm text-muted-foreground">{firstTabNote}</p> : null}
                    </div>
                ) : null}

                {canShare ? (
                    <div className="space-y-3">
                        <div className="space-y-1.5">
                            <Label htmlFor="save-view-scope">Who can see it</Label>
                            <Select value={scope} onValueChange={(value) => setScope(value as typeof scope)}>
                                <SelectTrigger id="save-view-scope" className="w-full"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="PRIVATE">Only me</SelectItem>
                                    <SelectItem value="SHARED">People, teams or sales groups</SelectItem>
                                    <SelectItem value="ROLE">People with certain roles</SelectItem>
                                    <SelectItem value="TENANT_DEFAULT">Everyone in the workspace</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                        {scope === "SHARED" ? (
                            <>
                                <div className="grid gap-3 sm:grid-cols-3">
                                    {renderTargetMenu("People", users, sharedUserIds, setSharedUserIds)}
                                    {renderTargetMenu("Teams", teams, sharedTeamIds, setSharedTeamIds)}
                                    {renderTargetMenu("Sales groups", salesGroups, sharedSalesGroupIds, setSharedSalesGroupIds)}
                                </div>
                                {sharedUserIds.length + sharedTeamIds.length + sharedSalesGroupIds.length === 0 ? (
                                    <p className="text-sm text-muted-foreground">Nobody is chosen, so everyone in the workspace will see it.</p>
                                ) : null}
                            </>
                        ) : null}
                        {scope === "ROLE" ? renderTargetMenu("Roles", roles, sharedRoleIds, setSharedRoleIds) : null}
                        {scope === "SHARED" || scope === "ROLE" ? (
                            <div className="space-y-2">
                                <Button type="button" variant="outline" size="sm" disabled={previewLoading} onClick={previewShare}>
                                    {previewLoading ? "Loading…" : "See who gets it"}
                                </Button>
                                {previewRecipients ? (
                                    <p role="status" className="text-sm text-muted-foreground">
                                        {previewRecipients.length === 0
                                            ? "Nobody would get it with these choices."
                                            : `${previewRecipients.length} ${previewRecipients.length === 1 ? "person" : "people"}: ${previewRecipients.map((recipient) => recipient.name || recipient.email || "Unnamed").join(", ")}`}
                                    </p>
                                ) : null}
                            </div>
                        ) : null}
                    </div>
                ) : (
                    <p className="text-sm text-muted-foreground">Only you will see this view. Admins can share views with other people.</p>
                )}

                <div className="space-y-3">
                    {canShare ? (
                        <label className="flex items-center gap-2 text-sm">
                            <Switch checked={isDefault} onCheckedChange={setIsDefault} />
                            Open this view by default
                        </label>
                    ) : null}
                    <label className="flex items-center gap-2 text-sm">
                        <Switch checked={isPinned} onCheckedChange={setIsPinned} />
                        Pin near the top of the list
                    </label>
                </div>
            </div>
        </StandardDialog>
    );

    function columnMenu() {
        if (!activeTab) return null;
        return (
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button variant="outline" aria-label={`Columns: ${columnCount === 0 ? "usual columns" : `${columnCount} chosen`}`} className="w-full justify-between font-normal">
                        {columnCount === 0 ? "Usual columns" : `${columnCount} chosen`}
                        <ChevronDown className="size-4 text-muted-foreground" />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-64 w-72 overflow-y-auto">
                    {activeFields.map((field) => (
                        <DropdownMenuCheckboxItem
                            key={field.key}
                            checked={(activeTab.columns ?? []).includes(field.key)}
                            onCheckedChange={(checked) => updateActiveTabColumns(field.key, Boolean(checked))}
                            onSelect={(event) => event.preventDefault()}
                        >
                            {field.label}
                        </DropdownMenuCheckboxItem>
                    ))}
                </DropdownMenuContent>
            </DropdownMenu>
        );
    }
}
