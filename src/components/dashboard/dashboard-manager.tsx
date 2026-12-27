'use client';

// react-grid-layout's own stylesheet (drag and resize handles, placeholder). Imported here, not
// in the root layout, so only pages that show a dashboard load it (round-2 plan P4).
import Link from 'next/link';
import { canViewMetrics } from '@/lib/navigation-access';
import { moveWidget, type GridMove } from '@/lib/dashboard-layout';
import "react-grid-layout/css/styles.css";
import "react-resizable/css/styles.css";
import React, { useEffect, useMemo, useState, useCallback } from 'react';
import { useModuleEnabled } from '@/components/auth/feature-gate';
import { useAuth } from '@/providers/auth-provider';
import { useModuleAccess } from '@/hooks/use-module-access';
import { useConfirm } from '@/components/common/dialogs-provider';
import { Plus, LayoutDashboard, Loader2, X, Pencil, Trash2, Save, MoreVertical, History, Copy, UserCog, Archive, RotateCcw, Download, Star, Check, ArrowLeft, ArrowRight } from 'lucide-react';
import { ErrorState } from '@/components/common/error-state';
import { Button } from '@/components/ui/button';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { StandardDialog } from '@/components/common/standard-dialog';
import { apiFetch } from '@/lib/api';
import { formatWorkspaceDate } from '@/lib/date-format';
import { toast } from 'sonner';
import { inbuiltReportOption, reportStatus } from '@/lib/report-catalog';
import { OBJECT_LABELS, formatFieldLabel } from '@/lib/report-fields';
import { plainLabel } from '@/lib/report-format';
import { DEFAULT_REPORT_FILTERS, RANGE_LABELS, ReportFilterBar, reportFilterParams, type ReportFilterState } from '@/app/dashboard/reports/_components/report-filter-bar';
import { datasetStatus } from '@/lib/report-datasets';
import { storageGet, storageRemove, storageSet, userScopedKey } from '@/lib/storage';
import { ONE_PERSON_OR_TEAM, type DashboardStartingFilter } from '@/lib/dashboard-filter-default';
import { isTenantAdminPermissions } from '@/lib/tenant-admin';
import { DashboardWidget, isChartWidgetType, minWidgetRows, type DashboardCrossFilter } from './widget-library';
import { NbaPendingApprovalsPanel } from '@/components/next-best-action/nba-pending-approvals-panel';
// Gap checklist Module 17, item 4 (advanced dashboard builder: true 2D drag/drop grid).
// Replaces @dnd-kit's vertical-list-only reorder (drag up/down within a single column) with a
// real 2D grid -- widgets can be placed and resized on both axes, not just re-ordered.
// react-grid-layout 2.x rewrote its primary API to a composable (gridConfig/dragConfig/...)
// shape with no built-in width auto-measurement -- the `/legacy` subpath re-exports the
// original v1-compatible flat-props component (ReactGridLayout) plus WidthProvider, which is
// what every real-world usage of this library (including its own README) still assumes.
import ReactGridLayout, { WidthProvider } from 'react-grid-layout/legacy';
import { cn } from '@/lib/utils';
import { tabListClass, tabTriggerClass, useTabRowOverflow } from '@/components/ui/tabs';
import { useReasonDialog } from '@/components/common/reason-dialog';
import { usePickRecordDialog } from '@/components/common/record-picker';

const GridLayout = WidthProvider(ReactGridLayout);
const GRID_COLUMNS = 12;
const GRID_ROW_HEIGHT = 32;
const widgetTypeIsStretchable = (type: string) => isChartWidgetType(type) || ['TABLE', 'PIVOT', 'HEATMAP', 'NBA'].includes(String(type));

// Gap checklist Module 17, item 3 (advanced dashboard builder: "persona templates"). The
// backend (`seedDashboardPresetForTenant`) already accepts an explicit persona and only ever
// adds widgets whose title doesn't already exist -- genuinely safe to re-apply at any time,
// not just once. The only real gap was the UI: no persona picker existed, and the "Initialize
// Default Dashboard" button only ever appeared in the empty state, auto-detecting the persona
// with no way to explicitly pick or re-apply a different one's template afterward.
const PERSONA_OPTIONS = [
    { value: 'admin', label: 'Admin' },
    { value: 'manager', label: 'Manager' },
    { value: 'rep', label: 'Rep' },
    { value: 'partner', label: 'Partner' },
];

// The dashboard's own filters (#289): one set for every tab, remembered per person in this browser.
// Until someone chooses their own, it starts on the filter an admin set for everyone, or on everything.
const FILTERS_KEY = 'dashboard-filters';
const FILTER_SUPPORT = { dates: true, owner: true };
const NO_DASHBOARD_FILTERS: ReportFilterState = { ...DEFAULT_REPORT_FILTERS, range: 'ALL_TIME' };
function storedFilters(): ReportFilterState | null {
    try {
        const saved = JSON.parse(storageGet(userScopedKey(FILTERS_KEY)) ?? 'null');
        return saved && typeof saved.range === 'string' ? { ...NO_DASHBOARD_FILTERS, ...saved } : null;
    } catch {
        return null;
    }
}
const startingState = (starting: DashboardStartingFilter | null): ReportFilterState => ({ ...NO_DASHBOARD_FILTERS, ...starting });
const sameFilters = (one: ReportFilterState, other: ReportFilterState) => one.range === other.range && one.owner === other.owner && one.team === other.team && (one.range !== 'CUSTOM' || (one.from === other.from && one.to === other.to));
const dayText = (day: string) => day.split('-').reverse().join('/');
/** "Last 30 days, my records" */
const startingFilterText = (starting: DashboardStartingFilter) => {
    const dates = starting.range !== 'CUSTOM' ? RANGE_LABELS[starting.range]
        : [starting.from && `from ${dayText(starting.from)}`, starting.to && `to ${dayText(starting.to)}`].filter(Boolean).join(' ');
    return `${dates.charAt(0).toUpperCase()}${dates.slice(1)}, ${starting.owner === 'me' ? 'each person\'s own records' : 'everyone they can see'}`;
};

export function DashboardManager() {
    // What the role allows here: "write" to change a dashboard, "full" to delete parts of it.
    const can = useModuleAccess();
    const canChange = can('dashboard', 'write');
    const canDelete = can('dashboard', 'full');
    const [reasonDialog, askReason] = useReasonDialog();
    const confirmDialog = useConfirm();
    const [pickDialog, pickRecord] = usePickRecordDialog();
    const [widgets, setWidgets] = useState<any[]>([]);
    const [tabs, setTabs] = useState<any[]>([]);
    const [activeTabId, setActiveTabId] = useState<string | null>(null);
    const tabRow = useTabRowOverflow<HTMLDivElement>();
    const [savedLayouts, setSavedLayouts] = useState<any[]>([]);
    const [activeFilter, setActiveFilter] = useState<DashboardCrossFilter>(null);
    const { user } = useAuth();
    const isAdmin = !!((user as any)?.isTenantAdmin || (user as any)?.isPlatformAdmin || isTenantAdminPermissions((user as any)?.role?.permissions));
    const [filters, setFilters] = useState<ReportFilterState>(() => storedFilters() ?? NO_DASHBOARD_FILTERS);
    const [starting, setStarting] = useState<DashboardStartingFilter | null>(null);
    const [savingStart, setSavingStart] = useState(false);
    const filterParams = useMemo(() => reportFilterParams(filters, FILTER_SUPPORT), [filters]);
    const filtered = Object.keys(filterParams).length > 0;
    const chooseFilters = (next: ReportFilterState) => {
        setFilters(next);
        storageSet(userScopedKey(FILTERS_KEY), JSON.stringify(next));
    };
    // Back to what everyone starts with; from then on it also follows a new one.
    const backToStart = () => {
        setFilters(startingState(starting));
        storageRemove(userScopedKey(FILTERS_KEY));
    };
    const saveStartingFilter = async (next: DashboardStartingFilter | null) => {
        setSavingStart(true);
        try {
            const saved = await apiFetch<{ filter: DashboardStartingFilter | null }>('/dashboard-filters', { method: 'PUT', body: JSON.stringify({ filter: next }) });
            setStarting(saved.filter);
            toast.success(saved.filter ? 'Everyone now starts with these filters' : 'Dashboards start on everything again');
        } catch (error: any) {
            toast.error(error.message || "The starting filter couldn't be saved");
        } finally {
            setSavingStart(false);
        }
    };
    const [newTabName, setNewTabName] = useState('');
    const [addingTab, setAddingTab] = useState(false);
    const [layoutName, setLayoutName] = useState('');
    const [savingLayout, setSavingLayout] = useState(false);
    const [restoringSnapshotId, setRestoringSnapshotId] = useState('');
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [isAdding, setIsAdding] = useState(false);
    // Edit mode (UI/UX plan §10.3): moving and resizing widgets, templates, saved layouts and tab
    // management only show while customizing, so the everyday view is just the widgets.
    const [customizing, setCustomizing] = useState(false);
    const [editingWidget, setEditingWidget] = useState<any | null>(null);
    const [selectedPersona, setSelectedPersona] = useState('admin');
    const [applyingTemplate, setApplyingTemplate] = useState(false);
    // Gap checklist Module 17 ("dashboard/report versioning"). A "dashboard" here is a
    // DashboardTab -- versionHistoryTabId tracks which tab's publish/history dialog is open.
    const [versionHistoryTabId, setVersionHistoryTabId] = useState<string | null>(null);
    // Gap checklist Module 10's "mobile responsive pass" item -- react-grid-layout's plain
    // (non-Responsive) variant has one fixed column count regardless of viewport (see
    // GRID_COLUMNS above), so a widget positioned for a 12-column desktop layout gets squeezed
    // into illegible slivers on a narrow screen. Drag/resize is a desktop power-user feature
    // anyway, so mobile gets a simple, read-order-preserving stacked list instead of trying to
    // teach react-grid-layout a second, responsive column count.
    const [isMobile, setIsMobile] = useState(true);

    useEffect(() => {
        const workspace = document.getElementById('dashboard-workspace');
        if (!workspace) return;
        const update = () => setIsMobile(workspace.clientWidth < 900);
        const observer = new ResizeObserver(update);
        observer.observe(workspace);
        update();
        return () => observer.disconnect();
    }, []);

    // A widget shared to this viewer (TEAM/TENANT visibility) has no tab this viewer's own tab
    // list can meaningfully place it into -- see the migration header for why tabs are per-owner,
    // not per-viewer. Those widgets always render under this pseudo-tab instead.
    const SHARED_TAB_ID = '__shared__';

    const fetchAll = useCallback(async () => {
        try {
            setLoading(true);
            setLoadError(false);
            const [widgetData, tabData, layoutData, startingData] = await Promise.all([
                apiFetch<any[]>('/dashboard-widgets'),
                apiFetch<any[]>('/dashboard-tabs'),
                apiFetch<any[]>('/dashboard-layouts'),
                // A dashboard still opens, on everything, when this can't be read.
                apiFetch<{ filter: DashboardStartingFilter | null }>('/dashboard-filters').catch(() => ({ filter: null })),
            ]);
            // Set together with the widgets, so they load once, already filtered.
            setStarting(startingData.filter);
            if (!storedFilters()) setFilters(startingState(startingData.filter));
            setWidgets(Array.isArray(widgetData) ? widgetData : []);
            setTabs(Array.isArray(tabData) ? tabData : []);
            setSavedLayouts(Array.isArray(layoutData) ? layoutData : []);
        } catch (err) {
            setLoadError(true);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchAll();
    }, [fetchAll]);

    // Once tabs load, default to the user's own default tab (or the first tab) -- never leaves
    // activeTabId pointing at a tab that no longer exists.
    useEffect(() => {
        if (!tabs.length) {
            // No tabs and nothing of their own: open what's shared instead of an empty page.
            if (!activeTabId && widgets.length && widgets.every((widget) => widget.isOwner === false)) setActiveTabId(SHARED_TAB_ID);
            return;
        }
        if (activeTabId && (activeTabId === SHARED_TAB_ID || tabs.some((tab) => tab.id === activeTabId))) return;
        setActiveTabId(tabs.find((tab) => tab.isDefault)?.id ?? tabs[0].id);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tabs, widgets]);

    // Lets the global create menu (header.tsx) open the "Add Widget" dialog on load -- read via
    // window.location, not next/navigation's useSearchParams, matching this app's existing
    // convention (views/page.tsx, tasks/page.tsx) since this page isn't wrapped in a Suspense
    // boundary.
    useEffect(() => {
        if (new URLSearchParams(window.location.search).get("create") === "1") {
            setIsAdding(true);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const hasSharedWidgets = widgets.some((widget) => widget.isOwner === false);
    const defaultTabId = tabs.find((tab) => tab.isDefault)?.id ?? tabs[0]?.id ?? null;
    // Edit-mode draft (decision 29): while customizing, moves, resizes and removals go to the
    // tab's draft; the widgets only change on Publish. Outside customizing the published layout shows.
    const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
    const activeDraft: { layouts: Record<string, { x: number; y: number; w: number; h: number }>; removed: string[] } | null = activeTab?.draft ?? null;
    const showDraft = customizing && !!activeDraft;
    const visibleWidgets = useMemo(() => {
        if (activeTabId === SHARED_TAB_ID) return widgets.filter((widget) => widget.isOwner === false);
        return widgets.filter((widget) => widget.isOwner !== false && (widget.tabId ?? defaultTabId) === activeTabId && !(showDraft && activeDraft?.removed?.includes(widget.id)));
    }, [widgets, activeTabId, defaultTabId, showDraft, activeDraft]);
    const layoutOf = useCallback((widget: any) => (showDraft && activeDraft?.layouts?.[widget.id]) || widget.layout || {}, [showDraft, activeDraft]);

    // Dashboards made from the old templates saved their layout in a two-column scheme (w 1 or 2,
    // h 1), which on this 12-column grid drew every widget as a sliver. Such a tab is laid out
    // afresh in reading order -- charts half width, numbers a third -- until someone moves a widget
    // (which saves real positions). Nothing is written just by viewing.
    const flowedLayouts = useMemo(() => {
        const isLegacy = (widget: any) => {
            const layout = layoutOf(widget);
            return (layout.w ?? 0) <= 2 && (layout.h ?? 0) <= 1;
        };
        if (!visibleWidgets.some(isLegacy)) return null;
        const ordered = [...visibleWidgets].sort((a, b) => (layoutOf(a).y ?? 0) - (layoutOf(b).y ?? 0) || (layoutOf(a).x ?? 0) - (layoutOf(b).x ?? 0));
        const placed: Record<string, { x: number; y: number; w: number; h: number }> = {};
        let x = 0;
        let y = 0;
        let rowHeight = 0;
        let lastInRow: any = null;
        // A row's last widget, if it's a chart, stretches to the row's end (no ragged gap).
        const closeRow = () => {
            if (lastInRow && widgetTypeIsStretchable(lastInRow.type)) placed[lastInRow.id].w += GRID_COLUMNS - x;
        };
        for (const widget of ordered) {
            const w = isLegacy(widget) ? (widget.type === 'STAT' ? 4 : 6) : Math.min(GRID_COLUMNS, Math.max(layoutOf(widget).w ?? 4, 2));
            const h = Math.max(isLegacy(widget) ? 0 : layoutOf(widget).h ?? 0, minWidgetRows(widget.type));
            if (x + w > GRID_COLUMNS) { closeRow(); x = 0; y += rowHeight; rowHeight = 0; }
            placed[widget.id] = { x, y, w, h };
            x += w;
            rowHeight = Math.max(rowHeight, h);
            lastInRow = widget;
        }
        closeRow();
        return placed;
    }, [visibleWidgets, layoutOf]);

    // Each kind of widget has a smallest readable height (minWidgetRows); a saved layout smaller
    // than that shows at the minimum instead of cutting the widget off.
    const gridLayoutItems = useMemo(() => visibleWidgets.map((widget) => ({
        i: widget.id,
        x: flowedLayouts?.[widget.id]?.x ?? layoutOf(widget).x ?? 0,
        y: flowedLayouts?.[widget.id]?.y ?? layoutOf(widget).y ?? 0,
        w: flowedLayouts?.[widget.id]?.w ?? Math.max(layoutOf(widget).w ?? 4, 2),
        h: flowedLayouts?.[widget.id]?.h ?? Math.max(layoutOf(widget).h ?? 3, minWidgetRows(widget.type)),
        minH: minWidgetRows(widget.type),
        minW: 2,
        isDraggable: customizing && widget.isOwner !== false,
        isResizable: customizing && widget.isOwner !== false,
    })), [visibleWidgets, customizing, layoutOf, flowedLayouts]);

    // Reading order for the mobile stacked list -- top-to-bottom, left-to-right by each
    // widget's own desktop grid position, so the stacked order still matches what the widget's
    // owner arranged rather than an arbitrary fetch order.
    const mobileOrderedWidgets = useMemo(
        () => [...visibleWidgets].sort((a, b) => (a.layout?.y ?? 0) - (b.layout?.y ?? 0) || (a.layout?.x ?? 0) - (b.layout?.x ?? 0)),
        [visibleWidgets],
    );

    const switchTab = (tabId: string) => {
        setActiveTabId(tabId);
        setActiveFilter(null);
        // Fire-and-forget usage tracking (gap checklist Module 17's "usage metrics" sub-item) --
        // only on an actual tab switch, not every render.
        if (tabId !== SHARED_TAB_ID) {
            apiFetch(`/dashboard-tabs/${tabId}/open`, { method: 'POST' }).catch(() => undefined);
        }
    };

    const [draftSaving, setDraftSaving] = useState<'idle' | 'saving' | 'error'>('idle');
    const saveTabDraft = async (tabId: string, draft: { layouts: Record<string, any>; removed: string[] }) => {
        setTabs((current) => current.map((tab) => (tab.id === tabId ? { ...tab, draft } : tab)));
        setDraftSaving('saving');
        try {
            const updated = await apiFetch<any>(`/dashboard-tabs/${tabId}/draft`, { method: 'PUT', body: JSON.stringify(draft) });
            if (updated) setTabs((current) => current.map((tab) => (tab.id === tabId ? { ...tab, draft: updated.draft, draftUpdatedAt: updated.draftUpdatedAt } : tab)));
            setDraftSaving('idle');
        } catch {
            setDraftSaving('error');
            toast.error('The dashboard draft could not be saved');
        }
    };

    // Customizing: a move or resize goes to the tab's draft (react-grid-layout also reports the
    // layout on mount, so only real changes count). Without a dashboard tab (widgets that were
    // never put on one) there's nothing to publish, so changes save at once, as before.
    const handleLayoutSettled = async (nextLayout: Array<{ i: string; x: number; y: number; w: number; h: number }>) => {
        if (!customizing) return;
        const changed = nextLayout.filter((item) => {
            const widget = widgets.find((w) => w.id === item.i);
            if (!widget || widget.isOwner === false) return false;
            const layout = layoutOf(widget);
            return layout.x !== item.x || layout.y !== item.y || layout.w !== item.w || layout.h !== item.h;
        });
        if (!changed.length) return;
        if (!activeTab) {
            setWidgets((current) => current.map((widget) => {
                const item = changed.find((entry) => entry.i === widget.id);
                return item ? { ...widget, layout: { x: item.x, y: item.y, w: item.w, h: item.h } } : widget;
            }));
            try {
                await Promise.all(changed.map((item) => apiFetch(`/dashboard-widgets/${item.i}`, { method: 'PATCH', body: JSON.stringify({ layout: { x: item.x, y: item.y, w: item.w, h: item.h } }) })));
            } catch {
                toast.error('Layout could not be saved');
                fetchAll();
            }
            return;
        }
        const layouts = { ...(activeDraft?.layouts ?? {}) };
        for (const item of changed) layouts[item.i] = { x: item.x, y: item.y, w: item.w, h: item.h };
        await saveTabDraft(activeTab.id, { layouts, removed: activeDraft?.removed ?? [] });
    };

    // The same change from the widget's menu, one step at a time.
    const stepWidget = (id: string, move: GridMove) => {
        const next = moveWidget(gridLayoutItems, id, move, GRID_COLUMNS);
        if (next) void handleLayoutSettled(next);
    };

    // Removing a widget while customizing a tab goes to the draft too, with Undo. Outside
    // customizing (the widget's own menu), or without a tab, it's deleted at once, as before.
    const handleDeleteWidget = async (id: string) => {
        if (!customizing || !activeTab) {
            try {
                await apiFetch(`/dashboard-widgets/${id}`, { method: 'DELETE' });
                setWidgets((prev) => prev.filter((w) => w.id !== id));
                toast.success('Widget removed');
            } catch {
                toast.error("The widget couldn't be deleted");
            }
            return;
        }
        const removed = [...new Set([...(activeDraft?.removed ?? []), id])];
        await saveTabDraft(activeTab.id, { layouts: activeDraft?.layouts ?? {}, removed });
        const tabId = activeTab.id;
        toast.success('Widget removed from the draft', {
            description: 'Publish to apply it.',
            action: { label: 'Undo', onClick: () => {
                const tab = tabs.find((item) => item.id === tabId);
                const draft = tab?.draft ?? { layouts: {}, removed: [] };
                saveTabDraft(tabId, { layouts: draft.layouts ?? {}, removed: (draft.removed ?? []).filter((item: string) => item !== id) });
            } },
        });
    };

    const publishDraft = async () => {
        if (!activeTab) return;
        const removedCount = activeDraft?.removed?.length ?? 0;
        const movedCount = Object.keys(activeDraft?.layouts ?? {}).length;
        const notes = await askReason({
            title: `Publish ${activeTab.name}?`,
            description: [movedCount ? `${movedCount} widget${movedCount === 1 ? '' : 's'} moved or resized` : null, removedCount ? `${removedCount} removed` : null].filter(Boolean).join(', ') + '. Teammates who see your shared widgets see the change.',
            label: 'Notes (optional)',
            confirmLabel: 'Publish',
        });
        if (notes === null) return;
        try {
            const updated = await apiFetch<any>(`/dashboard-tabs/${activeTab.id}/versions`, { method: 'POST', body: JSON.stringify({ publishNotes: notes || null }) });
            setTabs((current) => current.map((tab) => (tab.id === activeTab.id ? updated : tab)));
            await fetchAll();
            toast.success(`Published version ${updated.currentVersion}`);
        } catch (err: any) {
            toast.error(err.message || 'The dashboard could not be published');
        }
    };

    const discardDraft = async () => {
        if (!activeTab) return;
        if (!(await confirmDialog({ title: 'Discard unpublished changes?', description: 'The dashboard goes back to its published layout.', confirmLabel: 'Discard changes', destructive: true }))) return;
        await saveTabDraft(activeTab.id, { layouts: {}, removed: [] });
        toast.success('Changes discarded');
    };

    const initializeDefaults = async () => {
        try {
            setLoading(true);
            await apiFetch('/dashboard-widgets/presets', { method: 'POST' });
            await fetchAll();
            toast.success('Default dashboard initialized');
        } catch (err) {
            console.error('Failed to initialize defaults', err);
            toast.error((err as Error)?.message || "The dashboard couldn't be set up");
        } finally {
            setLoading(false);
        }
    };

    // Explicitly re-appliable at any time, unlike the empty-state-only `initializeDefaults`
    // above (kept as-is for that first-run flow). Safe to click repeatedly or across personas --
    // the backend only ever adds widgets whose title isn't already present, never duplicates or
    // overwrites existing ones.
    const applyPersonaTemplate = async () => {
        setApplyingTemplate(true);
        try {
            const result = await apiFetch<{ created: unknown[] }>('/dashboard-widgets/presets', {
                method: 'POST',
                body: JSON.stringify({ persona: selectedPersona }),
            });
            await fetchAll();
            const createdCount = Array.isArray(result.created) ? result.created.length : 0;
            toast.success(
                createdCount > 0
                    ? `Added ${createdCount} widget${createdCount === 1 ? '' : 's'} from the ${selectedPersona} template`
                    : `Every widget in the ${selectedPersona} template is already on your dashboard`
            );
        } catch (err) {
            console.error("The template couldn't be added", err);
            toast.error((err as Error)?.message || "The template couldn't be added");
        } finally {
            setApplyingTemplate(false);
        }
    };

    // Gap checklist Module 17, item 4 ("dashboard tabs").
    const createTab = async () => {
        if (!newTabName.trim()) return;
        try {
            const created = await apiFetch<any>('/dashboard-tabs', { method: 'POST', body: JSON.stringify({ name: newTabName.trim() }) });
            setTabs((current) => [...current, created]);
            setActiveTabId(created.id);
            setNewTabName('');
            setAddingTab(false);
        } catch (err: any) {
            toast.error(err.message || "The tab couldn't be created");
        }
    };

    const renameTab = async (id: string, name: string) => {
        try {
            const updated = await apiFetch<any>(`/dashboard-tabs/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
            setTabs((current) => current.map((tab) => (tab.id === id ? updated : tab)));
        } catch (err: any) {
            toast.error(err.message || "The tab couldn't be renamed");
        }
    };

    // Tab order (POST /dashboard-tabs/reorder takes every one of your tab ids in the new order).
    // Moves show straight away and go back if the save fails.
    const moveTab = async (id: string, direction: -1 | 1) => {
        const index = tabs.findIndex((tab) => tab.id === id);
        const target = index + direction;
        if (index < 0 || target < 0 || target >= tabs.length) return;
        const previous = tabs;
        const next = [...tabs];
        [next[index], next[target]] = [next[target], next[index]];
        setTabs(next);
        try {
            const saved = await apiFetch<any[]>('/dashboard-tabs/reorder', { method: 'POST', body: JSON.stringify({ orderedIds: next.map((tab) => tab.id) }) });
            if (Array.isArray(saved) && saved.length === next.length) setTabs(saved);
        } catch (err: any) {
            setTabs(previous);
            toast.error(err.message || "The tab order couldn't be saved");
        }
    };

    // Gap checklist Module 10's user workspace personalization item, "preferred dashboard"
    // sub-item -- previously isDefault only ever got set implicitly (first tab created, or
    // whichever tab a deletion promotes); this is the first real user-facing action to pick one.
    const setDefaultTab = async (id: string) => {
        try {
            const updated = await apiFetch<any>(`/dashboard-tabs/${id}/set-default`, { method: 'POST' });
            setTabs((current) => current.map((tab) => (tab.id === id ? updated : { ...tab, isDefault: false })));
            toast.success('Set as your default tab');
        } catch (err: any) {
            toast.error(err.message || "The default tab couldn't be changed");
        }
    };

    const deleteTab = async (id: string) => {
        try {
            const remaining = await apiFetch<any[]>(`/dashboard-tabs/${id}`, { method: 'DELETE' });
            setTabs(Array.isArray(remaining) ? remaining : []);
            await fetchAll();
            toast.success('Tab deleted. Its widgets moved to your default tab.');
        } catch (err: any) {
            toast.error(err.message || "The tab couldn't be deleted");
        }
    };

    // Gap checklist Module 17 ("dashboard/report versioning": draft/publish, clone, owner
    // transfer, deprecation workflow). A version snapshots the tab's name plus the full
    // definition of every widget currently on it.
    const publishTabVersion = async (id: string) => {
        const notes = await askReason({ title: 'Publish dashboard version', description: 'Everyone who can see this dashboard will see the published version.', label: 'Publish notes (optional)', confirmLabel: 'Publish' });
        if (notes === null) return;
        try {
            const updated = await apiFetch<any>(`/dashboard-tabs/${id}/versions`, { method: 'POST', body: JSON.stringify({ publishNotes: notes || null }) });
            setTabs((current) => current.map((tab) => (tab.id === id ? updated : tab)));
            toast.success(`Published version ${updated.currentVersion}`);
        } catch (err: any) {
            toast.error(err.message || "The tab couldn't be published");
        }
    };

    const cloneTab = async (id: string, name: string) => {
        const newName = await askReason({ title: 'Make a copy', label: 'Name for the copy', defaultValue: `${name} (copy)`, confirmLabel: 'Make a copy', singleLine: true, required: true });
        if (!newName) return;
        try {
            const created = await apiFetch<any>(`/dashboard-tabs/${id}/clone`, { method: 'POST', body: JSON.stringify({ name: newName.trim() }) });
            await fetchAll();
            setActiveTabId(created.id);
            toast.success(`"${created.name}" created`);
        } catch (err: any) {
            toast.error(err.message || "The tab couldn't be copied");
        }
    };

    const transferTabOwner = async (id: string) => {
        const owner = await pickRecord({ entity: 'user', title: 'Change owner', description: 'The new owner can edit, publish and delete this dashboard.', label: 'New owner', confirmLabel: 'Change owner' });
        if (!owner) return;
        try {
            await apiFetch(`/dashboard-tabs/${id}/transfer`, { method: 'POST', body: JSON.stringify({ newOwnerUserId: owner.id }) });
            await fetchAll();
            toast.success('Dashboard ownership transferred');
        } catch (err: any) {
            toast.error(err.message || "The owner couldn't be changed");
        }
    };

    const toggleTabDeprecation = async (tab: any) => {
        const nextStatus = tab.deprecationStatus === 'DEPRECATED' ? 'ACTIVE' : 'DEPRECATED';
        const reason = nextStatus === 'DEPRECATED'
            ? await askReason({ title: 'Mark as no longer used?', description: 'The dashboard keeps working, and people see that it is no longer used.', label: 'Reason (optional)', confirmLabel: 'Mark as no longer used' })
            : '';
        if (reason === null) return;
        try {
            const updated = await apiFetch<any>(`/dashboard-tabs/${tab.id}/deprecation`, { method: 'PATCH', body: JSON.stringify({ status: nextStatus, reason: reason || null }) });
            setTabs((current) => current.map((item) => (item.id === tab.id ? updated : item)));
        } catch (err: any) {
            toast.error(err.message || "The tab couldn't be changed");
        }
    };

    // Gap checklist Module 17, item 4 ("saved dashboard states"). Captures tab assignment + grid
    // position for every widget you own -- never a widget's data-source config.
    const saveLayout = async () => {
        if (!layoutName.trim()) return;
        setSavingLayout(true);
        try {
            const snapshot = await apiFetch<any>('/dashboard-layouts', { method: 'POST', body: JSON.stringify({ name: layoutName.trim() }) });
            setSavedLayouts((current) => [snapshot, ...current.filter((item) => item.id !== snapshot.id)]);
            setLayoutName('');
            toast.success(`Saved layout "${snapshot.name}"`);
        } catch (err: any) {
            toast.error(err.message || "The layout couldn't be saved");
        } finally {
            setSavingLayout(false);
        }
    };

    const restoreLayout = async () => {
        if (!restoringSnapshotId) return;
        try {
            const result = await apiFetch<{ restored: number; skipped: number }>(`/dashboard-layouts/${restoringSnapshotId}/restore`, { method: 'POST' });
            await fetchAll();
            toast.success(`Restored ${result.restored} widget${result.restored === 1 ? '' : 's'}${result.skipped ? ` (${result.skipped} no longer exist)` : ''}`);
        } catch (err: any) {
            toast.error(err.message || "The layout couldn't be restored");
        }
    };

    const deleteSnapshot = async (id: string) => {
        try {
            await apiFetch(`/dashboard-layouts/${id}`, { method: 'DELETE' });
            setSavedLayouts((current) => current.filter((item) => item.id !== id));
            if (restoringSnapshotId === id) setRestoringSnapshotId('');
        } catch (err: any) {
            toast.error(err.message || "The saved layout couldn't be deleted");
        }
    };

    if (loadError) return <ErrorState description="Dashboard widgets and layouts couldn't be loaded." onRetry={fetchAll} />;
    if (loading && widgets.length === 0) {
        return (
            <div className="flex justify-center p-8">
                <Loader2 className="size-8 animate-spin text-muted-foreground" />
            </div>
        );
    }

    if (widgets.length === 0) {
        return (
            <div className="rounded-xl border border-dashed bg-card px-4 py-8 text-center">
                <LayoutDashboard className="mx-auto mb-3 size-10 text-muted-foreground" aria-hidden />
                <h2 className="mb-1 text-lg font-semibold">No widgets yet</h2>
                <p className="mb-4 text-sm text-muted-foreground">{canChange ? 'Start with the default set of widgets, then customize it.' : 'Widgets your team shares with you appear here.'}</p>
                {canChange ? <Button onClick={initializeDefaults}>
                    <Plus className="size-4" />
                    Add the default widgets
                </Button> : null}
            </div>
        );
    }

    return (
        <div>
            {reasonDialog}
            {pickDialog}
            <div className="mb-3 flex min-w-0 flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-muted-foreground">
                    {customizing
                        ? `Drag a widget by its top edge to move it, or by a corner to resize it. You can also use the widget's menu. ${!activeTab ? 'Changes save as you go.' : draftSaving === 'saving' ? 'Saving…' : draftSaving === 'error' ? "Couldn't save the draft." : activeDraft ? 'Draft saved · publish to apply it.' : 'Changes are kept as a draft until you publish.'}`
                        : activeDraft ? "You have unpublished layout changes on this dashboard. Customize to continue, then publish or discard them." : "Your saved views and widgets."}
                </p>
                <div className="flex flex-wrap gap-2">
                    {customizing && activeDraft ? <Button variant="ghost" onClick={discardDraft}>Discard changes</Button> : null}
                    {customizing && activeDraft ? <Button variant="outline" onClick={publishDraft}>Publish</Button> : null}
                    {customizing ? <Button variant="outline" onClick={() => setIsAdding(true)}><Plus className="size-4" />Add widget</Button> : null}
                    {canChange ? <Button variant={customizing ? "default" : "outline"} onClick={() => setCustomizing((current) => !current)} aria-pressed={customizing}>
                        {customizing ? <><Check className="size-4" />Done</> : <><Pencil className="size-4" />Customize</>}
                    </Button> : null}
                </div>
            </div>
            {customizing ? (
            <details className="mb-4 rounded-lg border p-3">
                <summary className="cursor-pointer text-sm font-medium">Add widgets from a template</summary>
                <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2">
                    <Label htmlFor="dashboard-persona">Template</Label>
                    <Select value={selectedPersona} onValueChange={setSelectedPersona}>
                        <SelectTrigger id="dashboard-persona" className="w-40"><SelectValue /></SelectTrigger>
                        <SelectContent>{PERSONA_OPTIONS.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
                    </Select>
                    <Button variant="outline" onClick={applyPersonaTemplate} isLoading={applyingTemplate}>Apply template</Button>
                </div>
            </details>
            ) : null}

            {/* One tab and nothing shared: no tab row outside Customize. */}
            {customizing || tabs.length > 1 || hasSharedWidgets ? (
            <div ref={tabRow} className={cn(tabListClass, 'mb-4 items-center')}>
                {tabs.map((tab, tabIndex) => (
                    <div key={tab.id} className="group relative flex shrink-0 items-center">
                        <button
                            type="button"
                            onClick={() => switchTab(tab.id)}
                            aria-current={activeTabId === tab.id ? 'true' : undefined}
                            data-state={activeTabId === tab.id ? 'active' : 'inactive'}
                            className={tabTriggerClass()}
                        >
                            {tab.name}
                            {tab.deprecationStatus === 'DEPRECATED' ? (
                                <Badge variant="outline" className="ml-1.5 py-0 text-xs">No longer used</Badge>
                            ) : null}
                        </button>
                        {customizing ? (
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <button className="ml-0.5 rounded p-1 shrink-0 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring" aria-label={`${tab.name} tab options`}>
                                    <MoreVertical className="size-3" />
                                </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="start">
                                <DropdownMenuItem onClick={async () => {
                                    const next = await askReason({ title: 'Rename tab', label: 'Tab name', defaultValue: tab.name, confirmLabel: 'Rename', singleLine: true, required: true });
                                    if (next && next !== tab.name) renameTab(tab.id, next);
                                }}>
                                    <Pencil className="size-4" />
                                    Rename
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => moveTab(tab.id, -1)} disabled={tabIndex === 0}>
                                    <ArrowLeft className="size-4" />
                                    Move left
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => moveTab(tab.id, 1)} disabled={tabIndex === tabs.length - 1}>
                                    <ArrowRight className="size-4" />
                                    Move right
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => setDefaultTab(tab.id)} disabled={tab.isDefault}>
                                    <Star className="size-4" />
                                    {tab.isDefault ? 'Your default tab' : 'Set as default'}
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => publishTabVersion(tab.id)}>
                                    <Save className="size-4" />
                                    Publish version{tab.currentVersion ? ` (current: v${tab.currentVersion})` : ''}
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => setVersionHistoryTabId(tab.id)}>
                                    <History className="size-4" />
                                    Version history
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => cloneTab(tab.id, tab.name)}>
                                    <Copy className="size-4" />
                                    Make a copy
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => transferTabOwner(tab.id)}>
                                    <UserCog className="size-4" />
                                    Change owner
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => toggleTabDeprecation(tab)}>
                                    <Archive className="size-4" />
                                    {tab.deprecationStatus === 'DEPRECATED' ? 'Use it again' : 'Mark as no longer used'}
                                </DropdownMenuItem>
                                <DropdownMenuItem asChild>
                                    <a href={`/api/dashboard-tabs/${tab.id}/export/pdf${filtered ? `?${new URLSearchParams(filterParams)}` : ''}`} target="_blank" rel="noreferrer">
                                        <Download className="size-4" />
                                        Export PDF
                                    </a>
                                </DropdownMenuItem>
                                {canDelete ? <DropdownMenuItem
                                    className="text-destructive focus:text-destructive"
                                    onClick={() => deleteTab(tab.id)}
                                    disabled={tabs.length <= 1}
                                >
                                    <Trash2 className="size-4" />
                                    Delete
                                </DropdownMenuItem> : null}
                            </DropdownMenuContent>
                        </DropdownMenu>
                        ) : null}
                    </div>
                ))}
                {/* Widgets that aren't on a tab, so there's a way back from "Shared with you". */}
                {!tabs.length && hasSharedWidgets && widgets.some((widget) => widget.isOwner !== false) ? (
                    <button
                        type="button"
                        onClick={() => { setActiveTabId(null); setActiveFilter(null); }}
                        aria-pressed={activeTabId === null}
                        data-state={activeTabId === null ? 'active' : 'inactive'}
                        className={tabTriggerClass()}
                    >
                        My widgets
                    </button>
                ) : null}
                {hasSharedWidgets ? (
                    <button
                        type="button"
                        onClick={() => switchTab(SHARED_TAB_ID)}
                        aria-current={activeTabId === SHARED_TAB_ID ? 'true' : undefined}
                        data-state={activeTabId === SHARED_TAB_ID ? 'active' : 'inactive'}
                        className={tabTriggerClass()}
                    >
                        Shared with you
                    </button>
                ) : null}
                {!customizing ? null : addingTab ? (
                    <div className="flex items-center gap-1">
                        <Input
                            autoFocus
                            value={newTabName}
                            onChange={(e) => setNewTabName(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter') createTab(); if (e.key === 'Escape') setAddingTab(false); }}
                            aria-label="Tab name" placeholder="Tab name"
                            className="h-8 w-32"
                        />
                        <Button size="icon-sm" variant="ghost" aria-label="Create tab" onClick={createTab}><Plus className="size-4" /></Button>
                        <Button size="icon-sm" variant="ghost" aria-label="Cancel new tab" onClick={() => { setAddingTab(false); setNewTabName(''); }}><X className="size-4" /></Button>
                    </div>
                ) : (
                    <Button size="icon-sm" variant="ghost" onClick={() => setAddingTab(true)} aria-label="Add tab">
                        <Plus className="size-4" />
                    </Button>
                )}
            </div>
            ) : null}

            {customizing ? (
            <div className="mb-4 flex min-w-0 flex-wrap items-center gap-2 rounded-lg border p-2">
                <span className="text-sm font-medium text-muted-foreground">Saved layouts</span>
                <Input value={layoutName} onChange={(e) => setLayoutName(e.target.value)} aria-label="Layout name" placeholder="Layout name" className="h-8 w-40" />
                <Button size="sm" variant="outline" onClick={saveLayout} disabled={savingLayout || !layoutName.trim()}>
                    <Save className="size-4" />
                    Save current
                </Button>
                {savedLayouts.length > 0 ? (
                    <>
                        <Select value={restoringSnapshotId} onValueChange={setRestoringSnapshotId}>
                            <SelectTrigger aria-label="Saved layout" className="h-8 w-44"><SelectValue placeholder="Choose a saved layout" /></SelectTrigger>
                            <SelectContent>
                                {savedLayouts.map((snapshot) => <SelectItem key={snapshot.id} value={snapshot.id}>{snapshot.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Button size="sm" variant="outline" onClick={restoreLayout} disabled={!restoringSnapshotId}>Restore</Button>
                        {restoringSnapshotId && canDelete ? (
                            <Button size="icon-sm" variant="ghost" onClick={() => deleteSnapshot(restoringSnapshotId)} aria-label="Delete saved layout">
                                <Trash2 className="size-4 text-destructive" />
                            </Button>
                        ) : null}
                    </>
                ) : null}
            </div>
            ) : null}

            <div className="mb-4 flex min-w-0 flex-wrap items-end gap-3">
                <ReportFilterBar support={FILTER_SUPPORT} value={filters} onChange={chooseFilters} />
                {filtered ? <Button size="sm" variant="ghost" onClick={() => chooseFilters(NO_DASHBOARD_FILTERS)}>Clear filters</Button> : null}
                {starting && !sameFilters(filters, startingState(starting)) ? <Button size="sm" variant="ghost" onClick={backToStart}>Back to the starting filter</Button> : null}
            </div>
            {customizing && isAdmin ? (
                <div className="mb-4 flex min-w-0 flex-wrap items-center gap-2 rounded-lg border p-2 text-sm">
                    <p className="min-w-0 flex-1 basis-72 text-muted-foreground">
                        <span className="font-medium text-foreground">Everyone starts with: </span>
                        {starting ? startingFilterText(starting) : 'all dates, everyone they can see'}.
                        {' '}{filters.team || (filters.owner && filters.owner !== 'me') ? ONE_PERSON_OR_TEAM : 'People can still choose their own filters.'}
                    </p>
                    <Button size="sm" variant="outline" disabled={savingStart || !!filters.team || (!!filters.owner && filters.owner !== 'me') || sameFilters(filters, startingState(starting)) || !filtered}
                        onClick={() => saveStartingFilter({ range: filters.range, from: filters.from, to: filters.to, owner: filters.owner === 'me' ? 'me' : '' })}>
                        Start everyone with these filters
                    </Button>
                    {starting ? <Button size="sm" variant="ghost" disabled={savingStart} onClick={() => saveStartingFilter(null)}>Remove</Button> : null}
                </div>
            ) : null}

            {activeFilter ? (
                <div className="mb-4 flex items-center gap-2">
                    <Badge variant="outline" className="flex items-center gap-1.5 rounded-full py-1 pl-3 pr-1.5">
                        Filtering by: {activeFilter.label}
                        <button onClick={() => setActiveFilter(null)} className="rounded-full p-0.5 hover:bg-accent" aria-label="Clear filter">
                            <X className="size-3" />
                        </button>
                    </Badge>
                </div>
            ) : null}

            <NbaPendingApprovalsPanel />

            {isMobile ? (
                <div className="flex flex-col gap-4">
                    {mobileOrderedWidgets.map((widget) => (
                        <div key={widget.id} className={widget.type === 'STAT' ? 'h-36' : widget.type === 'FUNNEL' ? 'h-96' : isChartWidgetType(widget.type) ? 'h-80' : 'h-72'}>
                            <DashboardWidget
                                widget={widget}
                                onEdit={canChange ? () => setEditingWidget(widget) : undefined}
                                onDelete={canDelete || (canChange && customizing && activeTab) ? () => handleDeleteWidget(widget.id) : undefined}
                                crossFilter={activeFilter}
                                onCrossFilter={setActiveFilter}
                                filters={filterParams}
                            />
                        </div>
                    ))}
                </div>
            ) : (
                <GridLayout
                    // Draws at the real width straight away, instead of 1280 px and then jumping.
                    measureBeforeMount
                    className="layout"
                    layout={gridLayoutItems}
                    cols={GRID_COLUMNS}
                    rowHeight={GRID_ROW_HEIGHT}
                    margin={[16, 16]}
                    compactType="vertical"
                    draggableHandle=".widget-drag-handle"
                    // Only a move or resize the person made counts -- the grid also re-lays widgets out
                    // on its own (compacting on load), which mustn't create a draft.
                    onDragStop={(nextLayout: ReadonlyArray<{ i: string; x: number; y: number; w: number; h: number }>) => handleLayoutSettled([...nextLayout])}
                    onResizeStop={(nextLayout: ReadonlyArray<{ i: string; x: number; y: number; w: number; h: number }>) => handleLayoutSettled([...nextLayout])}
                >
                    {visibleWidgets.map((widget) => (
                        <div key={widget.id}>
                            <div className="relative h-full">
                                <DashboardWidget
                                    widget={widget}
                                    onEdit={canChange ? () => setEditingWidget(widget) : undefined}
                                    onDelete={canDelete || (canChange && customizing && activeTab) ? () => handleDeleteWidget(widget.id) : undefined}
                                    onMove={customizing && widget.isOwner !== false ? (move) => stepWidget(widget.id, move) : undefined}
                                    canMove={(move) => moveWidget(gridLayoutItems, widget.id, move, GRID_COLUMNS) !== null}
                                    crossFilter={activeFilter}
                                    onCrossFilter={setActiveFilter}
                                    filters={filterParams}
                                />
                                {customizing && widget.isOwner !== false ? (
                                    <div aria-hidden className="widget-drag-handle absolute inset-x-0 top-0 h-3 cursor-grab rounded-t-xl bg-primary/20" />
                                ) : null}
                            </div>
                        </div>
                    ))}
                </GridLayout>
            )}

            <AddWidgetDialog
                open={isAdding || !!editingWidget}
                widget={editingWidget}
                defaultTabId={activeTabId === SHARED_TAB_ID ? defaultTabId : activeTabId}
                existingWidgets={visibleWidgets}
                onClose={() => {
                    setIsAdding(false);
                    setEditingWidget(null);
                }}
                onAdded={fetchAll}
            />

            <TabVersionHistoryDialog
                tabId={versionHistoryTabId}
                onClose={() => setVersionHistoryTabId(null)}
                onRestored={fetchAll}
            />
        </div>
    );
}

// Gap checklist Module 17 ("dashboard/report versioning" -- change history + rollback).
function TabVersionHistoryDialog({ tabId, onClose, onRestored }: { tabId: string | null; onClose: () => void; onRestored: () => void }) {
    const [versions, setVersions] = useState<any[]>([]);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState(false);
    const [retryKey, setRetryKey] = useState(0);
    const [restoringVersion, setRestoringVersion] = useState<number | null>(null);

    useEffect(() => {
        if (!tabId) return;
        let current = true;
        setLoading(true);
        setLoadError(false);
        setVersions([]);
        apiFetch<any[]>(`/dashboard-tabs/${tabId}/versions`)
            .then((data) => { if (current) setVersions(Array.isArray(data) ? data : []); })
            .catch(() => { if (current) setLoadError(true); })
            .finally(() => { if (current) setLoading(false); });
        return () => { current = false; };
    }, [tabId, retryKey]);

    const restore = async (version: number) => {
        if (!tabId) return;
        setRestoringVersion(version);
        try {
            const result = await apiFetch<{ restored: number; skipped: number }>(`/dashboard-tabs/${tabId}/versions/${version}/restore`, { method: 'POST' });
            toast.success(`Restored ${result.restored} widget${result.restored === 1 ? '' : 's'}${result.skipped ? ` (${result.skipped} no longer exist)` : ''}`);
            onRestored();
            onClose();
        } catch (err: any) {
            toast.error(err.message || "That version couldn't be restored");
        } finally {
            setRestoringVersion(null);
        }
    };

    return (
        <StandardDialog open={!!tabId} onClose={onClose} title="Version history" subtitle="Restoring publishes the old layout again as a new version. Nothing is lost.">
            {loading ? (
                <div className="flex justify-center p-5"><Loader2 className="size-6 animate-spin text-muted-foreground" /></div>
            ) : loadError ? <ErrorState description="Dashboard versions could not be loaded." onRetry={() => setRetryKey(value => value + 1)} /> : versions.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">No published versions yet. Publish this dashboard to create the first one.</p>
            ) : (
                <div className="space-y-2 p-4">
                    {versions.map((version) => (
                        <div key={version.id} className="flex min-w-0 flex-wrap items-center justify-between rounded-lg bg-accent p-3">
                            <div className="min-w-0 flex-1 basis-40 break-words">
                                <div className="text-sm font-bold">Version {version.version}</div>
                                <div className="text-xs text-muted-foreground">
                                    {version.publishNotes || 'No notes'} • {formatWorkspaceDate(version.publishedAt)}
                                </div>
                            </div>
                            <Button size="sm" variant="outline" onClick={() => restore(version.version)} disabled={restoringVersion === version.version}>
                                <RotateCcw className="size-4" />
                                {restoringVersion === version.version ? 'Restoring…' : 'Restore'}
                            </Button>
                        </div>
                    ))}
                </div>
            )}
        </StandardDialog>
    );
}

const WIDGET_TYPE_OPTIONS = [
    { value: 'STAT', label: 'Number' },
    { value: 'TREND', label: 'Trend over time' },
    { value: 'BAR', label: 'Bars' },
    { value: 'FUNNEL', label: 'Sales funnel' },
    // Gap checklist Module 17, item 4 (chart library beyond stat/bar/trend/funnel).
    { value: 'AREA', label: 'Trend, filled' },
    { value: 'PIE', label: 'Share of total' },
    { value: 'STACKED_BAR', label: 'Bars, several measures' },
    { value: 'SCORE_DISTRIBUTION', label: 'Scores by band' },
    { value: 'HEATMAP', label: 'Lead groups by stage' },
    { value: 'TABLE', label: 'Table' },
    { value: 'NBA', label: 'Suggested actions' },
    // Gap checklist Module 17's chart-library expansion (sankey diagram, pivot table).
    { value: 'SANKEY', label: 'Flow from source to stage' },
    { value: 'PIVOT', label: 'Two-way table' },
];

// Gap checklist Module 16's app-backed reports, "expose ... through ... widgets" half -- built
// per explicit user decision. Only STAT/BAR/TABLE are offered here, matching exactly what
// getAppReportBackedWidgetData (crm.ts) knows how to reshape an app report's rows into.
const APP_REPORT_WIDGET_TYPES = ['STAT', 'BAR', 'TABLE'];

const DATA_MODULE_OPTIONS = [
    { value: 'LEADS', label: 'Leads', dataset: 'lead' },
    { value: 'OPPORTUNITIES', label: 'Opportunities', dataset: 'opportunity' },
    { value: 'ACTIVITIES', label: 'Activities', dataset: 'activity' },
];
// These always draw opportunities.
const OPPORTUNITY_WIDGET_TYPES = new Set(['FUNNEL', 'SANKEY']);

const REPORT_WIDGET_OPTIONS = [
    {
        value: 'sla_response_breaches',
        label: inbuiltReportOption('sla_response_breaches')!.label,
        types: ['STAT', 'BAR'],
        metrics: [
            { value: 'totals.responseBreaches', label: 'Late or no first response' },
            { value: 'totals.activitySlaBreaches', label: 'Late follow-ups' },
            { value: 'breachRate', label: 'Late share by owner' },
        ],
    },
    {
        value: 'rep_performance',
        label: inbuiltReportOption('rep_performance')!.label,
        types: ['STAT', 'BAR'],
        metrics: [
            { value: 'wonOpportunities', label: 'Won opportunities' },
            { value: 'activitiesCreated', label: 'Activities' },
            { value: 'conversionRate', label: 'Leads converted, share' },
            { value: 'avgFirstResponseMinutes', label: 'Average first response' },
        ],
    },
    {
        value: 'reassignment_impact',
        label: inbuiltReportOption('reassignment_impact')!.label,
        types: ['STAT', 'BAR'],
        metrics: [
            { value: 'wonConversionRate', label: 'Leads to won' },
            { value: 'opportunityConversionRate', label: 'Leads to opportunities' },
            { value: 'responseBreachRate', label: 'Late first response, share' },
            { value: 'wonOpportunities', label: 'Won opportunities' },
        ],
    },
    {
        value: 'activity_call_volume_trends',
        label: inbuiltReportOption('activity_call_volume_trends')!.label,
        types: ['STAT', 'TREND', 'BAR'],
        metrics: [
            { value: 'activities', label: 'Activities' },
            { value: 'calls', label: 'Calls' },
            { value: 'completed', label: 'Completed' },
            { value: 'overdue', label: 'Overdue' },
        ],
    },
    {
        value: 'commission_payout_summary',
        label: inbuiltReportOption('commission_payout_summary')!.label,
        types: ['STAT', 'BAR'],
        metrics: [
            { value: 'totals.netCommission', label: 'Commission earned' },
            { value: 'totals.paidPayout', label: 'Paid' },
            { value: 'totals.invoiceTotal', label: 'Invoiced' },
            { value: 'payoutStatusCounts', label: 'Payouts by status' },
            { value: 'netCommission', label: 'Commission by partner' },
        ],
    },
    {
        value: 'data_quality',
        label: inbuiltReportOption('data_quality')!.label,
        types: ['STAT', 'BAR'],
        metrics: [
            { value: 'totals.duplicateLeads', label: 'Duplicate leads' },
            { value: 'totals.staleLeads', label: 'Leads with no recent change' },
            { value: 'totals.missingOwner', label: 'Leads without an owner' },
            { value: 'issues', label: 'Records to fix, by check' },
        ],
    },
    {
        value: 'predictive_scoring',
        label: 'Scores',
        types: ['STAT', 'BAR', 'SCORE_DISTRIBUTION'],
        metrics: [
            { value: 'hotLeads', label: 'Hot leads' },
            { value: 'highRiskOpportunities', label: 'High-risk opportunities' },
            { value: 'staleHighFitLeads', label: 'Good-fit leads going cold' },
            { value: 'avgConversionProbability', label: 'Average chance to convert' },
            { value: 'leadScoreDistribution', label: 'Leads by score band' },
            { value: 'opportunityScoreDistribution', label: 'Opportunities by score band' },
            { value: 'scoreToConversionPerformance', label: 'Chance to convert by band' },
        ],
    },
    // Gap checklist Module 17 (Advanced Analytics and BI Layer) -- new report keys wired to
    // the new PIE/STACKED_BAR/FUNNEL/TABLE/HEATMAP chart types added for this module.
    {
        value: 'marketing_attribution_summary',
        label: inbuiltReportOption('marketing_attribution_summary')!.label,
        types: ['STAT', 'PIE', 'BAR'],
        metrics: [{ value: 'credit', label: 'Conversions credited' }],
    },
    {
        value: 'sender_reputation',
        label: inbuiltReportOption('sender_reputation')!.label,
        types: ['STAT', 'STACKED_BAR'],
        metrics: [
            { value: 'totals.sent', label: 'Sent, all channels' },
            { value: 'totals.failed', label: 'Failed, all channels' },
        ],
    },
    {
        value: 'funnel_explorer',
        label: inbuiltReportOption('funnel_explorer')!.label,
        types: ['STAT', 'FUNNEL', 'TABLE'],
        metrics: [{ value: 'reEntryCount', label: 'Went back a stage' }],
    },
    {
        value: 'campaign_roi',
        label: inbuiltReportOption('campaign_roi')!.label,
        types: ['STAT', 'TABLE'],
        metrics: [{ value: 'journeys.length', label: 'Journeys' }],
    },
    {
        value: 'cohort_funnel_progression',
        label: inbuiltReportOption('cohort_funnel_progression')!.label,
        types: ['STAT', 'HEATMAP'],
        metrics: [{ value: 'rows.length', label: 'Lead groups' }],
    },
];

function AddWidgetDialog({ open, widget, defaultTabId, existingWidgets, onClose, onAdded }: {
    open: boolean,
    widget?: any | null,
    defaultTabId?: string | null,
    existingWidgets?: any[],
    onClose: () => void,
    onAdded: () => void,
}) {
    // The Predictive Scoring source is offered only while model scoring is on; a widget already using it keeps its choice.
    const modelScoringOn = useModuleEnabled('PREDICTIVE_SCORING');
    const [title, setTitle] = useState('');
    const [source, setSource] = useState<'module' | 'report' | 'app_report'>('module');
    const [type, setType] = useState('STAT');
    const [module, setModule] = useState('LEADS');
    const [moduleGroupBy, setModuleGroupBy] = useState('status');
    const [reportKey, setReportKey] = useState(REPORT_WIDGET_OPTIONS[0].value);
    const selectedReport = REPORT_WIDGET_OPTIONS.find((option) => option.value === reportKey) ?? REPORT_WIDGET_OPTIONS[0];
    // Only reports this person can open; a widget already using another one keeps its choice.
    const { user } = useAuth();
    const reportOptions = REPORT_WIDGET_OPTIONS.filter((option) => option.value === reportKey || (option.value === 'predictive_scoring' ? modelScoringOn : reportStatus(user, option.value) === 'open'));
    // Not the records of a switched-off module, or of one this person's role can't open (#174).
    const moduleOptions = DATA_MODULE_OPTIONS.filter((option) => option.value === module || datasetStatus(user, option.dataset) === 'open');
    const recordTypes = WIDGET_TYPE_OPTIONS.filter((option) => option.value === type || !OPPORTUNITY_WIDGET_TYPES.has(option.value) || datasetStatus(user, 'opportunity') === 'open');
    const [reportMetric, setReportMetric] = useState(selectedReport.metrics[0].value);
    // Gap checklist Module 16's app-backed reports, "expose ... through ... widgets" half.
    const [availableAppReports, setAvailableAppReports] = useState<Array<{ id: string; appId: string; appName: string; key: string; name: string; columnSchema: Array<{ key: string; label: string; type: string }> }>>([]);
    // "appId::reportKey" -- the persisted config keys off these two real values (appReportAppId/
    // appReportKey), not this join-row's own synthetic id, so this composite is derivable without
    // waiting on availableAppReports to have loaded first when editing an existing widget.
    const [appReportSelection, setAppReportSelection] = useState('');
    const selectedAppReport = availableAppReports.find((option) => `${option.appId}::${option.key}` === appReportSelection) ?? null;
    const [appReportMetric, setAppReportMetric] = useState('__count__');
    const [appReportGroupField, setAppReportGroupField] = useState('');
    const [appReportValueField, setAppReportValueField] = useState('');
    // Per-widget refresh policy -- blank means manual-refresh-only (the pre-existing behavior).
    // Stored inside config.refreshPolicy rather than a new column since DashboardWidget.config
    // is already the established free-form settings bag for this table.
    const [autoRefreshMinutes, setAutoRefreshMinutes] = useState('');
    // A part of a saved report (put here by an AI app): what it shows is changed in the report itself.
    const savedPart: { kind: string; title: string } | null = widget?.config?.savedReportId ? widget.config.part ?? null : null;
    // Dashboard sharing (gap checklist Module 17, item 3). Viewing only -- edit/delete stay
    // restricted to the widget's creator regardless of visibility.
    const [visibility, setVisibility] = useState<'PRIVATE' | 'TEAM' | 'TENANT'>('PRIVATE');
    const [sharedWithTeamId, setSharedWithTeamId] = useState('');
    const [teams, setTeams] = useState<Array<{ id: string; name: string }>>([]);
    // Gap checklist Module 17's chart-library expansion, "pivot table" sub-item -- reuses an
    // existing Metric (its own groupBy becomes the pivot's row dimension) plus one column
    // dimension picked here, rather than a second query-definition UI.
    const [pivotMetricId, setPivotMetricId] = useState('');
    const [pivotColumnObject, setPivotColumnObject] = useState('lead');
    const [pivotColumnField, setPivotColumnField] = useState('');
    const [pivotMetrics, setPivotMetrics] = useState<any[]>([]);
    const [pivotCatalog, setPivotCatalog] = useState<Record<string, string[]>>({});

    useEffect(() => {
        if (!open || teams.length > 0) return;
        apiFetch<Array<{ id: string; name: string }>>('/teams')
            .then((result) => setTeams(Array.isArray(result) ? result : []))
            .catch(() => undefined);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    useEffect(() => {
        if (!open || availableAppReports.length > 0) return;
        apiFetch<typeof availableAppReports>('/marketplace/available-reports')
            .then((result) => setAvailableAppReports(Array.isArray(result) ? result : []))
            .catch(() => undefined);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    useEffect(() => {
        if (!open || type !== 'PIVOT') return;
        if (canViewMetrics(user)) apiFetch<any[]>('/metrics')
            .then((result) => setPivotMetrics(Array.isArray(result) ? result.filter((metric) => metric.groupBy) : []))
            .catch(() => undefined);
        apiFetch<{ objects: Record<string, string[]> }>('/reports/query')
            .then((result) => setPivotCatalog(result.objects ?? {}))
            .catch(() => undefined);
    }, [open, type]);

    useEffect(() => {
        if (!open) return;
        const config = widget?.config ?? {};
        const isReportBacked = Boolean(config.reportKey);
        const isAppReportBacked = Boolean(config.appReportKey);
        setTitle(widget?.title ?? '');
        setType(widget?.type ?? 'STAT');
        setSource(isAppReportBacked ? 'app_report' : isReportBacked ? 'report' : 'module');
        setModule(String(config.module ?? DATA_MODULE_OPTIONS.find((option) => datasetStatus(user, option.dataset) === 'open')?.value ?? 'LEADS'));
        setModuleGroupBy(String(config.groupBy ?? 'status'));
        const nextReportKey = String(config.reportKey ?? REPORT_WIDGET_OPTIONS[0].value);
        const nextReport = REPORT_WIDGET_OPTIONS.find((option) => option.value === nextReportKey) ?? REPORT_WIDGET_OPTIONS[0];
        setReportKey(nextReport.value);
        setReportMetric(String(config.metric ?? nextReport.metrics[0].value));
        setAppReportSelection(config.appReportAppId && config.appReportKey ? `${config.appReportAppId}::${config.appReportKey}` : '');
        setAppReportMetric(String(config.metric ?? '__count__'));
        setAppReportGroupField(String(config.groupField ?? ''));
        setAppReportValueField(String(config.valueField ?? ''));
        setAutoRefreshMinutes(config.refreshPolicy?.autoRefreshMinutes ? String(config.refreshPolicy.autoRefreshMinutes) : '');
        setVisibility(widget?.visibility ?? 'PRIVATE');
        setSharedWithTeamId(widget?.sharedWithTeamId ?? '');
        setPivotMetricId(String(config.pivot?.metricId ?? ''));
        setPivotColumnObject(String(config.pivot?.columnGroupBy?.object ?? 'lead'));
        setPivotColumnField(String(config.pivot?.columnGroupBy?.field ?? ''));
    }, [open, widget]);

    useEffect(() => {
        if (source !== 'report') return;
        if (!selectedReport.types.includes(type)) setType(selectedReport.types[0]);
        if (!selectedReport.metrics.some((metric) => metric.value === reportMetric)) {
            setReportMetric(selectedReport.metrics[0].value);
        }
    }, [reportMetric, selectedReport, source, type]);

    useEffect(() => {
        if (source !== 'app_report') return;
        if (!APP_REPORT_WIDGET_TYPES.includes(type)) setType(APP_REPORT_WIDGET_TYPES[0]);
        if (!appReportSelection && availableAppReports.length > 0) {
            setAppReportSelection(`${availableAppReports[0].appId}::${availableAppReports[0].key}`);
        }
    }, [source, type, appReportSelection, availableAppReports]);

    useEffect(() => {
        if (source !== 'app_report' || !selectedAppReport) return;
        setAppReportGroupField((current) => current || selectedAppReport.columnSchema[0]?.key || '');
        setAppReportValueField((current) => current || selectedAppReport.columnSchema[1]?.key || selectedAppReport.columnSchema[0]?.key || '');
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [source, selectedAppReport]);

    const handleSave = async () => {
        // NBA and SANKEY are neither module- nor report-backed in any configurable sense -- NBA
        // is always "my own pending recommendations," and SANKEY is always the opportunity
        // pipeline's own lead-source-to-stage flow. PIVOT references a Metric directly instead
        // of the module/report source picker.
        const config: Record<string, any> = savedPart
            ? { savedReportId: widget?.config.savedReportId, part: savedPart, followsDates: widget?.config.followsDates }
            : type === 'NBA' || type === 'SANKEY'
            ? {}
            : type === 'PIVOT'
                ? { pivot: { metricId: pivotMetricId, columnGroupBy: { object: pivotColumnObject, field: pivotColumnField } } }
                : source === 'report'
                    ? { reportKey, metric: reportMetric }
                    : source === 'app_report'
                        ? { appReportAppId: selectedAppReport?.appId ?? '', appReportKey: selectedAppReport?.key ?? '', metric: appReportMetric }
                        : { module, metric: 'COUNT' };
        if (!savedPart && source === 'module' && type === 'TREND') {
            config.groupBy = 'createdAt';
        }
        if (!savedPart && source === 'module' && type === 'BAR' && module === 'LEADS') {
            config.groupBy = moduleGroupBy;
        }
        if (source === 'app_report' && type === 'BAR') {
            config.groupField = appReportGroupField;
            config.valueField = appReportValueField;
        }
        const parsedAutoRefresh = Number(autoRefreshMinutes);
        if (autoRefreshMinutes.trim() && Number.isFinite(parsedAutoRefresh) && parsedAutoRefresh >= 1) {
            config.refreshPolicy = { autoRefreshMinutes: Math.round(parsedAutoRefresh) };
        }

        // Gap checklist Module 17, item 4 (true 2D grid). Previously this unconditionally reset
        // `layout` on every save, including edits -- harmless when layout was purely a CSS
        // half/full-width toggle, but with react-grid-layout now controlling real pixel
        // position/size, that would snap a widget back to a default spot every time its title
        // or config was edited. Layout is now only set on create; drag/resize handle it after
        // that. New widgets are placed below whatever's already on the active tab, not stacked
        // at (0,0) on top of each other.
        const isChartType = type === 'TREND' || type === 'BAR' || type === 'FUNNEL' || type === 'AREA' || type === 'PIE' || type === 'STACKED_BAR' || type === 'HEATMAP' || type === 'TABLE' || type === 'SANKEY' || type === 'PIVOT';
        const nextY = (existingWidgets ?? []).reduce((max, item) => Math.max(max, (item.layout?.y ?? 0) + (item.layout?.h ?? 3)), 0);
        const createLayout = { x: 0, y: nextY, w: isChartType ? 8 : 4, h: minWidgetRows(type) };

        try {
            await apiFetch(widget ? `/dashboard-widgets/${widget.id}` : '/dashboard-widgets', {
                method: widget ? 'PATCH' : 'POST',
                body: JSON.stringify({
                    title,
                    type,
                    config,
                    ...(widget ? {} : { layout: createLayout, tabId: defaultTabId ?? null }),
                    visibility,
                    sharedWithTeamId: visibility === 'TEAM' ? sharedWithTeamId || null : null,
                })
            });
            onAdded();
            onClose();
            toast.success(widget ? 'Widget updated' : 'Widget added');
        } catch (err) {
            console.error("The widget couldn't be saved", err);
            toast.error((err as Error)?.message || "The widget couldn't be saved");
        }
    };

    return (
        <StandardDialog
            open={open}
            onClose={onClose}
            title={widget ? "Edit widget" : "Add widget"}
            maxWidth="sm"
            actions={
                <>
                    <Button variant="outline" onClick={onClose}>Cancel</Button>
                    <Button onClick={handleSave} disabled={!title.trim()}>{widget ? "Save changes" : "Add widget"}</Button>
                </>
            }
        >
            <div className="flex flex-col gap-4 pt-1">
                <div className="flex flex-col gap-1.5">
                    <Label htmlFor="widget-title">Title</Label>
                    <Input
                        id="widget-title"
                        value={title}
                        onChange={e => setTitle(e.target.value)}
                    />
                </div>

                {savedPart ? <p className="text-sm text-muted-foreground">Shows &ldquo;{savedPart.title}&rdquo; from a <Link className="text-primary underline-offset-4 hover:underline" href={`/dashboard/reports/custom/${widget?.config.savedReportId}`}>saved report</Link>.</p> : <div className="grid gap-4 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                        <Label htmlFor="dashboard-field-1">Data</Label>
                        <Select value={source} onValueChange={(value) => setSource(value as 'module' | 'report' | 'app_report')}>
                            <SelectTrigger id="dashboard-field-1" className="w-full">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="module">Records</SelectItem>
                                <SelectItem value="report">Standard report</SelectItem>
                                <SelectItem value="app_report">App report</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="flex flex-col gap-1.5">
                        <Label htmlFor="dashboard-field-2">Show as</Label>
                        <Select value={type} onValueChange={setType}>
                            <SelectTrigger id="dashboard-field-2" className="w-full">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {(source === 'report'
                                    ? WIDGET_TYPE_OPTIONS.filter((option) => selectedReport.types.includes(option.value))
                                    : source === 'app_report'
                                        ? WIDGET_TYPE_OPTIONS.filter((option) => APP_REPORT_WIDGET_TYPES.includes(option.value))
                                        : recordTypes
                                ).map((option) => (
                                    <SelectItem key={option.value} value={option.value}>
                                        {option.label}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                </div>}

                <div className="flex flex-col gap-1.5">
                    <Label htmlFor="widget-auto-refresh">Refresh every (minutes)</Label>
                    <Input
                        id="widget-auto-refresh"
                        type="number"
                        min={1}
                        placeholder="Off"
                        value={autoRefreshMinutes}
                        onChange={(e) => setAutoRefreshMinutes(e.target.value)}
                    />
                    <p className="text-xs text-muted-foreground">Leave empty to refresh only when the page opens.</p>
                </div>

                <div className="flex flex-col gap-1.5">
                    <Label htmlFor="dashboard-field-3">Sharing</Label>
                    <Select value={visibility} onValueChange={(value) => setVisibility(value as 'PRIVATE' | 'TEAM' | 'TENANT')}>
                        <SelectTrigger id="dashboard-field-3" className="w-full">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="PRIVATE">Only me</SelectItem>
                            <SelectItem value="TEAM">My team</SelectItem>
                            <SelectItem value="TENANT">Everyone in this workspace</SelectItem>
                        </SelectContent>
                    </Select>
                    {visibility === 'TEAM' ? (
                        <Select value={sharedWithTeamId} onValueChange={setSharedWithTeamId}>
                            <SelectTrigger aria-label="Team" className="w-full">
                                <SelectValue placeholder="Choose a team" />
                            </SelectTrigger>
                            <SelectContent>
                                {teams.map((team) => (
                                    <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    ) : null}
                    <p className="text-xs text-muted-foreground">
                        {visibility === 'PRIVATE' ? "Only you can see it." : visibility === 'TEAM' ? "The team you choose can see it. Only you can change or delete it." : "Everyone in this workspace can see it. Only you can change or delete it."}
                    </p>
                </div>

                {type === 'NBA' ? (
                    <p className="text-xs text-muted-foreground">
                        Shows the actions suggested to you for leads and opportunities.
                    </p>
                ) : type === 'SANKEY' ? (
                    <p className="text-xs text-muted-foreground">
                        Shows which stage the opportunities from each lead source are at.
                    </p>
                ) : type === 'PIVOT' ? (
                    <div className="grid gap-4 sm:grid-cols-2">
                        <div className="flex flex-col gap-1.5">
                            <Label htmlFor="dashboard-field-4">Metric, for the rows</Label>
                            <Select value={pivotMetricId} onValueChange={setPivotMetricId}>
                                <SelectTrigger id="dashboard-field-4" className="w-full"><SelectValue placeholder="Choose a metric" /></SelectTrigger>
                                <SelectContent>
                                    {pivotMetrics.map((metric) => <SelectItem key={metric.id} value={metric.id}>{metric.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                            {!pivotMetrics.length ? (
                                <p className="text-xs text-muted-foreground">You need a metric with a “Group by” first. Create one in Reports › Metrics.</p>
                            ) : null}
                        </div>
                        <div className="flex flex-col gap-1.5">
                            <Label htmlFor="dashboard-field-5">Columns</Label>
                            <div className="grid gap-1.5 sm:grid-cols-2">
                                <Select
                                    value={pivotColumnObject}
                                    onValueChange={(object) => { setPivotColumnObject(object); setPivotColumnField((pivotCatalog[object] ?? [])[0] ?? ''); }}
                                >
                                    <SelectTrigger id="dashboard-field-5" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        {Object.keys(pivotCatalog).map((object) => <SelectItem key={object} value={object}>{OBJECT_LABELS[object] ?? plainLabel(object)}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                                <Select value={pivotColumnField} onValueChange={setPivotColumnField}>
                                    <SelectTrigger aria-label="Column field" className="w-full"><SelectValue placeholder="Field" /></SelectTrigger>
                                    <SelectContent>
                                        {(pivotCatalog[pivotColumnObject] ?? []).map((field) => <SelectItem key={field} value={field}>{formatFieldLabel(field)}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                    </div>
                ) : source === 'module' ? (
                    <>
                        <div className="flex flex-col gap-1.5">
                            <Label htmlFor="dashboard-field-6">Records</Label>
                            <Select value={module} onValueChange={setModule}>
                                <SelectTrigger id="dashboard-field-6" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {moduleOptions.map((option) => (
                                        <SelectItem key={option.value} value={option.value}>
                                            {option.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        {type === 'BAR' && module === 'LEADS' ? (
                            <div className="flex flex-col gap-1.5">
                                <Label htmlFor="dashboard-field-7">Group leads by</Label>
                                <Select value={moduleGroupBy} onValueChange={setModuleGroupBy}>
                                    <SelectTrigger id="dashboard-field-7" className="w-full">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="status">Status</SelectItem>
                                        <SelectItem value="source">Source</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        ) : null}
                    </>
                ) : source === 'app_report' ? (
                    <div className="grid gap-4 sm:grid-cols-2">
                        <div className="flex flex-col gap-1.5 sm:col-span-2">
                            <Label htmlFor="dashboard-field-8">App report</Label>
                            <Select value={appReportSelection} onValueChange={setAppReportSelection}>
                                <SelectTrigger id="dashboard-field-8" className="w-full">
                                    <SelectValue placeholder="Choose a report" />
                                </SelectTrigger>
                                <SelectContent>
                                    {availableAppReports.map((option) => (
                                        <SelectItem key={option.id} value={`${option.appId}::${option.key}`}>
                                            {option.appName}: {option.name}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            {!availableAppReports.length ? (
                                <p className="text-xs text-muted-foreground">No app reports yet. Install an app that shares reports first.</p>
                            ) : null}
                        </div>
                        {type === 'STAT' ? (
                            <div className="flex flex-col gap-1.5">
                                <Label htmlFor="dashboard-field-9">Measure</Label>
                                <Select value={appReportMetric} onValueChange={setAppReportMetric}>
                                    <SelectTrigger id="dashboard-field-9" className="w-full">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="__count__">Number of rows</SelectItem>
                                        {(selectedAppReport?.columnSchema ?? []).map((column) => (
                                            <SelectItem key={column.key} value={column.key}>Total {column.label}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        ) : null}
                        {type === 'BAR' ? (
                            <>
                                <div className="flex flex-col gap-1.5">
                                    <Label htmlFor="dashboard-field-10">Group by</Label>
                                    <Select value={appReportGroupField} onValueChange={setAppReportGroupField}>
                                        <SelectTrigger id="dashboard-field-10" className="w-full">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {(selectedAppReport?.columnSchema ?? []).map((column) => (
                                                <SelectItem key={column.key} value={column.key}>{column.label}</SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="flex flex-col gap-1.5">
                                    <Label htmlFor="dashboard-field-11">Value</Label>
                                    <Select value={appReportValueField} onValueChange={setAppReportValueField}>
                                        <SelectTrigger id="dashboard-field-11" className="w-full">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {(selectedAppReport?.columnSchema ?? []).map((column) => (
                                                <SelectItem key={column.key} value={column.key}>{column.label}</SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                            </>
                        ) : null}
                        {type === 'TABLE' ? (
                            <p className="text-xs text-muted-foreground sm:col-span-2">Shows the rows of this report.</p>
                        ) : null}
                    </div>
                ) : (
                    <div className="grid gap-4 sm:grid-cols-2">
                        <div className="flex flex-col gap-1.5">
                            <Label htmlFor="dashboard-field-12">Report</Label>
                            <Select value={reportKey} onValueChange={setReportKey}>
                                <SelectTrigger id="dashboard-field-12" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {reportOptions.map((option) => (
                                        <SelectItem key={option.value} value={option.value}>
                                            {option.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="flex flex-col gap-1.5">
                            <Label htmlFor="dashboard-field-13">Measure</Label>
                            <Select value={reportMetric} onValueChange={setReportMetric}>
                                <SelectTrigger id="dashboard-field-13" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {selectedReport.metrics.map((metric) => (
                                        <SelectItem key={metric.value} value={metric.value}>
                                            {metric.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    </div>
                )}
            </div>
        </StandardDialog>
    );
}
