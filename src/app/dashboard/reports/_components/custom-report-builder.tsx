"use client";

import { useShortcutLabel } from "@/lib/keyboard-shortcuts";
import { useRouter } from "next/navigation";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { useEffect, useMemo, useState } from "react";
import { apiFetch } from "@/lib/api";
import { AI_TEXT_MAX_CHARACTERS } from "@/lib/ai-spend-words";
import { AiTextCount } from "@/components/ai/ai-text-count";
import { loadReportCatalog } from "@/lib/load-report-catalog";
import { fieldRefLabel } from "@/lib/report-fields";
import { operatorNeedsValue, reportFieldType } from "@/lib/report-value-options";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { useAuth } from "@/providers/auth-provider";
import { savedReportRights } from "@/lib/module-access";
import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { recordRecentView } from "@/lib/recent-records";
import { Play, Plus, Trash2, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { PlainSelect, ReportFilterRows, fieldOptions, objectOptions } from "./report-filter-rows";
import { OBJECTS_BY_ROOT, openRoots, ROOT_OPTIONS, ReportRoot, ReportVersionHistoryDialog } from "./report-shared";
import { mayExportReport } from "./custom-reports-section";
import { ReportRows, type ReportRowsResult } from "./report-rows";
import { useReportLists } from "./use-report-lists";

type ReportFieldSelection = { object: string; field: string; label?: string };

type ReportFilterSelection = { object: string; field: string; operator: string; value?: string | number | boolean | null };


// The query definition exactly as the builder saves it. Used both for what is sent and for
// telling whether the on-screen report still matches the saved one (export reads the saved one).
function normalizeReportDefinition(input: {
    root: ReportRoot;
    savedViewId: string | null;
    fields: ReportFieldSelection[];
    filters: ReportFilterSelection[];
    orderBy: { object: string; field: string; direction: "asc" | "desc" };
    limit: number;
    relatedRows: "ALL" | "LATEST";
}) {
    return {
        root: input.root,
        savedViewId: input.savedViewId,
        fields: input.fields,
        filters: input.filters.map((filter) => ({
            ...filter,
            value: operatorNeedsValue(filter.operator) ? filter.value ?? "" : null,
        })),
        orderBy: input.orderBy,
        limit: input.limit,
        // Left out when it is "ALL", so reports saved before this choice existed still match.
        ...(input.relatedRows === "LATEST" ? { relatedRows: input.relatedRows } : {}),
    };
}


// `reportId` (the /reports/custom/<id> page) loads that saved report; without it the builder
// starts a new one (/reports/new). Saving a new report moves to its own URL.
// Equal regardless of key order (the published definition comes back from jsonb).
function sameJson(a: unknown, b: unknown) {
    const stable = (value: unknown): string => Array.isArray(value)
        ? `[${value.map(stable).join(",")}]`
        : value && typeof value === "object"
            ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as any)[key])}`).join(",")}}`
            : JSON.stringify(value ?? null);
    return stable(a) === stable(b);
}


const rootLabel = (root: string) => ROOT_OPTIONS.find((option) => option.value === root)?.label ?? "Records";

// What Publish changes, compared with the published definition.
export function summarizeReportChanges(published: any, next: any): string[] {
    if (!published?.root) return [`First version: ${next.fields?.length ?? 0} column${next.fields?.length === 1 ? "" : "s"}`];
    const items: string[] = [];
    if (published.root !== next.root) items.push(`Records: ${rootLabel(published.root)} → ${rootLabel(next.root)}`);
    const key = (field: any) => `${field.object}.${field.field}`;
    const name = (field: any) => field.label || fieldRefLabel(field);
    const before = new Map((published.fields ?? []).map((field: any) => [key(field), field]));
    const after = new Map((next.fields ?? []).map((field: any) => [key(field), field]));
    const added = [...after.keys()].filter((id) => !before.has(id)).map((id) => name(after.get(id)));
    const removed = [...before.keys()].filter((id) => !after.has(id)).map((id) => name(before.get(id)));
    if (added.length) items.push(`Columns added: ${added.join(", ")}`);
    if (removed.length) items.push(`Columns removed: ${removed.join(", ")}`);
    const beforeCount = (published.fields ?? []).length;
    const afterCount = (next.fields ?? []).length;
    if (!added.length && !removed.length && beforeCount !== afterCount) items.push(`Columns: ${beforeCount} → ${afterCount}`);
    if (!sameJson(published.filters ?? [], next.filters ?? [])) items.push(`Filters: ${(published.filters ?? []).length} → ${(next.filters ?? []).length}`);
    if ((published.savedViewId ?? null) !== (next.savedViewId ?? null)) items.push("View changed");
    if ((published.relatedRows ?? "ALL") !== (next.relatedRows ?? "ALL")) items.push(next.relatedRows === "LATEST" ? "Related records: only the newest one" : "Related records: a row for each one");
    if (!sameJson(published.orderBy ?? null, next.orderBy ?? null)) items.push("Sort order changed");
    if ((published.limit ?? null) !== (next.limit ?? null)) items.push(`Most rows: ${published.limit ?? "—"} → ${next.limit ?? "—"}`);
    if (!items.length && !sameJson(published.fields, next.fields)) items.push("Column names or order changed");
    return items.length ? items : ["No changes from the published report"];
}


export function CustomReportBuilder({ selectedReport, reportId: routeReportId }: { selectedReport?: any; reportId?: string }) {
    const saveKeys = useShortcutLabel({ key: "s", meta: true });
    const router = useRouter();
    const confirm = useConfirm();
    const { user } = useAuth();
    const account = user as { isTenantAdmin?: boolean; isPlatformAdmin?: boolean; role?: { permissions?: any } | null } | null;
    const baseLists = useReportLists({ isAdmin: !!(account?.isTenantAdmin || account?.isPlatformAdmin || isTenantAdminPermissions(account?.role?.permissions)) });
    // A saved report opens on its rows; a new one on its settings.
    const [tab, setTab] = useState(routeReportId ? "preview" : "setup");
    const [catalog, setCatalog] = useState<Record<string, string[]>>({});
    const [loadingCatalog, setLoadingCatalog] = useState(true);
    const [catalogError, setCatalogError] = useState(false);
    const [editingReportId, setEditingReportId] = useState<string | null>(null);
    // The saved report this page was opened for (/reports/custom/<id>, or ?reportId=).
    const [routeReport, setRouteReport] = useState<any>(null);
    const [routeLoad, setRouteLoad] = useState<"loading" | "failed" | "missing" | "unsupported" | "done">(routeReportId ? "loading" : "done");
    const [routeRetryKey, setRouteRetryKey] = useState(0);
    const [name, setName] = useState("");
    // Who made the open report. Only they or an admin can change it; everyone else sees its rows.
    const [reportOwner, setReportOwner] = useState<string | null>(null);
    const rights = savedReportRights(user as any, { createdBy: reportOwner });
    const viewOnly = !!editingReportId && !rights.change;
    // Who can see the saved report (decided 2026-10-03): everyone in the workspace, or only its
    // owner (and admins).
    const [sharedWithEveryone, setSharedWithEveryone] = useState(true);
    // Save model (decision 29): the builder autosaves a draft; Publish makes it what runs.
    // `published` is the report's published definition (null before the first publish).
    const [reportState, setReportState] = useState<{ version: number; hasDraft: boolean; published: any | null }>({ version: 0, hasDraft: false, published: null });
    const [savedDraftKey, setSavedDraftKey] = useState<string | null>(null);
    const [saveError, setSaveError] = useState(false);
    const [publishOpen, setPublishOpen] = useState(false);
    const [publishNotes, setPublishNotes] = useState("");
    const [publishing, setPublishing] = useState(false);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [root, setRoot] = useState<ReportRoot>("lead");
    const [fields, setFields] = useState<ReportFieldSelection[]>([{ object: "lead", field: "name", label: "Lead" }]);
    const [filters, setFilters] = useState<ReportFilterSelection[]>([]);
    const [orderBy, setOrderBy] = useState({ object: "lead", field: "createdAt", direction: "desc" as "asc" | "desc" });
    const [limit, setLimit] = useState(100);
    const [relatedRows, setRelatedRows] = useState<"ALL" | "LATEST">("ALL");
    const [preview, setPreview] = useState<ReportRowsResult | null>(null);
    const [running, setRunning] = useState(false);
    const [previewError, setPreviewError] = useState<string | null>(null);
    const [previewClosed, setPreviewClosed] = useState(false);
    // The settings the shown rows came from; other settings load them again.
    const [previewKey, setPreviewKey] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [aiPrompt, setAiPrompt] = useState("");
    const aiPromptTooLong = aiPrompt.trim().length > AI_TEXT_MAX_CHARACTERS;
    const [aiGenerating, setAiGenerating] = useState(false);

    // Gap checklist Module 7, item 7: "natural-language report/view helper." Never auto-saves --
    // populates the same builder state a human editing the form would, and shows the same
    // preview, so the generated definition is fully reviewable/editable before Save.
    const runAiReportPrompt = async () => {
        if (!aiPrompt.trim() || aiPromptTooLong || aiGenerating) return;
        setAiGenerating(true);
        setPreview(null);
        try {
            const response = await apiFetch<{ definition: any; preview: any }>("/ai/nl-report", {
                method: "POST",
                body: JSON.stringify({ prompt: aiPrompt.trim() }),
            });
            const definition = response.definition;
            setRoot(definition.root);
            setFields(Array.isArray(definition.fields) ? definition.fields : []);
            setFilters(Array.isArray(definition.filters) ? definition.filters : []);
            setOrderBy(definition.orderBy ?? { object: definition.fields[0].object, field: definition.fields[0].field, direction: "asc" });
            setLimit(definition.limit ?? 200);
            setRelatedRows("ALL");
            setSavedViewId("__all__");
            setTab("preview");
            toast.success("Check the report, then save it");
        } catch (error: any) {
            toast.error(error.message || "The report couldn't be built from that");
        } finally {
            setAiGenerating(false);
        }
    };
    const [savedViews, setSavedViews] = useState<any[]>([]);
    const [savedViewId, setSavedViewId] = useState("__all__");

    const fetchCatalog = () => {
        setLoadingCatalog(true);
        setCatalogError(false);
        loadReportCatalog().then(setCatalog)
            .catch(() => setCatalogError(true))
            .finally(() => setLoadingCatalog(false));
    };
    useEffect(() => {
        fetchCatalog();
        apiFetch<any[]>("/saved-views?module=ALL").then((data) => setSavedViews(Array.isArray(data) ? data : [])).catch(() => setSavedViews([]));
    }, []);

    useEffect(() => {
        const loadReport = (event: Event) => {
            const report = (event as CustomEvent<any>).detail;
            // The draft when there is one; otherwise what's published. Someone who can't change the
            // report sees what's published.
            const showPublished = Number(report?.currentVersion ?? 0) > 0 && !savedReportRights(user as any, report).change;
            const queryDefinition = (showPublished ? report?.config : report?.draft?.config ?? report?.config)?.queryDefinition;
            if (!queryDefinition?.root || !Array.isArray(queryDefinition.fields)) return;
            const loaded = {
                root: queryDefinition.root as ReportRoot,
                savedViewId: queryDefinition.savedViewId || null,
                fields: queryDefinition.fields as ReportFieldSelection[],
                filters: (queryDefinition.filters ?? []) as ReportFilterSelection[],
                orderBy: queryDefinition.orderBy ?? { object: queryDefinition.root, field: queryDefinition.fields[0]?.field ?? "id", direction: "desc" as const },
                limit: queryDefinition.limit ?? 100,
                relatedRows: queryDefinition.relatedRows === "LATEST" ? "LATEST" as const : "ALL" as const,
            };
            setEditingReportId(report.id);
            setReportOwner(report.createdBy ?? null);
            recordRecentView("report", report.id, report.name ?? "Saved report");
            setName(report.name ?? "Saved report");
            setSharedWithEveryone(report.isPublic !== false);
            setRoot(loaded.root);
            setFields(loaded.fields);
            setFilters(loaded.filters);
            setOrderBy(loaded.orderBy);
            setSavedViewId(loaded.savedViewId || "__all__");
            setLimit(loaded.limit);
            setRelatedRows(loaded.relatedRows);
            setSavedDraftKey(JSON.stringify({ definition: normalizeReportDefinition(loaded), name: (report.name ?? "Saved report").trim(), shared: report.isPublic !== false }));
            setReportState({ version: Number(report.currentVersion ?? 0), hasDraft: !!report.draft, published: report.config?.queryDefinition ?? null });
            setPreview(null);
        };
        const report = selectedReport ?? routeReport;
        if (report) loadReport(new CustomEvent("custom-report-edit", { detail: report }));
        // After Discard or Restore as draft, the builder reloads the report.
        window.addEventListener("custom-report-reload", loadReport);
        return () => window.removeEventListener("custom-report-reload", loadReport);
    }, [selectedReport, routeReport, user]);

    // Deep-link support (/reports/custom/<id>, or ?reportId= from the global search
    // "Recent"/"Favorites" sections). Since the Reports split (decision 30) nothing listened for
    // the old "custom-report-edit" window event any more, so a saved report's own page opened an
    // empty new-report builder; the report found here now loads straight into the builder.
    useEffect(() => {
        const reportId = routeReportId ?? new URLSearchParams(window.location.search).get("reportId");
        if (!reportId) return;
        let active = true;
        apiFetch<any[]>("/reports/custom")
            .then((data) => {
                if (!active) return;
                const report = Array.isArray(data) ? data.find((item) => item.id === reportId) : null;
                if (!report) {
                    setRouteLoad(routeReportId ? "missing" : "done");
                } else if (!(report.draft?.config ?? report.config)?.queryDefinition?.root || !Array.isArray((report.draft?.config ?? report.config)?.queryDefinition?.fields)) {
                    setRouteLoad(routeReportId ? "unsupported" : "done");
                } else {
                    setRouteReport(report);
                    setRouteLoad("done");
                }
            })
            .catch(() => {
                if (active) setRouteLoad(routeReportId ? "failed" : "done");
            });
        return () => {
            active = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [routeRetryKey]);

    const availableObjects = useMemo(() => OBJECTS_BY_ROOT[root].filter((object) => catalog[object]?.length), [catalog, root]);
    const getFieldsForObject = (object: string) => {
        const fields = (catalog[object] ?? []).filter((field) => field !== "id" && !field.endsWith("Id"));
        return fields.length ? fields : (catalog[object] ?? []).filter((field) => field !== "id");
    };
    const defaultFieldForObject = (object: string) => {
        const fields = getFieldsForObject(object);
        return fields.includes("applicationNumber")
            ? "applicationNumber"
            : fields.includes("name")
            ? "name"
            : fields.includes("title")
                ? "title"
                : fields.includes("createdAt")
                    ? "createdAt"
                    : fields[0] ?? "createdAt";
    };
    const reportFieldOptions = (object: string) => getFieldsForObject(object);
    const leadStatuses = useLeadStatusOptions(filters);
    const lists = useMemo(() => ({ ...baseLists, leadStatuses }), [baseLists, leadStatuses]);
    // "Created by" is stored as an id, so it can be filtered on but not shown as a column.
    const columnFields = (object: string) => getFieldsForObject(object).filter((field) => field !== "createdBy");
    const definition = normalizeReportDefinition({
        root,
        savedViewId: savedViewId === "__all__" ? null : savedViewId,
        fields,
        filters,
        orderBy,
        limit,
        relatedRows,
    });

    const changeRoot = (nextRoot: ReportRoot) => {
        setRoot(nextRoot);
        const firstField = defaultFieldForObject(nextRoot);
        setFields([{ object: nextRoot, field: firstField, label: fieldRefLabel({ object: nextRoot, field: firstField }) }]);
        setFilters([]);
        setSavedViewId("__all__");
        setOrderBy({ object: nextRoot, field: reportFieldOptions(nextRoot).includes("createdAt") ? "createdAt" : firstField, direction: "desc" });
    };

    const updateField = (index: number, patch: Partial<ReportFieldSelection>) => {
        setFields((current) => current.map((field, fieldIndex) => fieldIndex === index ? { ...field, ...patch } : field));
    };

    const addField = () => {
        const object = availableObjects[0] ?? root;
        const field = defaultFieldForObject(object);
        setFields((current) => [...current, { object, field, label: fieldRefLabel({ object, field }) }]);
    };

    // Someone who can only view the report isn't sent its filters, so the server runs the saved one for them.
    const request = JSON.stringify(viewOnly ? { reportId: editingReportId } : definition);
    const runPreview = async () => {
        setTab("preview");
        setPreviewKey(request);
        setRunning(true);
        setPreviewError(null);
        setPreviewClosed(false);
        try {
            const result = await apiFetch<ReportRowsResult>("/reports/query", { method: "POST", body: request });
            setPreview(result);
        } catch (error: any) {
            setPreviewError(error?.message || "The rows could not be loaded.");
            setPreviewClosed(error?.status === 403);
        } finally {
            setRunning(false);
        }
    };

    // The rows are up to date whenever they are on screen.
    const readyToRun = tab === "preview" && !loadingCatalog && routeLoad === "done" && (!routeReportId || !!editingReportId) && fields.length > 0;
    useEffect(() => {
        if (readyToRun && !running && request !== previewKey) void runPreview();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [readyToRun, running, request, previewKey]);

    const draftKey = JSON.stringify({ definition, name: name.trim(), shared: sharedWithEveryone });
    const hasUnsavedDraft = savedDraftKey !== null && savedDraftKey !== draftKey;

    // Saves the draft (creating the report on its first save); `quiet` for autosave.
    const saveDraft = async (quiet = false) => {
        if (saving || viewOnly || !name.trim() || fields.length === 0) return false;
        setSaving(true);
        const savingKey = draftKey;
        try {
            const saved = await apiFetch<any>(editingReportId ? `/reports/custom/${editingReportId}` : "/reports/custom", {
                method: editingReportId ? "PATCH" : "POST",
                body: JSON.stringify({
                    name,
                    module: root.toUpperCase(),
                    chartType: "TABLE",
                    isPublic: sharedWithEveryone,
                    config: { queryDefinition: definition },
                    draft: true,
                }),
            });
            window.dispatchEvent(new Event("custom-report-saved"));
            setSavedDraftKey(savingKey);
            setSaveError(false);
            if (saved) setReportState((current) => ({ version: Number(saved.currentVersion ?? current.version), hasDraft: !!saved.draft, published: saved.config?.queryDefinition ?? current.published }));
            if (!quiet) toast.success(editingReportId ? "Draft saved" : `“${name}” saved as a draft`);
            if (!editingReportId && saved?.id) {
                setEditingReportId(saved.id);
                setReportOwner(saved.createdBy ?? (user as { id?: string } | null)?.id ?? null);
                router.replace(`/dashboard/reports/custom/${saved.id}`);
            }
            return true;
        } catch (error: any) {
            setSaveError(true);
            if (!quiet) toast.error(error.message || "The draft couldn't be saved");
            return false;
        } finally {
            setSaving(false);
        }
    };
    const saveReport = () => saveDraft(false);

    // Autosave: a moment after the last change to a saved report.
    useEffect(() => {
        if (!editingReportId || viewOnly || !hasUnsavedDraft || saving) return;
        const timer = window.setTimeout(() => { saveDraft(true); }, 1500);
        return () => window.clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [draftKey, editingReportId, viewOnly, hasUnsavedDraft, saving]);

    // ⌘S / Ctrl+S saves the draft now.
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                event.preventDefault();
                saveDraft(false);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    });

    const publishChanges = summarizeReportChanges(reportState.published, definition);
    const canPublish = !!editingReportId && fields.length > 0 && (reportState.version === 0 || reportState.hasDraft || hasUnsavedDraft);
    const openPublish = async () => {
        if (hasUnsavedDraft && !(await saveDraft(true))) return;
        setPublishNotes("");
        setPublishOpen(true);
    };
    const publish = async () => {
        if (!editingReportId) return;
        setPublishing(true);
        try {
            const result = await apiFetch<any>(`/reports/custom/${editingReportId}/versions`, { method: "POST", body: JSON.stringify({ publishNotes: publishNotes || null }) });
            setReportState({ version: Number(result.currentVersion ?? 0), hasDraft: false, published: result.config?.queryDefinition ?? null });
            setPublishOpen(false);
            window.dispatchEvent(new Event("custom-report-saved"));
            toast.success(`Published version ${result.currentVersion}`, { description: "Exports, schedules and dashboards use it now." });
        } catch (error: any) {
            toast.error(error?.message || "The report couldn't be published");
        } finally {
            setPublishing(false);
        }
    };
    const loadIntoBuilder = (report: any) => {
        if (report) window.dispatchEvent(new CustomEvent("custom-report-reload", { detail: report }));
    };
    const discardDraft = async () => {
        if (!editingReportId) return;
        const ok = await confirm({ title: "Discard unpublished changes?", description: `The builder goes back to version ${reportState.version}, which is what runs now.`, confirmLabel: "Discard changes", destructive: true });
        if (!ok) return;
        try {
            loadIntoBuilder(await apiFetch<any>(`/reports/custom/${editingReportId}/draft`, { method: "DELETE" }));
            toast.success("Changes discarded");
        } catch (error: any) {
            toast.error(error?.message || "The changes couldn't be discarded");
        }
    };
    const reloadAfterRestore = async () => {
        const data = await apiFetch<any[]>("/reports/custom").catch(() => []);
        loadIntoBuilder(Array.isArray(data) ? data.find((item) => item.id === editingReportId) : null);
    };
    const saveStatus = viewOnly ? "View only"
        : saving ? "Saving…"
        : hasUnsavedDraft ? (editingReportId ? "Unsaved changes" : "Not saved yet")
        : saveError ? `Couldn't save · ${saveKeys} to retry`
        : !editingReportId ? "New report"
        : reportState.version === 0 ? "Draft · not published yet"
        : reportState.hasDraft ? `Draft saved · version ${reportState.version} is live`
        : `Version ${reportState.version} is live`;

    const backHref = routeReportId ? "/dashboard/reports?tab=saved" : "/dashboard/reports";
    const heading = (title: string) => <PageHeader title={title} backHref={backHref} backLabel={routeReportId ? "Saved reports" : "Reports"} />;
    const pageTitle = routeReportId ? "Saved report" : "New report";
    if (catalogError) return <>{heading(pageTitle)}<ErrorState description="Report fields could not be loaded." onRetry={fetchCatalog} /></>;
    if (routeLoad === "failed") return <>{heading(pageTitle)}<ErrorState description="This report couldn't be loaded." onRetry={() => { setRouteLoad("loading"); setRouteRetryKey((key) => key + 1); }} /></>;
    if (routeLoad === "missing") return <>{heading(pageTitle)}<ErrorState title="Report not found" description="It may have been deleted, or its owner may have stopped sharing it." /></>;
    if (routeLoad === "unsupported") return <>{heading(pageTitle)}<ErrorState title="This report can't be opened here" description="It was made in an older version. Export it from Saved reports." /></>;
    if (!editingReportId && routeLoad === "done" && !routeReportId && user && !rights.create) return <>{heading(pageTitle)}<ErrorState kind="permission" /></>;
    if (loadingCatalog || routeLoad === "loading") return <>{heading(pageTitle)}<Skeleton className="h-[360px] rounded-xl" /></>;

    const missing = !name.trim() ? "Give the report a name to save it." : fields.length === 0 ? "Add at least one column." : null;
    const live = !!editingReportId && reportState.version > 0;
    const views = savedViews.filter((view) => view.tabs?.some((item: any) => smartViewModuleForReportRoot(root) === item.module));

    return (
        <div className="min-w-0">
            <PageHeader
                title={editingReportId ? name.trim() || "Saved report" : "New report"}
                backHref={backHref}
                backLabel={routeReportId ? "Saved reports" : "Reports"}
                meta={<span role="status" aria-live="polite">{saveStatus}</span>}
                primaryAction={viewOnly ? undefined : editingReportId
                    ? <Button onClick={openPublish} disabled={!canPublish || publishing}>Publish</Button>
                    : <Button onClick={saveReport} disabled={saving || !!missing}>{saving ? "Saving…" : "Save draft"}</Button>}
                secondaryActions={<>
                    {!viewOnly && editingReportId && (hasUnsavedDraft || saveError) ? <Button variant="outline" onClick={saveReport} disabled={saving || !!missing}>{saving ? "Saving…" : "Save draft"}</Button> : null}
                    {/* The same governed export as the Saved reports list (export rules, approval, audit,
                        rate limit). It exports the published version. */}
                    {live && !previewClosed && mayExportReport(user, { config: { queryDefinition: reportState.published } }) ? <QueueExportButton moduleName="REPORTS" filters={{ reportKind: "CUSTOM", customReportId: editingReportId }} label={reportState.hasDraft || hasUnsavedDraft ? "Export published version" : "Export"} /> : null}
                </>}
                menuItems={[
                    ...(live && !viewOnly ? [{ label: "Version history", onSelect: () => setHistoryOpen(true) }] : []),
                    ...(rights.remove && live && reportState.hasDraft ? [{ label: "Discard unpublished changes", onSelect: () => { void discardDraft(); }, destructive: true }] : []),
                    ...(editingReportId && rights.create ? [{ label: "New report", onSelect: () => router.push("/dashboard/reports/new") }] : []),
                ]}
            />
            <StandardDialog
                open={publishOpen}
                onClose={() => setPublishOpen(false)}
                title={reportState.version === 0 ? `Publish ${name}?` : `Publish version ${reportState.version + 1}?`}
                subtitle="Exports, schedules and dashboards use the published version."
                maxWidth="sm"
                actions={<>
                    <Button variant="ghost" onClick={() => setPublishOpen(false)}>Cancel</Button>
                    <Button onClick={publish} isLoading={publishing} disabled={publishing}>Publish</Button>
                </>}
            >
                <div className="space-y-3">
                    <ul className="list-disc space-y-1 pl-5 text-sm">
                        {publishChanges.map((item) => <li key={item}>{item}</li>)}
                    </ul>
                    <div className="space-y-1.5">
                        <Label htmlFor="report-publish-notes">Notes (optional)</Label>
                        <Input id="report-publish-notes" value={publishNotes} onChange={(event) => setPublishNotes(event.target.value)} placeholder="What changed and why" />
                    </div>
                </div>
            </StandardDialog>
            <ReportVersionHistoryDialog reportId={historyOpen ? editingReportId : null} onClose={() => setHistoryOpen(false)} onRestored={reloadAfterRestore} />

            <Tabs value={tab} onValueChange={setTab} className="space-y-3">
                {viewOnly ? null : (
                    <TabsList aria-label="Parts of the report">
                        <TabsTrigger value="setup">Records</TabsTrigger>
                        <TabsTrigger value="columns">Columns</TabsTrigger>
                        <TabsTrigger value="filters">Filters and order</TabsTrigger>
                        <TabsTrigger value="preview">Rows</TabsTrigger>
                    </TabsList>
                )}

                <TabsContent value="setup" className="space-y-4">
                    <Card className="rounded-xl"><CardContent className="grid min-w-0 gap-4 p-4 @min-[600px]/reports:grid-cols-2">
                        <div className="min-w-0 space-y-1.5 @min-[600px]/reports:col-span-2">
                            <Label htmlFor="report-name">Report name<span aria-hidden className="text-destructive"> *</span></Label>
                            <Input id="report-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="New website leads" aria-required />
                        </div>
                        <SelectField id="report-root" label="Records" help="One row for each. You can add columns from related records." value={root} onValueChange={(value) => changeRoot(value as ReportRoot)}>
                            {openRoots(ROOT_OPTIONS, catalog, root).map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                        </SelectField>
                        <SelectField id="report-view" label="From" value={savedViewId} onValueChange={setSavedViewId}>
                            <SelectItem value="__all__">All records you can see</SelectItem>
                            {views.map((view) => <SelectItem key={view.id} value={view.id}>View: {view.name}</SelectItem>)}
                        </SelectField>
                        <SelectField id="report-related" label="When a record has several related records" help="For example, a lead with three calls." value={relatedRows} onValueChange={(value) => setRelatedRows(value === "LATEST" ? "LATEST" : "ALL")}>
                            <SelectItem value="ALL">A row for each of them</SelectItem>
                            <SelectItem value="LATEST">One row, with the newest of them</SelectItem>
                        </SelectField>
                        <SelectField id="report-sharing" label="Who can see it" value={sharedWithEveryone ? "everyone" : "owner"} onValueChange={(value) => setSharedWithEveryone(value === "everyone")}>
                            <SelectItem value="everyone">Everyone in this workspace</SelectItem>
                            <SelectItem value="owner">Only me and admins</SelectItem>
                        </SelectField>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="report-limit">Most rows to show</Label>
                            <Input id="report-limit" type="number" min={1} max={1000} value={limit} onChange={(event) => setLimit(Number(event.target.value))} aria-describedby="report-limit-help" />
                            <p id="report-limit-help" className="text-xs text-muted-foreground">Up to 1,000. A file has the same number of rows; at 1,000 it has every row.</p>
                        </div>
                    </CardContent></Card>
                    <details className="rounded-xl border bg-card p-4">
                        <summary className="cursor-pointer text-sm font-medium">Describe it instead</summary>
                        <p className="my-2 text-sm text-muted-foreground">Say which records you want and the AI assistant fills in this report for you to check. For totals and averages, use Metrics.</p>
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
                            <div className="min-w-0 flex-1 space-y-1.5">
                                <Input aria-label="Describe the report" aria-describedby="ai-report-count" aria-invalid={aiPromptTooLong || undefined} placeholder="Website leads from the last 30 days" value={aiPrompt} onChange={(event) => setAiPrompt(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void runAiReportPrompt(); }} />
                                <AiTextCount id="ai-report-count" text={aiPrompt} />
                            </div>
                            <Button variant="outline" disabled={aiGenerating || !aiPrompt.trim() || aiPromptTooLong} onClick={runAiReportPrompt}><Sparkles className="size-4" />{aiGenerating ? "Building…" : "Build it"}</Button>
                        </div>
                    </details>
                </TabsContent>

                <TabsContent value="columns">
                    <Card className="rounded-xl"><CardContent className="min-w-0 space-y-2 p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h2 className="text-sm font-semibold">Columns</h2>
                            <Button type="button" variant="outline" size="sm" onClick={addField}><Plus className="size-4" />Add column</Button>
                        </div>
                        {fields.length === 0 ? <p className="text-sm text-muted-foreground">Add at least one column.</p> : null}
                        <ul className="space-y-2">
                            {fields.map((field, index) => {
                                const change = (object: string, nextField: string) => updateField(index, { object, field: nextField, label: fieldRefLabel({ object, field: nextField }) });
                                return (
                                    <li key={index} className="grid gap-2 rounded-lg border p-2 @min-[800px]/reports:grid-cols-[repeat(3,minmax(0,1fr))_auto]">
                                        <PlainSelect label={`Column ${index + 1}: record`} value={field.object} options={objectOptions(availableObjects)} onChange={(object) => change(object, defaultFieldForObject(object))} />
                                        <PlainSelect label={`Column ${index + 1}: field`} value={field.field} options={fieldOptions(columnFields(field.object), field.field)} onChange={(next) => change(field.object, next)} />
                                        <Input value={field.label ?? ""} aria-label={`Column ${index + 1}: heading`} placeholder="Heading" onChange={(event) => updateField(index, { label: event.target.value })} />
                                        <Button type="button" variant="ghost" size="icon-sm" onClick={() => setFields((current) => current.filter((_, at) => at !== index))} aria-label={`Remove column ${index + 1}`}><Trash2 className="size-4" /></Button>
                                    </li>
                                );
                            })}
                        </ul>
                    </CardContent></Card>
                </TabsContent>

                <TabsContent value="filters">
                    <Card className="rounded-xl"><CardContent className="min-w-0 space-y-4 p-4">
                        <ReportFilterRows filters={filters} onChange={setFilters} objects={availableObjects} fieldsFor={getFieldsForObject} defaultField={defaultFieldForObject} lists={lists} emptyText="No filters, so every record you can see is included." />
                        <fieldset className="min-w-0 space-y-2">
                            <legend className="text-sm font-semibold">Order by</legend>
                            <div className="grid gap-2 @min-[600px]/reports:grid-cols-3">
                                <PlainSelect label="Order by record" value={orderBy.object} options={objectOptions(availableObjects)} onChange={(object) => setOrderBy({ object, field: defaultFieldForObject(object), direction: orderBy.direction })} />
                                <PlainSelect label="Order by field" value={orderBy.field} options={fieldOptions(columnFields(orderBy.object), orderBy.field)} onChange={(field) => setOrderBy({ ...orderBy, field })} />
                                <PlainSelect label="Order direction" value={orderBy.direction} options={orderDirections(orderBy.field)} onChange={(direction) => setOrderBy({ ...orderBy, direction: direction as "asc" | "desc" })} />
                            </div>
                        </fieldset>
                    </CardContent></Card>
                </TabsContent>

                <TabsContent value="preview">
                    {fields.length === 0 ? <EmptyState title="No columns yet" description="Add a column to see rows." />
                        : previewError ? <ErrorState kind={previewClosed ? "permission" : "error"} description={previewError} onRetry={previewClosed ? undefined : runPreview} />
                            : running || !preview ? <Skeleton className="h-60 rounded-xl" />
                                : preview.rows.length === 0 ? <EmptyState kind="no-match" title="No matching records" description="Try fewer filters." />
                                    : <ReportRows result={preview} title={name.trim() || "Report rows"} action={<Button variant="ghost" size="sm" onClick={runPreview}><Play className="size-4" />Run again</Button>} />}
                </TabsContent>
            </Tabs>
        </div>
    );
}


function orderDirections(field: string) {
    const type = reportFieldType(field);
    const [desc, asc] = type === "date" ? ["Newest first", "Oldest first"] : type === "text" || type === "code" ? ["Z to A", "A to Z"] : ["Largest first", "Smallest first"];
    return [{ value: "desc", label: desc }, { value: "asc", label: asc }];
}

function smartViewModuleForReportRoot(root: ReportRoot) {
    if (root === "lead") return "LEADS";
    if (root === "opportunity") return "OPPORTUNITIES";
    if (root === "application") return "APPLICATIONS";
    if (root === "target") return null; // there are no views of them
    return "ACTIVITIES";
}
