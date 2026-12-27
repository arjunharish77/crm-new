"use client";
import { PhoneFormatSelect } from "@/components/common/phone-format-select";
import { MARKETPLACE_PHONE_FIELD_LABELS, PhoneTokenHelp } from "@/components/common/phone-token-help";
import { PHONE_TOKEN_VARIANTS } from "@/lib/phone-token-names";

import { PageHeader } from "@/components/layout/page-header";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Activity, Blocks, ChevronRight, Copy, Download, History, Info, ListTree, MoreHorizontal, Package, Play, Plus, RefreshCw, RotateCw, ShieldOff, ShieldCheck, Table2, Trash2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/common/empty-state";
import { SettingsSections } from "@/components/layout/settings-sections";
import { StandardDialog } from "@/components/common/standard-dialog";
import { formatWorkspaceRelativeTime } from "@/lib/date-format";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { useConfirmDelete } from "@/components/common/used-by-note";
import { AppDetailDialog, type AppDetailTarget } from "@/components/marketplace/app-detail-dialog";
import { eventLabel, plainStatus } from "@/lib/display/labels";
import { humanizeEnum } from "@/lib/display/status";
import { webhookEventLabel } from "../integrations-shared";

type ModuleScope = "read" | "write";

type MarketplaceApp = {
    id: string;
    name: string;
    description: string | null;
    category: string;
    webhookUrl: string | null;
    eventSubscriptions: string[];
    requestedPermissions: Record<string, ModuleScope>;
    installId: string | null;
    installStatus: string | null;
    createdAt: string;
    dailyDeliveryLimit?: number | null;
    rateLimitPerMinute?: number;
    publishStatus?: "DRAFT" | "PENDING_REVIEW" | "PUBLISHED" | "UNPUBLISHED" | "REJECTED";
    publishRejectedReason?: string | null;
    requiredContractVersion?: string;
    dependsOnAppIds?: string[];
    requiredModuleKeys?: string[];
    isDeprecated?: boolean;
    deprecationMessage?: string | null;
};

type AppVersion = {
    id: string;
    version: number;
    changeNotes: string | null;
    approvalStatus: "PENDING" | "APPROVED" | "REJECTED";
    approvedBy: string | null;
    approvedAt: string | null;
    rejectedReason: string | null;
    createdBy: string | null;
    createdAt: string;
};

type AppCompatibility = {
    requiredContractVersion: string;
    currentContractVersion: string;
    contractCompatible: boolean;
    missingDependencies: Array<{ id: string; name: string | null }>;
    missingRequiredModules: Array<{ key: string; name: string | null }>;
    compatible: boolean;
};

type CatalogApp = {
    id: string;
    name: string;
    description: string | null;
    category: string;
    vendorName: string | null;
    ownerTenantName: string;
    screenshots: string[];
    docsUrl: string | null;
    pricingNotes: string | null;
    requestedPermissions: Record<string, ModuleScope>;
    supportedModules: string[];
    publishedAt: string;
    installId: string | null;
    installStatus: string | null;
};

const PUBLISH_STATUS_BADGE: Record<string, string> = {
    DRAFT: "border-muted bg-muted text-muted-foreground",
    PENDING_REVIEW: "border-status-warning bg-status-warning text-status-warning-foreground",
    PUBLISHED: "border-status-success bg-status-success text-status-success-foreground",
    UNPUBLISHED: "border-muted bg-muted text-muted-foreground",
    REJECTED: "border-destructive/30 bg-destructive/10 text-destructive",
};

type SyncConfig = {
    installId: string;
    syncDirection: "CRM_TO_APP" | "APP_TO_CRM" | "BIDIRECTIONAL";
    syncCadenceMinutes: number | null;
    enabledModules: string[];
    defaultOwnerId: string | null;
    conflictResolution: "CRM_WINS" | "APP_WINS" | "NEWEST_WINS";
    notifyOnFailure: boolean;
    lastSyncedAt: string | null;
    lastSyncStatus: "OK" | "FAILED" | null;
    lastSyncError: string | null;
};

type FieldMapping = {
    id: string;
    module: "leads" | "opportunities";
    crmField: string;
    appField: string;
    phoneFormat?: string;
};

type SyncRun = {
    id: string;
    status: "SUCCESS" | "FAILED";
    recordsSynced: number;
    errorMessage: string | null;
    createdAt: string;
};

const SYNC_MODULES = ["leads", "opportunities"] as const;
const MAPPABLE_FIELDS_BY_MODULE: Record<string, string[]> = {
    leads: ["name", "email", "phone", "company", "source", "status", "score", "tags", "ownerId", ...Object.keys(PHONE_TOKEN_VARIANTS).map((variant) => `phone.${variant}`)],
    opportunities: ["leadId", "opportunityTypeId", "stageId", "title", "amount", "expectedCloseDate", "priority", "tags", "ownerId"],
};

type AppHealth = {
    status: "OK" | "DEGRADED" | "ERROR" | "UNKNOWN";
    lastCheckedAt: string | null;
    lastSuccessAt: string | null;
    lastError: string | null;
    queueBacklog: number;
    staleCredential: boolean;
    possibleProviderOutage: boolean;
    affectedAppCount: number;
};

type AppUsageDay = {
    date: string;
    requestCount: number;
    webhookDeliveryCount: number;
    errorCount: number;
};

type PendingPermissionChange = {
    id: string;
    appId: string;
    appName: string;
    pendingPermissions: Record<string, ModuleScope>;
    updatedAt: string;
};

const SENSITIVE_MODULES = new Set(["communications", "exports", "automations", "webhooks"]);

type AppInstall = {
    id: string;
    appId: string;
    appName: string;
    appCategory: string;
    status: string;
    requestedBy: string;
    createdAt: string;
    requestedPermissions: Record<string, ModuleScope>;
    reviewState?: "PENDING" | "REVIEWED";
    reviewComment?: string | null;
};

const PERMISSION_MODULES = ["leads", "opportunities", "activities", "tasks", "webhooks", "exports", "communications", "automations", "reports", "files"] as const;
const EVENT_TYPES = [
    "LEAD_CREATED", "LEAD_UPDATED", "OPPORTUNITY_CREATED", "OPPORTUNITY_UPDATED", "STAGE_CHANGED", "ACTIVITY_CREATED", "ACTIVITY_UPDATED",
    "TASK_CREATED", "TASK_UPDATED",
    "CASE_CREATED", "CASE_ASSIGNED", "CASE_UPDATED", "CASE_COMMENTED", "CASE_RESOLVED", "CASE_REOPENED", "CASE_STATUS_CHANGED", "CASE_SLA_WARNING", "CASE_SLA_BREACHED",
    "COMMUNICATION_SENT", "COMMUNICATION_FAILED",
] as const;
const CATEGORIES = ["CUSTOM", "PRODUCTIVITY", "COMMUNICATION", "ANALYTICS", "FINANCE", "OTHER"];

const STATUS_BADGE: Record<string, string> = {
    PENDING_APPROVAL: "border-status-warning bg-status-warning text-status-warning-foreground",
    INSTALLED: "border-status-success bg-status-success text-status-success-foreground",
    REJECTED: "border-destructive/30 bg-destructive/10 text-destructive",
    SUSPENDED: "border-status-warning bg-status-warning text-status-warning-foreground",
    UNINSTALLED: "border-muted bg-muted text-muted-foreground",
};

const DELIVERY_STATUS_BADGE: Record<string, string> = {
    PENDING: "border-status-warning bg-status-warning text-status-warning-foreground",
    SENDING: "border-status-info bg-status-info text-status-info-foreground",
    DELIVERED: "border-status-success bg-status-success text-status-success-foreground",
    FAILED: "border-destructive/30 bg-destructive/10 text-destructive",
    CANCELLED: "border-muted bg-muted text-muted-foreground",
};

const HEALTH_STATUS_BADGE: Record<string, string> = {
    OK: "border-status-success bg-status-success text-status-success-foreground",
    DEGRADED: "border-status-warning bg-status-warning text-status-warning-foreground",
    ERROR: "border-destructive/30 bg-destructive/10 text-destructive",
    UNKNOWN: "border-muted bg-muted text-muted-foreground",
};

type AppDelivery = {
    id: string;
    eventType: string;
    status: string;
    attempts: number;
    httpStatus: number | null;
    latencyMs: number | null;
    error: string | null;
    createdAt: string;
    processedAt: string | null;
};

function emptyRegisterForm() {
    return {
        name: "",
        description: "",
        category: "CUSTOM",
        webhookUrl: "",
        redirectUrlsText: "",
        eventSubscriptions: [] as string[],
        permissions: {} as Record<string, ModuleScope>,
        requiredContractVersion: "1.0",
        dependsOnAppIdsText: "",
        requiredModuleKeysText: "",
    };
}

export default function MarketplacePage() {
    const confirm = useConfirm();
    const confirmDelete = useConfirmDelete();
    const askText = useAskText();
    const marketplaceEnabled = useModuleEnabled("MARKETPLACE");
    const [apps, setApps] = useState<MarketplaceApp[]>([]);
    const [installs, setInstalls] = useState<AppInstall[]>([]);
    const [loading, setLoading] = useState(true);
    const [isRegistering, setIsRegistering] = useState(false);
    const [form, setForm] = useState(emptyRegisterForm());
    const [saving, setSaving] = useState(false);
    const [revealedSecret, setRevealedSecret] = useState<{ appName: string; secret: string; signingSecret?: string } | null>(null);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [pendingChanges, setPendingChanges] = useState<PendingPermissionChange[]>([]);
    const [deliveriesFor, setDeliveriesFor] = useState<MarketplaceApp | null>(null);
    const [healthFor, setHealthFor] = useState<MarketplaceApp | null>(null);
    const [health, setHealth] = useState<AppHealth | null>(null);
    const [usage, setUsage] = useState<AppUsageDay[]>([]);
    const [loadingHealth, setLoadingHealth] = useState(false);
    const [limitDraft, setLimitDraft] = useState("");
    const [rateLimitDraft, setRateLimitDraft] = useState("");
    const [savingRateLimit, setSavingRateLimit] = useState(false);
    const [contractFor, setContractFor] = useState<MarketplaceApp | null>(null);
    const [contract, setContract] = useState<Record<string, unknown> | null>(null);
    const [loadingContract, setLoadingContract] = useState(false);
    const [versionsFor, setVersionsFor] = useState<MarketplaceApp | null>(null);
    const [versions, setVersions] = useState<AppVersion[]>([]);
    const [loadingVersions, setLoadingVersions] = useState(false);
    const [rollingBackVersion, setRollingBackVersion] = useState<number | null>(null);
    const [togglingDeprecationId, setTogglingDeprecationId] = useState<string | null>(null);
    const [compatibilityByInstallId, setCompatibilityByInstallId] = useState<Record<string, AppCompatibility>>({});
    const [loadingCompatibilityId, setLoadingCompatibilityId] = useState<string | null>(null);
    const [actionsFor, setActionsFor] = useState<MarketplaceApp | null>(null);
    const [actions, setActions] = useState<any[]>([]);
    const [loadingActions, setLoadingActions] = useState(false);
    const [newActionForm, setNewActionForm] = useState<{ key: string; name: string; description: string; inputSchema: Array<{ key: string; label: string; type: string; required: boolean; options: string }> }>({ key: "", name: "", description: "", inputSchema: [] });
    const [savingAction, setSavingAction] = useState(false);
    const [reportsFor, setReportsFor] = useState<MarketplaceApp | null>(null);
    const [reports, setReports] = useState<any[]>([]);
    const [loadingReports, setLoadingReports] = useState(false);
    const [newReportForm, setNewReportForm] = useState<{ key: string; name: string; description: string; cacheTtlMinutes: number; columnSchema: Array<{ key: string; label: string; type: string }> }>({ key: "", name: "", description: "", cacheTtlMinutes: 15, columnSchema: [] });
    const [savingReport, setSavingReport] = useState(false);
    const [reportDataFor, setReportDataFor] = useState<{ appId: string; key: string; name: string } | null>(null);
    const [reportData, setReportData] = useState<{ rows: any[]; columnSchema: Array<{ key: string; label: string }>; status: string; errorMessage: string | null; fetchedAt: string } | null>(null);
    const [loadingReportData, setLoadingReportData] = useState(false);
    const [testEventFor, setTestEventFor] = useState<MarketplaceApp | null>(null);
    const [testEventResult, setTestEventResult] = useState<{ request: { url: string; headers: Record<string, string>; body: string }; httpStatus: number | null; responseBody: string | null; error: string | null } | null>(null);
    const [sendingTestEvent, setSendingTestEvent] = useState(false);
    const [replayingId, setReplayingId] = useState<string | null>(null);
    const [savingLimit, setSavingLimit] = useState(false);
    const [deliveries, setDeliveries] = useState<AppDelivery[]>([]);
    const [loadingDeliveries, setLoadingDeliveries] = useState(false);
    const [catalogApps, setCatalogApps] = useState<CatalogApp[]>([]);
    const [loadingCatalog, setLoadingCatalog] = useState(false);
    const [installingId, setInstallingId] = useState<string | null>(null);
    const [publishingId, setPublishingId] = useState<string | null>(null);
    const [syncFor, setSyncFor] = useState<MarketplaceApp | null>(null);
    const [syncConfig, setSyncConfig] = useState<SyncConfig | null>(null);
    const [fieldMappings, setFieldMappings] = useState<FieldMapping[]>([]);
    const [syncRuns, setSyncRuns] = useState<SyncRun[]>([]);
    const [loadingSync, setLoadingSync] = useState(false);
    const [savingSyncConfig, setSavingSyncConfig] = useState(false);
    const [mappingModule, setMappingModule] = useState<"leads" | "opportunities">("leads");
    const [mappingDraft, setMappingDraft] = useState<Array<{ crmField: string; appField: string; phoneFormat?: string }>>([]);
    const [savingMappings, setSavingMappings] = useState(false);
    const [runningSync, setRunningSync] = useState(false);
    const [dryRunResult, setDryRunResult] = useState<Record<string, unknown> | null>(null);
    const [detailFor, setDetailFor] = useState<AppDetailTarget | null>(null);

    const [loadError, setLoadError] = useState(false);
    const load = () => {
        if (!marketplaceEnabled) {
            setLoading(false);
            return;
        }
        setLoading(true);
        setLoadError(false);
        setLoadingCatalog(true);
        Promise.all([
            apiFetch<MarketplaceApp[]>("/marketplace/apps"),
            apiFetch<AppInstall[]>("/marketplace/installs?status=PENDING_APPROVAL"),
            apiFetch<PendingPermissionChange[]>("/marketplace/pending-permission-changes"),
            apiFetch<CatalogApp[]>("/marketplace/catalog"),
        ])
            .then(([appsData, installsData, changesData, catalogData]) => {
                setApps(Array.isArray(appsData) ? appsData : []);
                setInstalls(Array.isArray(installsData) ? installsData : []);
                setPendingChanges(Array.isArray(changesData) ? changesData : []);
                setCatalogApps(Array.isArray(catalogData) ? catalogData : []);
            })
            .catch(() => setLoadError(true))
            .finally(() => {
                setLoading(false);
                setLoadingCatalog(false);
            });
    };

    useEffect(load, [marketplaceEnabled]);

    const requestPublish = async (app: MarketplaceApp) => {
        if (!(await confirm({ title: `Request publishing ${app.name}?`, description: "A platform admin reviews it before other workspaces can install it.", confirmLabel: "Request publishing" }))) return;
        setPublishingId(app.id);
        try {
            await apiFetch(`/marketplace/apps/${app.id}/request-publish`, { method: "POST" });
            toast.success("Sent to Unnatify for review");
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to request publishing");
        } finally {
            setPublishingId(null);
        }
    };

    const requestInstallFromCatalog = async (app: CatalogApp) => {
        setInstallingId(app.id);
        try {
            const result = await apiFetch<{ secret: string; signingSecret: string }>(`/marketplace/catalog/${app.id}/install`, { method: "POST" });
            toast.success(`Install requested for "${app.name}"; pending your workspace's approval`);
            setRevealedSecret({ appName: app.name, secret: result.secret, signingSecret: result.signingSecret });
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to request install");
        } finally {
            setInstallingId(null);
        }
    };

    const togglePermission = (moduleKey: string, checked: boolean, scope: ModuleScope = "read") => {
        setForm((current) => {
            const next = { ...current.permissions };
            if (checked) next[moduleKey] = scope;
            else delete next[moduleKey];
            return { ...current, permissions: next };
        });
    };

    const toggleEvent = (eventType: string, checked: boolean) => {
        setForm((current) => ({
            ...current,
            eventSubscriptions: checked ? [...current.eventSubscriptions, eventType] : current.eventSubscriptions.filter((e) => e !== eventType),
        }));
    };

    const handleRegister = async () => {
        setSaving(true);
        try {
            const result = await apiFetch<{ app: MarketplaceApp; secret: string; signingSecret: string }>("/marketplace/apps", {
                method: "POST",
                body: JSON.stringify({
                    name: form.name,
                    description: form.description || null,
                    category: form.category,
                    webhookUrl: form.webhookUrl || null,
                    redirectUrls: form.redirectUrlsText.split("\n").map((v) => v.trim()).filter(Boolean),
                    eventSubscriptions: form.eventSubscriptions,
                    requestedPermissions: form.permissions,
                    requiredContractVersion: form.requiredContractVersion || "1.0",
                    dependsOnAppIds: form.dependsOnAppIdsText.split("\n").map((v) => v.trim()).filter(Boolean),
                    requiredModuleKeys: form.requiredModuleKeysText.split("\n").map((v) => v.trim().toUpperCase()).filter(Boolean),
                }),
            });
            toast.success("App registered; pending admin approval to install");
            setIsRegistering(false);
            setForm(emptyRegisterForm());
            setRevealedSecret({ appName: result.app.name, secret: result.secret, signingSecret: result.signingSecret });
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to register app");
        } finally {
            setSaving(false);
        }
    };

    const handleRotate = async (app: MarketplaceApp) => {
        if (!(await confirm({ title: `Rotate the API secret for ${app.name}?`, description: "A new secret is shown once. The previous one keeps working for 24 hours.", confirmLabel: "Rotate secret" }))) return;
        try {
            const result = await apiFetch<{ secret: string }>(`/marketplace/apps/${app.id}/rotate-secret`, { method: "POST" });
            toast.success("Secret rotated; the previous secret keeps working for 24 hours");
            // Rotation only replaces the API secret; the webhook signing secret is unchanged, so its
            // value (which the endpoint also returns) isn't shown again.
            setRevealedSecret({ appName: app.name, secret: result.secret });
        } catch (error: any) {
            toast.error(error?.message || "Failed to rotate secret");
        }
    };

    const viewHealth = async (app: MarketplaceApp) => {
        setHealthFor(app);
        setLimitDraft(app.dailyDeliveryLimit ? String(app.dailyDeliveryLimit) : "");
        setRateLimitDraft(app.rateLimitPerMinute ? String(app.rateLimitPerMinute) : "");
        setLoadingHealth(true);
        try {
            const [healthData, usageData] = await Promise.all([
                apiFetch<AppHealth>(`/marketplace/apps/${app.id}/health`),
                apiFetch<AppUsageDay[]>(`/marketplace/apps/${app.id}/usage`),
            ]);
            setHealth(healthData);
            setUsage(Array.isArray(usageData) ? usageData : []);
        } catch (error: any) {
            toast.error(error?.message || "Failed to load app health");
        } finally {
            setLoadingHealth(false);
        }
    };

    const saveLimit = async () => {
        if (!healthFor) return;
        setSavingLimit(true);
        try {
            const dailyDeliveryLimit = limitDraft.trim() ? Number(limitDraft) : null;
            await apiFetch(`/marketplace/apps/${healthFor.id}/limit`, { method: "PATCH", body: JSON.stringify({ dailyDeliveryLimit }) });
            toast.success("Delivery limit updated");
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to update delivery limit");
        } finally {
            setSavingLimit(false);
        }
    };

    const saveRateLimit = async () => {
        if (!healthFor) return;
        setSavingRateLimit(true);
        try {
            const rateLimitPerMinute = Number(rateLimitDraft) || 60;
            await apiFetch(`/marketplace/apps/${healthFor.id}/rate-limit`, { method: "PATCH", body: JSON.stringify({ rateLimitPerMinute }) });
            toast.success("Rate limit updated");
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to update rate limit");
        } finally {
            setSavingRateLimit(false);
        }
    };

    const viewContract = async (app: MarketplaceApp) => {
        setContractFor(app);
        setContract(null);
        setLoadingContract(true);
        try {
            const result = await apiFetch<Record<string, unknown>>(`/marketplace/apps/${app.id}/connector-contract`);
            setContract(result);
        } catch (error: any) {
            toast.error(error?.message || "Failed to load connector contract");
        } finally {
            setLoadingContract(false);
        }
    };

    const viewVersions = async (app: MarketplaceApp) => {
        setVersionsFor(app);
        setVersions([]);
        setLoadingVersions(true);
        try {
            const result = await apiFetch<AppVersion[]>(`/marketplace/apps/${app.id}/versions`);
            setVersions(Array.isArray(result) ? result : []);
        } catch (error: any) {
            toast.error(error?.message || "Failed to load version history");
        } finally {
            setLoadingVersions(false);
        }
    };

    const rollbackTo = async (version: number) => {
        if (!versionsFor) return;
        if (!(await confirm({ title: `Roll back ${versionsFor.name} to version ${version}?`, description: "This publishes a new version with that version's settings.", confirmLabel: "Roll back" }))) return;
        setRollingBackVersion(version);
        try {
            await apiFetch(`/marketplace/apps/${versionsFor.id}/rollback`, { method: "POST", body: JSON.stringify({ version }) });
            toast.success(`Rolled back to version ${version}`);
            setVersionsFor(null);
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to roll back app");
        } finally {
            setRollingBackVersion(null);
        }
    };

    const toggleDeprecation = async (app: MarketplaceApp) => {
        const isDeprecated = !app.isDeprecated;
        const message = isDeprecated ? await askText({ title: `Mark ${app.name} deprecated?`, description: "Workspaces that installed it see this message.", label: "Message for installers (optional)", defaultValue: app.deprecationMessage ?? "", confirmLabel: "Mark deprecated" }) : undefined;
        if (isDeprecated && message === null) return;
        setTogglingDeprecationId(app.id);
        try {
            await apiFetch(`/marketplace/apps/${app.id}/deprecation`, { method: "POST", body: JSON.stringify({ isDeprecated, message: message || null }) });
            toast.success(isDeprecated ? "App marked deprecated" : "App no longer marked deprecated");
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to update deprecation status");
        } finally {
            setTogglingDeprecationId(null);
        }
    };

    const viewSync = async (app: MarketplaceApp) => {
        if (!app.installId) return;
        setSyncFor(app);
        setSyncConfig(null);
        setFieldMappings([]);
        setSyncRuns([]);
        setDryRunResult(null);
        setLoadingSync(true);
        try {
            const [configData, mappingsData, runsData] = await Promise.all([
                apiFetch<SyncConfig>(`/marketplace/installs/${app.installId}/sync-config`),
                apiFetch<FieldMapping[]>(`/marketplace/installs/${app.installId}/field-mappings`),
                apiFetch<SyncRun[]>(`/marketplace/installs/${app.installId}/sync-runs`),
            ]);
            setSyncConfig(configData);
            setFieldMappings(Array.isArray(mappingsData) ? mappingsData : []);
            setSyncRuns(Array.isArray(runsData) ? runsData : []);
            setMappingDraft((Array.isArray(mappingsData) ? mappingsData : []).filter((m) => m.module === "leads").map((m) => ({ crmField: m.crmField, appField: m.appField, phoneFormat: m.phoneFormat })));
        } catch (error: any) {
            toast.error(error?.message || "Failed to load sync settings");
        } finally {
            setLoadingSync(false);
        }
    };

    const saveSyncConfig = async (patch: Partial<SyncConfig>) => {
        if (!syncFor?.installId) return;
        setSavingSyncConfig(true);
        try {
            const result = await apiFetch<SyncConfig>(`/marketplace/installs/${syncFor.installId}/sync-config`, { method: "PATCH", body: JSON.stringify(patch) });
            setSyncConfig(result);
            toast.success("Sync settings updated");
        } catch (error: any) {
            toast.error(error?.message || "Failed to update sync settings");
        } finally {
            setSavingSyncConfig(false);
        }
    };

    const switchMappingModule = (moduleKey: "leads" | "opportunities") => {
        setMappingModule(moduleKey);
        setMappingDraft(fieldMappings.filter((m) => m.module === moduleKey).map((m) => ({ crmField: m.crmField, appField: m.appField, phoneFormat: m.phoneFormat })));
    };

    const saveMappings = async () => {
        if (!syncFor?.installId) return;
        setSavingMappings(true);
        try {
            const result = await apiFetch<FieldMapping[]>(`/marketplace/installs/${syncFor.installId}/field-mappings`, {
                method: "PUT",
                body: JSON.stringify({ module: mappingModule, mappings: mappingDraft.filter((m) => m.crmField && m.appField.trim()) }),
            });
            setFieldMappings((current) => [...current.filter((m) => m.module !== mappingModule), ...(Array.isArray(result) ? result : [])]);
            toast.success("Field mappings saved");
        } catch (error: any) {
            toast.error(error?.message || "Failed to save field mappings");
        } finally {
            setSavingMappings(false);
        }
    };

    const runSyncNow = async () => {
        if (!syncFor?.installId) return;
        setRunningSync(true);
        try {
            await apiFetch(`/marketplace/installs/${syncFor.installId}/sync-now`, { method: "POST" });
            toast.success("Sync triggered");
            viewSync(syncFor);
        } catch (error: any) {
            toast.error(error?.message || "Failed to trigger sync");
        } finally {
            setRunningSync(false);
        }
    };

    // A connected app gets only what changes. Sending it every record is asked for here, with the count.
    const sendEverything = async () => {
        if (!syncFor?.installId) return;
        const install = syncFor.installId;
        try {
            const { counts } = await apiFetch<{ counts: Record<string, number> }>(`/marketplace/installs/${install}/sync-everything`);
            const what = Object.entries(counts).map(([part, count]) => `${count.toLocaleString("en-IN")} ${part}`).join(" and ");
            if (!what) { toast.error("Choose what this app syncs first"); return; }
            if (!(await confirm({ title: `Send everything to ${syncFor.name}?`, description: `The ${what} this app may read go to it, 1,000 a minute, starting within a minute. Without this, the app only gets records that change.`, confirmLabel: "Send everything" }))) return;
            await apiFetch(`/marketplace/installs/${install}/sync-everything`, { method: "POST" });
            toast.success("Sending started");
            viewSync(syncFor);
        } catch (error: any) {
            toast.error(error?.message || "Sending everything couldn't be started");
        }
    };

    const runDryRun = async () => {
        if (!syncFor?.installId) return;
        try {
            const result = await apiFetch<Record<string, unknown>>(`/marketplace/installs/${syncFor.installId}/sync-dry-run`, { method: "POST" });
            setDryRunResult(result);
        } catch (error: any) {
            toast.error(error?.message || "Failed to run sync preview");
        }
    };

    const sendTestEvent = async () => {
        if (!testEventFor) return;
        setSendingTestEvent(true);
        setTestEventResult(null);
        try {
            const result = await apiFetch<typeof testEventResult>(`/marketplace/apps/${testEventFor.id}/test-event`, {
                method: "POST",
                body: JSON.stringify({ eventType: testEventFor.eventSubscriptions?.[0] }),
            });
            setTestEventResult(result);
        } catch (error: any) {
            toast.error(error?.message || "Failed to send test event");
        } finally {
            setSendingTestEvent(false);
        }
    };

    const replayDelivery = async (deliveryId: string) => {
        setReplayingId(deliveryId);
        try {
            await apiFetch(`/marketplace/deliveries/${deliveryId}/replay`, { method: "POST" });
            toast.success("Delivery replayed; a fresh attempt has been queued");
            if (deliveriesFor) viewDeliveries(deliveriesFor);
        } catch (error: any) {
            toast.error(error?.message || "Failed to replay delivery");
        } finally {
            setReplayingId(null);
        }
    };

    const viewDeliveries = async (app: MarketplaceApp) => {
        setDeliveriesFor(app);
        setLoadingDeliveries(true);
        try {
            const data = await apiFetch<AppDelivery[]>(`/marketplace/apps/${app.id}/deliveries`);
            setDeliveries(Array.isArray(data) ? data : []);
        } catch (error: any) {
            toast.error(error?.message || "Failed to load deliveries");
        } finally {
            setLoadingDeliveries(false);
        }
    };

    const runInstallAction = async (installId: string, action: "approve" | "reject" | "suspend" | "reinstate" | "uninstall") => {
        if (action === "uninstall" && !(await confirmDelete("app", installId, { title: "Uninstall this app?", description: "Its credential is deleted, its subscriptions stop and queued deliveries are cancelled. This can't be undone.", confirmLabel: "Uninstall", destructive: true }))) {
            return;
        }
        setBusyId(installId);
        try {
            await apiFetch(`/marketplace/installs/${installId}/${action}`, { method: "POST" });
            toast.success(`App install ${action}d`);
            load();
        } catch (error: any) {
            toast.error(error?.message || `Failed to ${action} app`);
        } finally {
            setBusyId(null);
        }
    };

    // Gap checklist Module 16's install-approval workflow, "security review"/"permission review"
    // sub-item, built per explicit user direction: a real, tracked, auditable step required
    // before Approve -- not just an approver's implicit glance at requested permissions.
    const reviewInstall = async (installId: string) => {
        const comment = await askText({ title: "Mark this install reviewed?", label: "Review comment (optional)", confirmLabel: "Mark reviewed" });
        if (comment === null) return;
        setBusyId(installId);
        try {
            await apiFetch(`/marketplace/installs/${installId}/review`, { method: "POST", body: JSON.stringify({ comment: comment || null }) });
            toast.success("Install reviewed");
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to review install");
        } finally {
            setBusyId(null);
        }
    };

    const checkCompatibility = async (install: AppInstall) => {
        setLoadingCompatibilityId(install.id);
        try {
            const result = await apiFetch<AppCompatibility>(`/marketplace/apps/${install.appId}/compatibility`);
            setCompatibilityByInstallId((current) => ({ ...current, [install.id]: result }));
        } catch (error: any) {
            toast.error(error?.message || "Failed to check app compatibility");
        } finally {
            setLoadingCompatibilityId(null);
        }
    };

    const viewActions = async (app: MarketplaceApp) => {
        setActionsFor(app);
        setLoadingActions(true);
        try {
            const data = await apiFetch<any[]>(`/marketplace/apps/${app.id}/actions`);
            setActions(Array.isArray(data) ? data : []);
        } catch (error: any) {
            toast.error(error?.message || "Failed to load app actions");
        } finally {
            setLoadingActions(false);
        }
    };

    const createAction = async () => {
        if (!actionsFor || !newActionForm.key.trim() || !newActionForm.name.trim()) return;
        setSavingAction(true);
        try {
            await apiFetch(`/marketplace/apps/${actionsFor.id}/actions`, {
                method: "POST",
                body: JSON.stringify({
                    key: newActionForm.key.trim(),
                    name: newActionForm.name.trim(),
                    description: newActionForm.description || null,
                    inputSchema: newActionForm.inputSchema.map((field) => ({
                        key: field.key,
                        label: field.label || field.key,
                        type: field.type,
                        required: field.required,
                        options: field.type === "select" ? field.options.split(",").map((o) => o.trim()).filter(Boolean) : undefined,
                    })),
                }),
            });
            toast.success("Action added");
            setNewActionForm({ key: "", name: "", description: "", inputSchema: [] });
            viewActions(actionsFor);
        } catch (error: any) {
            toast.error(error?.message || "Failed to add action");
        } finally {
            setSavingAction(false);
        }
    };

    const deleteAction = async (actionId: string) => {
        if (!actionsFor) return;
        try {
            await apiFetch(`/marketplace/apps/${actionsFor.id}/actions/${actionId}`, { method: "DELETE" });
            toast.success("Action removed");
            viewActions(actionsFor);
        } catch (error: any) {
            toast.error(error?.message || "Failed to remove action");
        }
    };

    const viewReports = async (app: MarketplaceApp) => {
        setReportsFor(app);
        setLoadingReports(true);
        try {
            const data = await apiFetch<any[]>(`/marketplace/apps/${app.id}/reports`);
            setReports(Array.isArray(data) ? data : []);
        } catch (error: any) {
            toast.error(error?.message || "Failed to load app reports");
        } finally {
            setLoadingReports(false);
        }
    };

    const createReport = async () => {
        if (!reportsFor || !newReportForm.key.trim() || !newReportForm.name.trim()) return;
        setSavingReport(true);
        try {
            await apiFetch(`/marketplace/apps/${reportsFor.id}/reports`, {
                method: "POST",
                body: JSON.stringify({
                    key: newReportForm.key.trim(),
                    name: newReportForm.name.trim(),
                    description: newReportForm.description || null,
                    cacheTtlMinutes: newReportForm.cacheTtlMinutes,
                    columnSchema: newReportForm.columnSchema,
                }),
            });
            toast.success("Report added");
            setNewReportForm({ key: "", name: "", description: "", cacheTtlMinutes: 15, columnSchema: [] });
            viewReports(reportsFor);
        } catch (error: any) {
            toast.error(error?.message || "Failed to add report");
        } finally {
            setSavingReport(false);
        }
    };

    const deleteReport = async (reportId: string) => {
        if (!reportsFor) return;
        try {
            await apiFetch(`/marketplace/apps/${reportsFor.id}/reports/${reportId}`, { method: "DELETE" });
            toast.success("Report removed");
            viewReports(reportsFor);
        } catch (error: any) {
            toast.error(error?.message || "Failed to remove report");
        }
    };

    const viewReportData = async (appId: string, key: string, name: string, forceRefresh = false) => {
        setReportDataFor({ appId, key, name });
        setLoadingReportData(true);
        try {
            const data = await apiFetch<any>(`/marketplace/apps/${appId}/reports/data/${key}${forceRefresh ? "?refresh=true" : ""}`);
            setReportData(data);
        } catch (error: any) {
            toast.error(error?.message || "Failed to load report data");
        } finally {
            setLoadingReportData(false);
        }
    };

    const runPermissionChangeAction = async (installId: string, action: "approve-permission-change" | "reject-permission-change") => {
        setBusyId(installId);
        try {
            await apiFetch(`/marketplace/installs/${installId}/${action}`, { method: "POST" });
            toast.success(action === "approve-permission-change" ? "Permission change approved" : "Permission change rejected");
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to update permission change");
        } finally {
            setBusyId(null);
        }
    };

    if (!marketplaceEnabled) {
        return (
            <div className="space-y-4">
                <div>
                    <h1 className="text-lg font-bold">Marketplace</h1>
                    <p className="text-sm text-muted-foreground">Register and install custom apps that integrate with this workspace.</p>
                </div>
                <Alert variant="info">
                    <Package />
                    <AlertDescription>The Marketplace module is not enabled for this workspace.</AlertDescription>
                </Alert>
            </div>
        );
    }

    return (
        <div className="min-w-0">
            <PageHeader title="Marketplace" description="Apps that connect other systems to this workspace: yours, requests to install, and the catalog." actions={
                <Button onClick={() => setIsRegistering(true)}><Plus className="size-4" />Register app</Button>
            } />
            {loadError && <div role="alert" className="rounded-lg border p-4 text-sm">Unable to load marketplace data. <Button variant="outline" size="sm" onClick={load}>Retry</Button></div>}

            {/* One list at a time, each with its own address (?section=), like every settings page. */}
            {loadError ? null : <SettingsSections label="Marketplace section" sections={[
                { id: "apps", label: "My apps", content: <div className="space-y-3">
                    {loading ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : apps.length === 0 ? (
                        <div className="rounded-lg border bg-card"><EmptyState variant="inline" title="No apps registered yet" description="Register an app to connect another system to this workspace." action={<Button size="sm" variant="outline" onClick={() => setIsRegistering(true)}><Plus className="size-4" />Register app</Button>} /></div>
                    ) : (
                        <Card className="overflow-hidden py-0">
                            <div className="divide-y">
                                {apps.map((app) => (
                                    <div key={app.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                                        <div className="min-w-0 flex-1 basis-60 break-words">
                                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                                                <p className="min-w-0 max-w-full break-words text-sm font-medium">{app.name}</p>
                                                <Badge variant="outline" className={STATUS_BADGE[app.installStatus ?? ""] ?? ""}>
                                                    {app.installStatus ? plainStatus(app.installStatus) : "Not installed"}
                                                </Badge>
                                                <Badge variant="outline">{humanizeEnum(app.category)}</Badge>
                                                <Badge variant="outline" className={PUBLISH_STATUS_BADGE[app.publishStatus ?? "DRAFT"] ?? ""}>
                                                    {plainStatus(app.publishStatus ?? "DRAFT")}
                                                </Badge>
                                                {app.isDeprecated && (
                                                    <Badge variant="outline" className="border-status-warning bg-status-warning text-status-warning-foreground">
                                                        Deprecated
                                                    </Badge>
                                                )}
                                            </div>
                                            {app.publishStatus === "REJECTED" && app.publishRejectedReason && (
                                                <p className="text-xs text-destructive">Publish rejected: {app.publishRejectedReason}</p>
                                            )}
                                            {app.isDeprecated && app.deprecationMessage && (
                                                <p className="text-xs text-status-warning-foreground">{app.deprecationMessage}</p>
                                            )}
                                            {app.description && <p className="text-xs text-muted-foreground">{app.description}</p>}
                                            <p className="text-xs text-muted-foreground">
                                                {Object.keys(app.requestedPermissions ?? {}).length
                                                    ? Object.entries(app.requestedPermissions).map(([m, s]) => `${m} (${s})`).join(", ")
                                                    : "No module permissions requested"}
                                            </p>
                                        </div>
                                        {/* Details is the everyday button; the other actions are in the row's menu
                                            (they used to open as a strip of buttons under the row). */}
                                        <div className="flex shrink-0 items-center gap-1.5">
                                            <Button variant="outline" size="sm" onClick={() => setDetailFor(app)}>
                                                <Info className="size-3.5" />
                                                Details
                                            </Button>
                                            <DropdownMenu>
                                                <DropdownMenuTrigger asChild>
                                                    <Button variant="outline" size="icon-sm" aria-label={`More actions for ${app.name}`}><MoreHorizontal className="size-4" /></Button>
                                                </DropdownMenuTrigger>
                                                <DropdownMenuContent align="end" className="max-h-[70dvh] overflow-y-auto">
                                                    <DropdownMenuItem onSelect={() => { setTestEventFor(app); setTestEventResult(null); }}><Play className="size-3.5" />Test event</DropdownMenuItem>
                                                    <DropdownMenuItem onSelect={() => viewHealth(app)}><Activity className="size-3.5" />Health and usage</DropdownMenuItem>
                                                    <DropdownMenuItem onSelect={() => viewDeliveries(app)}><ListTree className="size-3.5" />Deliveries</DropdownMenuItem>
                                                    <DropdownMenuItem onSelect={() => viewContract(app)}><Package className="size-3.5" />Connection details</DropdownMenuItem>
                                                    <DropdownMenuItem onSelect={() => viewVersions(app)}><History className="size-3.5" />Version history</DropdownMenuItem>
                                                    <DropdownMenuSeparator />
                                                    <DropdownMenuItem onSelect={() => viewActions(app)}><Blocks className="size-3.5" />App actions</DropdownMenuItem>
                                                    <DropdownMenuItem onSelect={() => viewReports(app)}><Table2 className="size-3.5" />App reports</DropdownMenuItem>
                                                    {app.installStatus === "INSTALLED" && (
                                                        <DropdownMenuItem onSelect={() => viewSync(app)}><RefreshCw className="size-3.5" />Sync settings</DropdownMenuItem>
                                                    )}
                                                    <DropdownMenuSeparator />
                                                    {(app.publishStatus ?? "DRAFT") !== "PUBLISHED" && (app.publishStatus ?? "DRAFT") !== "PENDING_REVIEW" && (
                                                        <DropdownMenuItem disabled={publishingId === app.id} onSelect={() => requestPublish(app)}><RefreshCw className="size-3.5" />Request publish</DropdownMenuItem>
                                                    )}
                                                    <DropdownMenuItem disabled={togglingDeprecationId === app.id} onSelect={() => toggleDeprecation(app)}>{app.isDeprecated ? "Undeprecate" : "Deprecate"}</DropdownMenuItem>
                                                    {app.installStatus !== "UNINSTALLED" && (
                                                        <DropdownMenuItem onSelect={() => handleRotate(app)}><RotateCw className="size-3.5" />Rotate secret</DropdownMenuItem>
                                                    )}
                                                    {app.installStatus === "INSTALLED" && (
                                                        <DropdownMenuItem disabled={busyId === app.installId} onSelect={() => { if (app.installId) runInstallAction(app.installId, "suspend"); }}><ShieldOff className="size-3.5" />Suspend</DropdownMenuItem>
                                                    )}
                                                    {app.installStatus === "SUSPENDED" && (
                                                        <DropdownMenuItem disabled={busyId === app.installId} onSelect={() => { if (app.installId) runInstallAction(app.installId, "reinstate"); }}><ShieldCheck className="size-3.5" />Reinstate</DropdownMenuItem>
                                                    )}
                                                    {(app.installStatus === "INSTALLED" || app.installStatus === "SUSPENDED") && (
                                                        <DropdownMenuItem variant="destructive" disabled={busyId === app.installId} onSelect={() => { if (app.installId) runInstallAction(app.installId, "uninstall"); }}><Trash2 className="size-3.5" />Uninstall</DropdownMenuItem>
                                                    )}
                                                </DropdownMenuContent>
                                            </DropdownMenu>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </Card>
                    )}
                </div> },
                { id: "requests", label: installs.length + pendingChanges.length > 0 ? `Requests (${installs.length + pendingChanges.length})` : "Requests", content: <div className="space-y-3">
                    {pendingChanges.length > 0 && (
                        <Card className="overflow-hidden py-0">
                            <div className="divide-y">
                                {pendingChanges.map((change) => (
                                    <div key={change.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                                        <div>
                                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                                                <p className="text-sm font-medium">{change.appName}</p>
                                                <Badge variant="outline" className="border-status-warning bg-status-warning text-status-warning-foreground">
                                                    Permission increase requested
                                                </Badge>
                                            </div>
                                            <p className="text-xs text-muted-foreground">
                                                This already-installed app is requesting additional access:{" "}
                                                {Object.entries(change.pendingPermissions ?? {})
                                                    .map(([m, s]) => `${m} (${s})${SENSITIVE_MODULES.has(m) ? " ⚠" : ""}`)
                                                    .join(", ")}
                                            </p>
                                        </div>
                                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                            <Button variant="outline" size="sm" disabled={busyId === change.id} onClick={() => runPermissionChangeAction(change.id, "reject-permission-change")}>
                                                Reject
                                            </Button>
                                            <Button size="sm" disabled={busyId === change.id} onClick={() => runPermissionChangeAction(change.id, "approve-permission-change")}>
                                                Approve change
                                            </Button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </Card>
                    )}
                    {installs.length === 0 ? (
                        pendingChanges.length === 0 && <div className="rounded-lg border bg-card"><EmptyState variant="inline" title="No pending install requests" description="Requests to install an app, or to give one more access, show here." /></div>
                    ) : (
                        <Card className="overflow-hidden py-0">
                            <div className="divide-y">
                                {installs.map((install) => {
                                    const compatibility = compatibilityByInstallId[install.id];
                                    return (
                                    <div key={install.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                                        <div>
                                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                                                <p className="text-sm font-medium">{install.appName}</p>
                                                <Badge variant="outline">{humanizeEnum(install.appCategory)}</Badge>
                                            </div>
                                            <p className="text-xs text-muted-foreground">
                                                Requested {formatWorkspaceRelativeTime(install.createdAt)}; permissions:{" "}
                                                {Object.entries(install.requestedPermissions ?? {}).map(([m, s]) => `${m} (${s})`).join(", ") || "none"}
                                            </p>
                                            {compatibility && (
                                                <p className={`mt-1 text-xs ${compatibility.compatible ? "text-status-success-foreground" : "text-destructive"}`}>
                                                    {compatibility.compatible
                                                        ? `Compatible; contract v${compatibility.currentContractVersion}, no unmet dependencies`
                                                        : [
                                                              !compatibility.contractCompatible &&
                                                                  `Requires contract v${compatibility.requiredContractVersion}, this workspace runs v${compatibility.currentContractVersion}`,
                                                              compatibility.missingDependencies.length > 0 &&
                                                                  `Missing dependency: ${compatibility.missingDependencies.map((d) => d.name ?? d.id).join(", ")}`,
                                                              (compatibility.missingRequiredModules ?? []).length > 0 &&
                                                                  `Missing required module: ${compatibility.missingRequiredModules.map((m) => m.name ?? m.key).join(", ")}`,
                                                          ].filter(Boolean).join("; ")}
                                                </p>
                                            )}
                                            <p className="mt-1 text-xs">
                                                {install.reviewState === "REVIEWED" ? (
                                                    <span className="text-status-success-foreground">
                                                        Reviewed{install.reviewComment ? `: "${install.reviewComment}"` : ""}
                                                    </span>
                                                ) : (
                                                    <span className="text-status-warning-foreground">Not yet reviewed; required before approval</span>
                                                )}
                                            </p>
                                        </div>
                                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                            <Button variant="outline" size="sm" disabled={loadingCompatibilityId === install.id} onClick={() => checkCompatibility(install)}>
                                                {loadingCompatibilityId === install.id ? "Checking…" : "Check compatibility"}
                                            </Button>
                                            <Button variant="outline" size="sm" disabled={busyId === install.id || install.reviewState === "REVIEWED"} onClick={() => reviewInstall(install.id)}>
                                                Review
                                            </Button>
                                            <Button variant="outline" size="sm" disabled={busyId === install.id} onClick={() => runInstallAction(install.id, "reject")}>
                                                Reject
                                            </Button>
                                            <Button size="sm" disabled={busyId === install.id || install.reviewState !== "REVIEWED"} onClick={() => runInstallAction(install.id, "approve")}>
                                                Approve &amp; install
                                            </Button>
                                        </div>
                                    </div>
                                    );
                                })}
                            </div>
                        </Card>
                    )}
                </div> },
                { id: "catalog", label: "Catalog", content: <div className="space-y-3">
                    {loadingCatalog ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : catalogApps.length === 0 ? (
                        <div className="rounded-lg border bg-card"><EmptyState variant="inline" title="No published apps yet" description="Apps other workspaces publish show up here to install." /></div>
                    ) : (
                        <Card className="overflow-hidden py-0">
                            <div className="divide-y">
                                {catalogApps.map((app) => (
                                    <div key={app.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                                        <div className="min-w-0 flex-1 basis-60 break-words">
                                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                                                <p className="min-w-0 max-w-full break-words text-sm font-medium">{app.name}</p>
                                                <Badge variant="outline">{humanizeEnum(app.category)}</Badge>
                                                {app.installStatus && (
                                                    <Badge variant="outline" className={STATUS_BADGE[app.installStatus] ?? ""}>{plainStatus(app.installStatus)}</Badge>
                                                )}
                                            </div>
                                            <p className="text-xs text-muted-foreground">by {app.vendorName || app.ownerTenantName}</p>
                                            {app.description && <p className="text-xs text-muted-foreground">{app.description}</p>}
                                            <p className="text-xs text-muted-foreground">
                                                Modules: {app.supportedModules.length ? app.supportedModules.join(", ") : "none"}
                                            </p>
                                            {app.pricingNotes && <p className="text-xs text-muted-foreground">Pricing: {app.pricingNotes}</p>}
                                            {app.docsUrl && (
                                                <a href={app.docsUrl} target="_blank" rel="noreferrer" className="text-xs text-primary underline">
                                                    Documentation
                                                </a>
                                            )}
                                        </div>
                                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                            {app.installId ? (
                                                <>
                                                    <Badge variant="secondary">Already requested</Badge>
                                                    <Button variant="outline" size="sm" onClick={() => setDetailFor(app)}>
                                                        <Info className="size-3.5" />
                                                        Details
                                                    </Button>
                                                </>
                                            ) : (
                                                <Button size="sm" disabled={installingId === app.id} onClick={() => requestInstallFromCatalog(app)}>
                                                    <Plus className="size-3.5" />
                                                    Request install
                                                </Button>
                                            )}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </Card>
                    )}
                </div> },
            ]} />}

            <AppDetailDialog app={detailFor} onClose={() => setDetailFor(null)} />

            <StandardDialog
                open={isRegistering}
                onClose={() => setIsRegistering(false)}
                title="Register app"
                maxWidth="md"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setIsRegistering(false)}>Cancel</Button>
                        <Button onClick={handleRegister} disabled={!form.name.trim() || saving}>{saving ? "Registering…" : "Register"}</Button>
                    </>
                }
            >
                <div className="space-y-3">
                    <div className="grid gap-3 sm:grid-cols-3">
                        <div className="space-y-1.5 sm:col-span-2">
                            <Label htmlFor="marketplace-name-1">Name</Label>
                            <Input id="marketplace-name-1" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Internal Slack Notifier" />
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor="marketplace-category-1">Category</Label>
                            <Select value={form.category} onValueChange={(value) => setForm({ ...form, category: value })}>
                                <SelectTrigger id="marketplace-category-1" className="w-full"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    {CATEGORIES.map((c) => <SelectItem key={c} value={c}>{humanizeEnum(c)}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="marketplace-description-1">Description</Label>
                        <Textarea id="marketplace-description-1" rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
                    </div>

                    <fieldset className="min-w-0 space-y-2 rounded-lg border p-3">
                        <legend className="px-1 text-sm font-medium">Events sent to the app</legend>
                        <div className="space-y-1.5">
                            <Label htmlFor="marketplace-webhook-url-optional-1">Webhook URL (optional)</Label>
                            <Input id="marketplace-webhook-url-optional-1" value={form.webhookUrl} onChange={(e) => setForm({ ...form, webhookUrl: e.target.value })} placeholder="https://example.com/webhooks/crm" />
                        </div>
                        <div role="group" aria-label="Event subscriptions" className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2 md:grid-cols-3">
                            {EVENT_TYPES.map((eventType) => (
                                <label key={eventType} title={eventType} className="flex min-w-0 items-center gap-2 text-sm">
                                    <Checkbox
                                        checked={form.eventSubscriptions.includes(eventType)}
                                        onCheckedChange={(checked) => toggleEvent(eventType, !!checked)}
                                    />
                                    <span className="min-w-0 truncate">{webhookEventLabel(eventType)}</span>
                                </label>
                            ))}
                        </div>
                    </fieldset>

                    <fieldset className="min-w-0 space-y-2 rounded-lg border p-3">
                        <legend className="px-1 text-sm font-medium">What the app may read or change</legend>
                        <div className="grid min-w-0 gap-x-6 gap-y-1 sm:grid-cols-2">
                            {PERMISSION_MODULES.map((moduleKey) => {
                                const scope = form.permissions[moduleKey];
                                const moduleLabel = humanizeEnum(moduleKey);
                                return (
                                    <div key={moduleKey} className="flex min-h-8 min-w-0 items-center justify-between gap-2">
                                        <label className="flex min-w-0 items-center gap-2 text-sm">
                                            <Checkbox checked={!!scope} onCheckedChange={(checked) => togglePermission(moduleKey, !!checked)} />
                                            <span className="min-w-0 truncate">{moduleLabel}</span>
                                            {scope === "write" && SENSITIVE_MODULES.has(moduleKey) && (
                                                <Badge variant="outline" className="border-status-warning bg-status-warning text-xs text-status-warning-foreground">
                                                    Sensitive
                                                </Badge>
                                            )}
                                        </label>
                                        {scope && (
                                            <Select value={scope} onValueChange={(value) => togglePermission(moduleKey, true, value as ModuleScope)}>
                                                <SelectTrigger aria-label={`Access to ${moduleLabel}`} className="w-28 shrink-0"><SelectValue /></SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value="read">Read</SelectItem>
                                                    <SelectItem value="write">Write</SelectItem>
                                                </SelectContent>
                                            </Select>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                        {Object.entries(form.permissions).some(([m, s]) => s === "write" && SENSITIVE_MODULES.has(m)) && (
                            <Alert variant="destructive">
                                <ShieldOff />
                                <AlertDescription>
                                    This app is requesting write access to sensitive modules. Review carefully before approving.
                                </AlertDescription>
                            </Alert>
                        )}
                    </fieldset>

                    {/* Rarely needed, so folded away; anything typed here is still sent when it is closed. */}
                    <details className="group rounded-lg border">
                        <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                            <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden />
                            More options
                            <span className="font-normal text-muted-foreground">Sign-in redirects, version and what the app needs</span>
                        </summary>
                        <div className="grid gap-3 border-t p-3 sm:grid-cols-2">
                            <div className="space-y-1.5">
                                <Label htmlFor="marketplace-redirect-urls-one-per-line-optional-1">Redirect URLs (one per line, optional)</Label>
                                <Textarea id="marketplace-redirect-urls-one-per-line-optional-1" rows={2} value={form.redirectUrlsText} onChange={(e) => setForm({ ...form, redirectUrlsText: e.target.value })} />
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="marketplace-required-contract-version-1">Required contract version</Label>
                                <Input id="marketplace-required-contract-version-1"
                                    value={form.requiredContractVersion}
                                    onChange={(e) => setForm({ ...form, requiredContractVersion: e.target.value })}
                                    placeholder="1.0"
                                />
                                <p className="text-xs text-muted-foreground">The connector contract version this app was built against. This workspace currently runs v1.0.</p>
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="marketplace-depends-on-app-ids-one-per-line-optional-1">Depends on app IDs (one per line, optional)</Label>
                                <Textarea id="marketplace-depends-on-app-ids-one-per-line-optional-1"
                                    rows={2}
                                    value={form.dependsOnAppIdsText}
                                    onChange={(e) => setForm({ ...form, dependsOnAppIdsText: e.target.value })}
                                    placeholder="IDs of apps that must already be installed"
                                />
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="marketplace-required-crm-modules-one-key-per-line-optional-1">Required CRM modules (one key per line, optional)</Label>
                                <Textarea id="marketplace-required-crm-modules-one-key-per-line-optional-1"
                                    rows={2}
                                    value={form.requiredModuleKeysText}
                                    onChange={(e) => setForm({ ...form, requiredModuleKeysText: e.target.value })}
                                    placeholder="e.g. SERVICE_DESK"
                                />
                            </div>
                        </div>
                    </details>
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!actionsFor}
                onClose={() => setActionsFor(null)}
                title={`App actions: ${actionsFor?.name ?? ""}`}
                maxWidth="md"
                actions={<Button variant="outline" onClick={() => setActionsFor(null)}>Close</Button>}
            >
                <div className="space-y-4 py-2">
                    <p className="text-xs text-muted-foreground">
                        Actions this app exposes for other workspaces&apos; automation builders to call, gated by the &quot;automations&quot; write permission grant on each install. Every call is logged to the runtime audit log below.
                    </p>
                    {loadingActions ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : (
                        <div className="space-y-2">
                            {actions.length === 0 && <p className="text-sm text-muted-foreground">No actions defined yet.</p>}
                            {actions.map((action) => (
                                <div key={action.id} className="rounded-lg border p-2.5">
                                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                                        <div>
                                            <p className="text-sm font-medium">{action.name} <span className="text-xs text-muted-foreground">({action.key})</span></p>
                                            {action.description && <p className="text-xs text-muted-foreground">{action.description}</p>}
                                            <p className="text-xs text-muted-foreground">{(action.inputSchema ?? []).length} input field(s)</p>
                                        </div>
                                        <Button aria-label="Remove" variant="ghost" size="icon-sm" onClick={() => deleteAction(action.id)}>
                                            <Trash2 className="size-3.5" />
                                        </Button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}

                    <div className="space-y-2 border-t pt-3">
                        <Label htmlFor="marketplace-add-action-1">Add action</Label>
                        <div className="grid gap-2 sm:grid-cols-2">
                            <Input id="marketplace-add-action-1" placeholder="key (e.g. send_slack_message)" value={newActionForm.key} onChange={(e) => setNewActionForm({ ...newActionForm, key: e.target.value })} />
                            <Input aria-label="Display name" placeholder="Display name" value={newActionForm.name} onChange={(e) => setNewActionForm({ ...newActionForm, name: e.target.value })} />
                        </div>
                        <Textarea aria-label="Description (optional)" rows={2} placeholder="Description (optional)" value={newActionForm.description} onChange={(e) => setNewActionForm({ ...newActionForm, description: e.target.value })} />
                        <Label className="text-xs">Input fields</Label>
                        {newActionForm.inputSchema.map((field, index) => (
                            <div key={index} className="flex flex-wrap items-center gap-1.5">
                                <Input aria-label="Key" className="w-32" placeholder="key" value={field.key} onChange={(e) => setNewActionForm((f) => ({ ...f, inputSchema: f.inputSchema.map((it, i) => (i === index ? { ...it, key: e.target.value } : it)) }))} />
                                <Input aria-label="Label" className="w-32" placeholder="label" value={field.label} onChange={(e) => setNewActionForm((f) => ({ ...f, inputSchema: f.inputSchema.map((it, i) => (i === index ? { ...it, label: e.target.value } : it)) }))} />
                                <Select value={field.type} onValueChange={(v) => setNewActionForm((f) => ({ ...f, inputSchema: f.inputSchema.map((it, i) => (i === index ? { ...it, type: v } : it)) }))}>
                                    <SelectTrigger aria-label="Field type" className="w-28"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="text">Text</SelectItem>
                                        <SelectItem value="number">Number</SelectItem>
                                        <SelectItem value="select">Dropdown</SelectItem>
                                    </SelectContent>
                                </Select>
                                {field.type === "select" && (
                                    <Input aria-label="Options, separated by commas" className="w-40" placeholder="options, comma-separated" value={field.options} onChange={(e) => setNewActionForm((f) => ({ ...f, inputSchema: f.inputSchema.map((it, i) => (i === index ? { ...it, options: e.target.value } : it)) }))} />
                                )}
                                <label className="flex min-w-0 flex-wrap items-center gap-1 text-xs">
                                    <Checkbox checked={field.required} onCheckedChange={(checked) => setNewActionForm((f) => ({ ...f, inputSchema: f.inputSchema.map((it, i) => (i === index ? { ...it, required: !!checked } : it)) }))} />
                                    Required
                                </label>
                                <Button variant="ghost" size="sm" onClick={() => setNewActionForm((f) => ({ ...f, inputSchema: f.inputSchema.filter((_, i) => i !== index) }))}>Remove</Button>
                            </div>
                        ))}
                        <Button variant="outline" size="sm" onClick={() => setNewActionForm((f) => ({ ...f, inputSchema: [...f.inputSchema, { key: "", label: "", type: "text", required: false, options: "" }] }))}>
                            <Plus className="size-3.5" />
                            Add input field
                        </Button>
                        <div>
                            <Button size="sm" disabled={savingAction || !newActionForm.key.trim() || !newActionForm.name.trim()} onClick={createAction}>
                                {savingAction ? "Saving…" : "Add action"}
                            </Button>
                        </div>
                    </div>
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!reportsFor}
                onClose={() => setReportsFor(null)}
                title={`App reports: ${reportsFor?.name ?? ""}`}
                maxWidth="md"
                actions={<Button variant="outline" onClick={() => setReportsFor(null)}>Close</Button>}
            >
                <div className="space-y-4 py-2">
                    <p className="text-xs text-muted-foreground">
                        Report datasets this app exposes, gated by the &quot;reports&quot; read/write permission grant on each install. Data is cached for each report&apos;s own TTL rather than fetched live on every view.
                    </p>
                    {loadingReports ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : (
                        <div className="space-y-2">
                            {reports.length === 0 && <p className="text-sm text-muted-foreground">No reports defined yet.</p>}
                            {reports.map((report) => (
                                <div key={report.id} className="rounded-lg border p-2.5">
                                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                                        <div>
                                            <p className="text-sm font-medium">{report.name} <span className="text-xs text-muted-foreground">({report.key})</span></p>
                                            {report.description && <p className="text-xs text-muted-foreground">{report.description}</p>}
                                            <p className="text-xs text-muted-foreground">{(report.columnSchema ?? []).length} column(s) -- cached {report.cacheTtlMinutes}m</p>
                                        </div>
                                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                            <Button variant="outline" size="sm" onClick={() => reportsFor && viewReportData(reportsFor.id, report.key, report.name)}>
                                                Preview data
                                            </Button>
                                            <Button aria-label="Remove" variant="ghost" size="icon-sm" onClick={() => deleteReport(report.id)}>
                                                <Trash2 className="size-3.5" />
                                            </Button>
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}

                    <div className="space-y-2 border-t pt-3">
                        <Label htmlFor="marketplace-add-report-1">Add report</Label>
                        <div className="grid gap-2 sm:grid-cols-3">
                            <Input id="marketplace-add-report-1" placeholder="key (e.g. usage_summary)" value={newReportForm.key} onChange={(e) => setNewReportForm({ ...newReportForm, key: e.target.value })} />
                            <Input aria-label="Display name" placeholder="Display name" value={newReportForm.name} onChange={(e) => setNewReportForm({ ...newReportForm, name: e.target.value })} />
                            <Input aria-label="Cache TTL (minutes)" type="number" placeholder="Cache TTL (minutes)" value={newReportForm.cacheTtlMinutes} onChange={(e) => setNewReportForm({ ...newReportForm, cacheTtlMinutes: Number(e.target.value) || 15 })} />
                        </div>
                        <Textarea aria-label="Description (optional)" rows={2} placeholder="Description (optional)" value={newReportForm.description} onChange={(e) => setNewReportForm({ ...newReportForm, description: e.target.value })} />
                        <Label className="text-xs">Columns</Label>
                        {newReportForm.columnSchema.map((column, index) => (
                            <div key={index} className="flex flex-wrap items-center gap-1.5">
                                <Input aria-label="Key" className="w-32" placeholder="key" value={column.key} onChange={(e) => setNewReportForm((f) => ({ ...f, columnSchema: f.columnSchema.map((it, i) => (i === index ? { ...it, key: e.target.value } : it)) }))} />
                                <Input aria-label="Label" className="w-32" placeholder="label" value={column.label} onChange={(e) => setNewReportForm((f) => ({ ...f, columnSchema: f.columnSchema.map((it, i) => (i === index ? { ...it, label: e.target.value } : it)) }))} />
                                <Input aria-label="Type" className="w-24" placeholder="type" value={column.type} onChange={(e) => setNewReportForm((f) => ({ ...f, columnSchema: f.columnSchema.map((it, i) => (i === index ? { ...it, type: e.target.value } : it)) }))} />
                                <Button variant="ghost" size="sm" onClick={() => setNewReportForm((f) => ({ ...f, columnSchema: f.columnSchema.filter((_, i) => i !== index) }))}>Remove</Button>
                            </div>
                        ))}
                        <Button variant="outline" size="sm" onClick={() => setNewReportForm((f) => ({ ...f, columnSchema: [...f.columnSchema, { key: "", label: "", type: "text" }] }))}>
                            <Plus className="size-3.5" />
                            Add column
                        </Button>
                        <div>
                            <Button size="sm" disabled={savingReport || !newReportForm.key.trim() || !newReportForm.name.trim()} onClick={createReport}>
                                {savingReport ? "Saving…" : "Add report"}
                            </Button>
                        </div>
                    </div>
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!reportDataFor}
                onClose={() => { setReportDataFor(null); setReportData(null); }}
                title={`Report data: ${reportDataFor?.name ?? ""}`}
                maxWidth="md"
                actions={
                    <>
                        <Button variant="outline" onClick={() => reportDataFor && viewReportData(reportDataFor.appId, reportDataFor.key, reportDataFor.name, true)}>Refresh now</Button>
                        <Button onClick={() => { setReportDataFor(null); setReportData(null); }}>Close</Button>
                    </>
                }
            >
                <div className="space-y-2 py-2">
                    {loadingReportData ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : reportData ? (
                        <>
                            <p className="text-xs text-muted-foreground">
                                {reportData.status === "OK" ? `Fetched ${formatWorkspaceRelativeTime(reportData.fetchedAt)}` : `Error: ${reportData.errorMessage}`}
                            </p>
                            {reportData.rows.length === 0 ? (
                                <p className="text-sm text-muted-foreground">No rows returned.</p>
                            ) : (
                                <div className="overflow-auto rounded-lg border">
                                    <table className="w-full text-xs">
                                        <thead className="bg-muted">
                                            <tr>
                                                {(reportData.columnSchema.length ? reportData.columnSchema : Object.keys(reportData.rows[0]).map((k) => ({ key: k, label: k }))).map((column) => (
                                                    <th key={column.key} className="p-2 text-left font-medium">{column.label}</th>
                                                ))}
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {reportData.rows.map((row, index) => (
                                                <tr key={index} className="border-t">
                                                    {(reportData.columnSchema.length ? reportData.columnSchema : Object.keys(row).map((k) => ({ key: k, label: k }))).map((column) => (
                                                        <td key={column.key} className="p-2">{String(row[column.key] ?? "")}</td>
                                                    ))}
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                        </>
                    ) : null}
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!revealedSecret}
                onClose={() => setRevealedSecret(null)}
                title="App credentials"
                maxWidth="sm"
                actions={<Button onClick={() => setRevealedSecret(null)}>Done</Button>}
            >
                <div className="space-y-3 py-2">
                    <Alert variant="destructive">
                        <History />
                        <AlertDescription>These secrets are shown once for &quot;{revealedSecret?.appName}&quot;. Copy them now -- they can&apos;t be retrieved again (only rotated).</AlertDescription>
                    </Alert>
                    <div className="space-y-1.5">
                        <Label>API secret</Label>
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <code className="flex-1 truncate rounded-md border bg-muted px-2 py-1.5 text-xs">{revealedSecret?.secret}</code>
                            <Button aria-label="Copy" variant="outline" size="icon-sm" onClick={() => revealedSecret && navigator.clipboard.writeText(revealedSecret.secret)}>
                                <Copy className="size-3.5" />
                            </Button>
                        </div>
                    </div>
                    {revealedSecret?.signingSecret && (
                        <div className="space-y-1.5">
                            <Label>Webhook signing secret</Label>
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <code className="flex-1 truncate rounded-md border bg-muted px-2 py-1.5 text-xs">{revealedSecret.signingSecret}</code>
                                <Button variant="outline" size="icon-sm" aria-label="Copy webhook signing secret" onClick={() => revealedSecret.signingSecret && navigator.clipboard.writeText(revealedSecret.signingSecret)}>
                                    <Copy className="size-3.5" />
                                </Button>
                            </div>
                        </div>
                    )}
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!healthFor}
                onClose={() => setHealthFor(null)}
                title={`Health and usage: ${healthFor?.name ?? ""}`}
                maxWidth="md"
                actions={<Button variant="outline" onClick={() => setHealthFor(null)}>Close</Button>}
            >
                <div className="space-y-4 py-2">
                    {loadingHealth ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : health ? (
                        <>
                            <div className="grid min-w-0 grid-cols-1 sm:grid-cols-2 gap-3 sm:grid-cols-4">
                                <div>
                                    <p className="text-xs text-muted-foreground">Status</p>
                                    <Badge variant="outline" className={HEALTH_STATUS_BADGE[health.status] ?? ""}>{plainStatus(health.status)}</Badge>
                                </div>
                                <div>
                                    <p className="text-xs text-muted-foreground">Waiting to send</p>
                                    <p className="text-sm font-medium">{health.queueBacklog}</p>
                                </div>
                                <div>
                                    <p className="text-xs text-muted-foreground">Last success</p>
                                    <p className="text-sm font-medium">{health.lastSuccessAt ? formatWorkspaceRelativeTime(health.lastSuccessAt) : "Never"}</p>
                                </div>
                                <div>
                                    <p className="text-xs text-muted-foreground">Credential age</p>
                                    <p className="text-sm font-medium">{health.staleCredential ? "Stale (90+ days)" : "Fresh"}</p>
                                </div>
                            </div>
                            {health.lastError && (
                                <Alert variant="destructive">
                                    <Activity />
                                    <AlertDescription>{health.lastError}</AlertDescription>
                                </Alert>
                            )}
                            {health.possibleProviderOutage && (
                                <Alert>
                                    <Activity />
                                    <AlertDescription>
                                        Possible provider-wide outage; {health.affectedAppCount - 1} other app{health.affectedAppCount - 1 === 1 ? "" : "s"} on the same
                                        webhook host {health.affectedAppCount - 1 === 1 ? "is" : "are"} also failing right now. This may not be specific to this app.
                                    </AlertDescription>
                                </Alert>
                            )}
                            <div className="space-y-1.5">
                                <Label htmlFor="marketplace-daily-delivery-limit-blank-unlimited-1">Daily delivery limit (blank = unlimited)</Label>
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                    <Input id="marketplace-daily-delivery-limit-blank-unlimited-1" type="number" min={1} value={limitDraft} onChange={(e) => setLimitDraft(e.target.value)} placeholder="Unlimited" className="w-32" />
                                    <Button size="sm" disabled={savingLimit} onClick={saveLimit}>Save</Button>
                                </div>
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="marketplace-inbound-api-rate-limit-requests-minute-1">Inbound API rate limit (requests/minute)</Label>
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                    <Input id="marketplace-inbound-api-rate-limit-requests-minute-1" type="number" min={1} value={rateLimitDraft} onChange={(e) => setRateLimitDraft(e.target.value)} placeholder="60" className="w-32" />
                                    <Button size="sm" disabled={savingRateLimit} onClick={saveRateLimit}>Save</Button>
                                </div>
                            </div>
                            <div className="space-y-1.5">
                                <Label>Usage (last 14 days)</Label>
                                {usage.length === 0 ? (
                                    <p className="text-xs text-muted-foreground">No usage recorded yet.</p>
                                ) : (
                                    <div className="max-h-48 space-y-1 overflow-y-auto text-xs">
                                        {usage.map((day) => (
                                            <div key={day.date} className="flex min-w-0 flex-wrap items-center justify-between rounded border px-2 py-1">
                                                <span>{day.date}</span>
                                                <span className="text-muted-foreground">
                                                    {day.webhookDeliveryCount} deliveries -- {day.errorCount} errors
                                                </span>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        </>
                    ) : null}
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!contractFor}
                onClose={() => setContractFor(null)}
                title={`Connection details for developers: ${contractFor?.name ?? ""}`}
                maxWidth="md"
                actions={<Button variant="outline" onClick={() => setContractFor(null)}>Close</Button>}
            >
                <div className="space-y-2 py-2">
                    <p className="text-xs text-muted-foreground">
                        For the person building the integration: how this app signs in to the CRM, and how it can check that a webhook really came from this workspace.
                    </p>
                    {loadingContract ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : contract ? (
                        <pre className="max-h-96 overflow-auto rounded-lg border bg-muted p-3 text-xs">{JSON.stringify(contract, null, 2)}</pre>
                    ) : null}
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!versionsFor}
                onClose={() => setVersionsFor(null)}
                title={`Version history: ${versionsFor?.name ?? ""}`}
                maxWidth="md"
                actions={<Button variant="outline" onClick={() => setVersionsFor(null)}>Close</Button>}
            >
                <div className="space-y-2 py-2">
                    <p className="text-xs text-muted-foreground">
                        Every edit makes a new version. Going back to an older approved version publishes its settings again as the newest version.
                    </p>
                    {loadingVersions ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : versions.length === 0 ? (
                        <p className="text-sm text-muted-foreground">No versions yet.</p>
                    ) : (
                        <div className="divide-y rounded-lg border">
                            {versions.map((v) => (
                                <div key={v.id} className="flex flex-wrap items-center justify-between gap-2 p-2.5">
                                    <div>
                                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                                            <p className="text-sm font-medium">Version {v.version}</p>
                                            <Badge variant="outline" className={v.approvalStatus === "APPROVED" ? "border-status-success bg-status-success text-status-success-foreground" : v.approvalStatus === "REJECTED" ? "border-destructive/30 bg-destructive/10 text-destructive" : "border-status-warning bg-status-warning text-status-warning-foreground"}>
                                                {v.approvalStatus}
                                            </Badge>
                                        </div>
                                        {v.changeNotes && <p className="text-xs text-muted-foreground">{v.changeNotes}</p>}
                                        {v.rejectedReason && <p className="text-xs text-destructive">Rejected: {v.rejectedReason}</p>}
                                        <p className="text-xs text-muted-foreground">{formatWorkspaceRelativeTime(v.createdAt)}</p>
                                    </div>
                                    {v.approvalStatus === "APPROVED" && (
                                        <Button variant="outline" size="sm" disabled={rollingBackVersion === v.version} onClick={() => rollbackTo(v.version)}>
                                            <History className="size-3.5" />
                                            Roll back to this
                                        </Button>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!syncFor}
                onClose={() => setSyncFor(null)}
                title={`Sync settings: ${syncFor?.name ?? ""}`}
                maxWidth="md"
                actions={<Button variant="outline" onClick={() => setSyncFor(null)}>Close</Button>}
            >
                <div className="space-y-4 py-2">
                    {loadingSync ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : syncConfig ? (
                        <>
                            <div className="grid min-w-0 grid-cols-1 sm:grid-cols-2 gap-3">
                                <div className="space-y-1.5">
                                    <Label htmlFor="marketplace-sync-direction-1">Sync direction</Label>
                                    <Select value={syncConfig.syncDirection} onValueChange={(v) => saveSyncConfig({ syncDirection: v as SyncConfig["syncDirection"] })}>
                                        <SelectTrigger id="marketplace-sync-direction-1"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="CRM_TO_APP">CRM to app</SelectItem>
                                            <SelectItem value="APP_TO_CRM">App to CRM</SelectItem>
                                            <SelectItem value="BIDIRECTIONAL">Bidirectional</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="marketplace-conflict-resolution-1">Conflict resolution</Label>
                                    <Select value={syncConfig.conflictResolution} onValueChange={(v) => saveSyncConfig({ conflictResolution: v as SyncConfig["conflictResolution"] })}>
                                        <SelectTrigger id="marketplace-conflict-resolution-1"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="CRM_WINS">CRM wins</SelectItem>
                                            <SelectItem value="APP_WINS">App wins</SelectItem>
                                            <SelectItem value="NEWEST_WINS">Newest wins</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="marketplace-sync-cadence-minutes-blank-manual-only-1">Sync cadence (minutes, blank = manual only)</Label>
                                    <Input id="marketplace-sync-cadence-minutes-blank-manual-only-1"
                                        type="number"
                                        min={1}
                                        defaultValue={syncConfig.syncCadenceMinutes ?? ""}
                                        onBlur={(e) => saveSyncConfig({ syncCadenceMinutes: e.target.value ? Number(e.target.value) : null })}
                                        placeholder="Manual only"
                                    />
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="marketplace-default-owner-user-id-optional-1">Default owner (user ID, optional)</Label>
                                    <Input id="marketplace-default-owner-user-id-optional-1"
                                        defaultValue={syncConfig.defaultOwnerId ?? ""}
                                        onBlur={(e) => saveSyncConfig({ defaultOwnerId: e.target.value || null })}
                                        placeholder="No default owner"
                                    />
                                </div>
                            </div>
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <Checkbox aria-label="Notify on sync failure" checked={syncConfig.notifyOnFailure} onCheckedChange={(checked) => saveSyncConfig({ notifyOnFailure: !!checked })} disabled={savingSyncConfig} />
                                <Label className="font-normal">Notify on sync failure</Label>
                            </div>
                            <div className="space-y-1.5">
                                <Label>Enabled modules</Label>
                                <div className="flex min-w-0 flex-wrap gap-4">
                                    {SYNC_MODULES.map((moduleKey) => (
                                        <div key={moduleKey} className="flex min-w-0 flex-wrap items-center gap-2">
                                            <Checkbox aria-label={moduleKey}
                                                checked={syncConfig.enabledModules.includes(moduleKey)}
                                                onCheckedChange={(checked) => {
                                                    const next = checked
                                                        ? [...syncConfig.enabledModules, moduleKey]
                                                        : syncConfig.enabledModules.filter((m) => m !== moduleKey);
                                                    saveSyncConfig({ enabledModules: next });
                                                }}
                                            />
                                            <Label className="font-normal capitalize">{moduleKey}</Label>
                                        </div>
                                    ))}
                                </div>
                            </div>

                            {syncConfig.lastSyncedAt && (
                                <Alert variant={syncConfig.lastSyncStatus === "FAILED" ? "destructive" : "default"}>
                                    <AlertDescription>
                                        {/* The time says how far the app has everything; a run that fails doesn't move it. */}
                                        {new Date(syncConfig.lastSyncedAt).getFullYear() < 2000
                                            ? "Sending every record to the app, oldest first."
                                            : syncConfig.lastSyncStatus === "OK" && syncConfig.lastSyncError === "MORE_TO_SEND"
                                                ? `Catching up: the app has every change up to ${formatWorkspaceRelativeTime(syncConfig.lastSyncedAt)}. The rest follows, 1,000 records a minute.`
                                                : `The app has every change up to ${formatWorkspaceRelativeTime(syncConfig.lastSyncedAt)}.`}
                                        {syncConfig.lastSyncStatus === "FAILED" ? ` The last try failed${syncConfig.lastSyncError ? `: ${syncConfig.lastSyncError}` : ""}. It is tried again.` : ""}
                                    </AlertDescription>
                                </Alert>
                            )}

                            <div className="space-y-2 border-t pt-3">
                                <div className="flex min-w-0 flex-wrap items-center justify-between">
                                    <Label htmlFor="marketplace-field-mappings-1">Field mappings</Label>
                                    <Select value={mappingModule} onValueChange={(v) => switchMappingModule(v as "leads" | "opportunities")}>
                                        <SelectTrigger id="marketplace-field-mappings-1" className="w-40"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            {SYNC_MODULES.map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}
                                        </SelectContent>
                                    </Select>
                                </div>
                                {mappingDraft.map((mapping, index) => (
                                    <div key={index} className="flex min-w-0 flex-wrap items-center gap-2">
                                        <Select value={mapping.crmField} onValueChange={(v) => setMappingDraft((d) => d.map((m, i) => (i === index ? { ...m, crmField: v } : m)))}>
                                            <SelectTrigger aria-label="CRM field" className="w-full sm:w-64"><SelectValue placeholder="CRM field" /></SelectTrigger>
                                            <SelectContent>
                                                {MAPPABLE_FIELDS_BY_MODULE[mappingModule].map((f) => <SelectItem key={f} value={f}>{MARKETPLACE_PHONE_FIELD_LABELS[f] ?? f}</SelectItem>)}
                                            </SelectContent>
                                        </Select>
                                        {mapping.crmField === "phone" && <div className="max-w-xs"><PhoneFormatSelect value={mapping.phoneFormat ?? "DASHED"} onChange={phoneFormat => setMappingDraft(d => d.map((m, i) => i === index ? { ...m, phoneFormat } : m))} /></div>}
                                        <span className="text-xs text-muted-foreground">maps to</span>
                                        <Input aria-label="App field name"
                                            className="w-40"
                                            value={mapping.appField}
                                            onChange={(e) => setMappingDraft((d) => d.map((m, i) => (i === index ? { ...m, appField: e.target.value } : m)))}
                                            placeholder="App field name"
                                        />
                                        <Button variant="ghost" size="sm" onClick={() => setMappingDraft((d) => d.filter((_, i) => i !== index))}>Remove</Button>
                                    </div>
                                ))}
                                {mappingModule === "leads" && <PhoneTokenHelp context="marketplaceMapping" />}
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                    <Button variant="outline" size="sm" onClick={() => setMappingDraft((d) => [...d, { crmField: MAPPABLE_FIELDS_BY_MODULE[mappingModule][0], appField: "" }])}>
                                        <Plus className="size-3.5" />
                                        Add mapping
                                    </Button>
                                    <Button size="sm" disabled={savingMappings} onClick={saveMappings}>Save mappings</Button>
                                </div>
                            </div>

                            <div className="space-y-2 border-t pt-3">
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                    <Button size="sm" disabled={runningSync} onClick={runSyncNow}>Sync now</Button>
                                    <Button variant="outline" size="sm" onClick={runDryRun}>Dry run</Button>
                                    {syncConfig.syncDirection !== "APP_TO_CRM" ? <Button variant="outline" size="sm" onClick={sendEverything}>Send everything</Button> : null}
                                </div>
                                <p className="text-xs text-muted-foreground">A sync sends the records changed since the last one. Records from before the app was connected go only with &quot;Send everything&quot;.</p>
                                {dryRunResult && (
                                    <pre className="max-h-48 overflow-auto rounded-lg border bg-muted p-2 text-xs">{JSON.stringify(dryRunResult, null, 2)}</pre>
                                )}
                                <Label>Recent runs</Label>
                                {syncRuns.length === 0 ? (
                                    <p className="text-xs text-muted-foreground">No sync runs yet.</p>
                                ) : (
                                    <div className="max-h-40 space-y-1 overflow-y-auto text-xs">
                                        {syncRuns.map((run) => (
                                            <div key={run.id} className="flex min-w-0 flex-wrap items-center justify-between rounded border px-2 py-1">
                                                <span>{formatWorkspaceRelativeTime(run.createdAt)} -- {run.recordsSynced} records</span>
                                                <Badge variant={run.status === "SUCCESS" ? "outline" : "destructive"}>{plainStatus(run.status)}</Badge>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        </>
                    ) : null}
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!deliveriesFor}
                onClose={() => setDeliveriesFor(null)}
                title={`Deliveries: ${deliveriesFor?.name ?? ""}`}
                maxWidth="md"
                actions={<Button variant="outline" onClick={() => setDeliveriesFor(null)}>Close</Button>}
            >
                <div className="space-y-2 py-2">
                    {deliveriesFor && (
                        <div className="flex justify-end gap-2">
                            <Button variant="ghost" size="sm" asChild>
                                <a href={`/api/marketplace/apps/${deliveriesFor.id}/deliveries/export`}>
                                    <Download className="size-3.5" />
                                    Export CSV
                                </a>
                            </Button>
                            <Button variant="ghost" size="sm" asChild>
                                <a href={`/api/marketplace/apps/${deliveriesFor.id}/support-bundle`}>
                                    <Download className="size-3.5" />
                                    Support bundle
                                </a>
                            </Button>
                        </div>
                    )}
                    {loadingDeliveries ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : deliveries.length === 0 ? (
                        <p className="text-sm text-muted-foreground">No deliveries yet. This app receives a delivery whenever it&apos;s subscribed to an event that fires.</p>
                    ) : (
                        deliveries.map((delivery) => (
                            <div key={delivery.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border p-2.5 text-xs">
                                <div>
                                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                                        <span className="font-medium">{eventLabel(delivery.eventType)}</span>
                                        <Badge variant="outline" className={DELIVERY_STATUS_BADGE[delivery.status] ?? ""}>{plainStatus(delivery.status)}</Badge>
                                        {delivery.attempts > 0 && <span className="text-muted-foreground">{delivery.attempts === 1 ? "1 try" : `${delivery.attempts} tries`}</span>}
                                    </div>
                                    <p className="text-muted-foreground">
                                        {formatWorkspaceRelativeTime(delivery.createdAt)}
                                        {delivery.httpStatus ? ` · HTTP ${delivery.httpStatus}` : ""}
                                        {delivery.latencyMs != null ? ` · ${delivery.latencyMs} ms` : ""}
                                        {delivery.error ? ` · ${delivery.error}` : ""}
                                    </p>
                                </div>
                                {["DELIVERED", "FAILED", "CANCELLED"].includes(delivery.status) && (
                                    <Button variant="outline" size="sm" disabled={replayingId === delivery.id} onClick={() => replayDelivery(delivery.id)}>
                                        <RefreshCw className="size-3.5" />
                                        Replay
                                    </Button>
                                )}
                            </div>
                        ))
                    )}
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!testEventFor}
                onClose={() => setTestEventFor(null)}
                title={`Test event: ${testEventFor?.name ?? ""}`}
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setTestEventFor(null)}>Close</Button>
                        <Button onClick={sendTestEvent} disabled={sendingTestEvent}>{sendingTestEvent ? "Sending…" : "Send test event"}</Button>
                    </>
                }
            >
                <div className="space-y-3 py-2">
                    <p className="text-sm text-muted-foreground">
                        Sends a real, signed sample payload to this app&apos;s webhook URL right now (not written to the delivery
                        log) so you can confirm the endpoint and signature verification work before real events start flowing.
                    </p>
                    {testEventResult && (
                        <>
                            <Alert variant={testEventResult.error ? "destructive" : "default"}>
                                {testEventResult.error ? <ShieldOff /> : <ShieldCheck />}
                                <AlertDescription>
                                    {testEventResult.error ? testEventResult.error : `Delivered · HTTP ${testEventResult.httpStatus}`}
                                </AlertDescription>
                            </Alert>
                            <div className="space-y-1.5">
                                <Label>Request</Label>
                                <code className="block max-h-40 overflow-y-auto whitespace-pre-wrap break-all rounded-md border bg-muted px-2 py-1.5 text-xs">
                                    {`POST ${testEventResult.request.url}\n${Object.entries(testEventResult.request.headers).map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${testEventResult.request.body}`}
                                </code>
                            </div>
                            {testEventResult.responseBody && (
                                <div className="space-y-1.5">
                                    <Label>Response</Label>
                                    <code className="block max-h-32 overflow-y-auto whitespace-pre-wrap break-all rounded-md border bg-muted px-2 py-1.5 text-xs">
                                        {testEventResult.responseBody}
                                    </code>
                                </div>
                            )}
                        </>
                    )}
                </div>
            </StandardDialog>
        </div>
    );
}
