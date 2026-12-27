"use client";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { MODULE_AVAILABILITY_NOTES } from "@/lib/module-availability";
import { MODULE_COVERAGE_NOTES } from "@/lib/tenant-provisioning";
import { dependencyViolations, moduleChangeBlockedReason, requiredModules } from "@/lib/module-dependencies";

import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { SettingsSections } from "@/components/layout/settings-sections";
import { WorkspaceBrandingEditor } from "@/components/brand/workspace-branding-editor";
import { ErrorState } from "@/components/common/error-state";
import { PageHeader } from "@/components/layout/page-header";
import { StatusBadge } from "@/components/common/status-badge";
import { useRecordTitle } from "@/components/app-states/page-title";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatWorkspaceDate, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { UserCog, Flag, LayoutGrid, Search, ShieldOff, ShieldCheck, Wrench, FlaskConical } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { useAuth } from "@/providers/auth-provider";
import { cn } from "@/lib/utils";
import { StandardDialog } from "@/components/common/standard-dialog";
import { TenantUsageLimits } from "@/components/admin/tenant-usage-limits";
import { ModuleHealthBadge, ModuleHealthIssues, healthWorthShowing, type ModuleHealth } from "@/components/admin/module-health";
import { countOf, plainStatus } from "@/lib/display/labels";
import { humanizeEnum } from "@/lib/display/status";

type ModuleEntitlement = {
    key: string;
    name: string;
    category: string;
    isCore: boolean;
    status: "ENABLED" | "DISABLED" | "SUSPENDED" | "TRIAL";
    trialEndsAt?: string | null;
    pausedCount?: number;
    availability?: "AVAILABLE" | "NOT_BUILT" | "PLATFORM_OFF";
};

type ModuleAccessRequest = {
    id: string;
    moduleKey: string;
    moduleName: string;
    message: string | null;
    createdAt: string;
    requestedByName: string | null;
    requestedByEmail: string | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const dateInputValue = (date: Date) => date.toISOString().slice(0, 10);
// End of the chosen day in the admin's browser time zone.
const trialEndIso = (value: string) => new Date(`${value}T23:59:59`).toISOString();

const TENANT_STATUS_TONE: Record<string, "success" | "danger" | "warning" | "neutral"> = { ACTIVE: "success", SUSPENDED: "danger", TRIAL: "warning" };

// The status picker carries the status colour, so a column of modules can be read at a glance.
const MODULE_STATUS_BADGE: Record<ModuleEntitlement["status"], string> = {
    ENABLED: "border-primary/20 bg-primary/10 text-primary",
    TRIAL: "border-tertiary/20 bg-tertiary/10 text-tertiary",
    SUSPENDED: "border-destructive/20 bg-destructive/10 text-destructive",
    DISABLED: "border-border bg-muted text-muted-foreground",
};

type TenantFeatureFlags = {
    opportunityEnabled: boolean;
    automationEnabled: boolean;
    salesGroupsEnabled: boolean;
    formBuilderEnabled: boolean;
    advancedReporting: boolean;
    apiAccessEnabled: boolean;
    payoutsEnabled: boolean;
    gamificationEnabled: boolean;
};

// Only the flags that aren't modules (decision 15). Opportunities, Automations, Forms, Advanced
// reporting, Payouts and Gamification are switched in Modules.
const FEATURE_FLAG_LABELS: Partial<Record<keyof TenantFeatureFlags, string>> = {
    apiAccessEnabled: "API access",
    salesGroupsEnabled: "Sales groups",
};

export default function TenantDetailPage() {
    const confirm = useConfirm();
    const askText = useAskText();
    const params = useParams();
    const router = useRouter();
    const { login } = useAuth();
    const tenantId = params.id as string;

    const [config, setConfig] = useState<any>(null);
    const [users, setUsers] = useState<any[]>([]);
    const [loadError, setLoadError] = useState(false);
    const [loading, setLoading] = useState(true);
    const [featureFlags, setFeatureFlags] = useState<TenantFeatureFlags | null>(null);
    const [savingFlag, setSavingFlag] = useState<string | null>(null);
    const [modules, setModules] = useState<ModuleEntitlement[]>([]);
    const [savingModule, setSavingModule] = useState<string | null>(null);
    const [moduleChange, setModuleChange] = useState<{ module: ModuleEntitlement; status: ModuleEntitlement["status"] } | null>(null);
    const [moduleImpact, setModuleImpact] = useState<{ items: { label: string; count: number | null }[]; blockedReason: string | null } | null>(null);
    const [moduleImpactFailed, setModuleImpactFailed] = useState(false);
    const [moduleReason, setModuleReason] = useState("");
    const [moduleChangeError, setModuleChangeError] = useState("");
    const [moduleTrialEnd, setModuleTrialEnd] = useState("");
    const [accessRequests, setAccessRequests] = useState<ModuleAccessRequest[]>([]);
    const [moduleHealth, setModuleHealth] = useState<Record<string, ModuleHealth>>({});
    const [moduleHealthState, setModuleHealthState] = useState<"loading" | "ready" | "error">("loading");
    const [resolving, setResolving] = useState<{ request: ModuleAccessRequest; decision: "APPROVED" | "DECLINED" } | null>(null);
    const [resolveStatus, setResolveStatus] = useState<"ENABLED" | "TRIAL">("ENABLED");
    const [resolveTrialEnd, setResolveTrialEnd] = useState("");
    const [resolveNote, setResolveNote] = useState("");
    const [resolveError, setResolveError] = useState("");
    const [resolveSaving, setResolveSaving] = useState(false);
    const [savingStatus, setSavingStatus] = useState(false);
    const [savingEnvironment, setSavingEnvironment] = useState(false);
    const [maintenanceDraft, setMaintenanceDraft] = useState({ active: false, message: "" });
    const [savingMaintenance, setSavingMaintenance] = useState(false);
    const [impersonateTarget, setImpersonateTarget] = useState<{ id: string; email: string } | null>(null);
    const [impersonateReason, setImpersonateReason] = useState("");
    const [impersonating, setImpersonating] = useState(false);
    const [demoStatus, setDemoStatus] = useState<{ leadCount: number; opportunityCount: number } | null>(null);
    const [seedingDemo, setSeedingDemo] = useState(false);
    const [resettingDemo, setResettingDemo] = useState(false);
    const [moduleSearch, setModuleSearch] = useState("");
    useRecordTitle(config?.tenant?.name);

    // Pending requests are supplementary; a failure here must not hide the Modules section.
    const fetchAccessRequests = () => {
        apiFetch<ModuleAccessRequest[]>(`/platform-admin/module-requests?tenantId=${encodeURIComponent(String(tenantId))}&status=PENDING`)
            .then((rows) => setAccessRequests(Array.isArray(rows) ? rows : []))
            .catch(() => setAccessRequests([]));
    };

    // Health is computed live and supplementary: a failure shows a retry, never hides Modules.
    const fetchModuleHealth = () => {
        setModuleHealthState("loading");
        apiFetch<unknown>(`/platform-admin/tenants/${tenantId}/module-health`)
            .then((rows) => {
                if (!Array.isArray(rows)) throw new Error("Unexpected module health response");
                setModuleHealth(Object.fromEntries((rows as ModuleHealth[]).map((row) => [row.moduleKey, row])));
                setModuleHealthState("ready");
            })
            .catch(() => setModuleHealthState("error"));
    };

    const fetchModules = () => {
        apiFetch<ModuleEntitlement[]>(`/platform-admin/tenants/${tenantId}/modules`).then(setModules).catch(() => setLoadError(true));
        fetchAccessRequests();
        fetchModuleHealth();
    };

    const openResolve = (request: ModuleAccessRequest, decision: "APPROVED" | "DECLINED") => {
        setResolving({ request, decision });
        setResolveStatus("ENABLED");
        setResolveTrialEnd(dateInputValue(new Date(Date.now() + 14 * DAY_MS)));
        setResolveNote("");
        setResolveError("");
    };

    const confirmResolve = async () => {
        if (!resolving) return;
        setResolveSaving(true);
        setResolveError("");
        try {
            await apiFetch(`/platform-admin/module-requests/${resolving.request.id}`, {
                method: "PATCH",
                body: JSON.stringify({
                    decision: resolving.decision,
                    note: resolveNote.trim() || null,
                    ...(resolving.decision === "APPROVED" ? { status: resolveStatus, trialEndsAt: resolveStatus === "TRIAL" && resolveTrialEnd ? trialEndIso(resolveTrialEnd) : null } : {}),
                }),
            });
            toast.success(resolving.decision === "APPROVED" ? `${resolving.request.moduleName} approved` : "Request declined");
            setResolving(null);
            fetchModules();
        } catch (error: any) {
            setResolveError(error.message || "The request couldn't be saved");
        } finally {
            setResolveSaving(false);
        }
    };

    const fetchDemoStatus = () => {
        apiFetch<{ leadCount: number; opportunityCount: number }>(`/platform-admin/tenants/${tenantId}/demo-data`)
            .then(setDemoStatus)
            .catch(() => setLoadError(true));
    };

    const loadTenant = useCallback(() => {
        if (tenantId) {
            setLoading(true);
            setLoadError(false);
            Promise.all([
                apiFetch(`/platform-admin/tenants/${tenantId}/config`),
                apiFetch(`/platform-admin/tenants/${tenantId}/users`),
                apiFetch<TenantFeatureFlags>(`/platform-admin/tenants/${tenantId}/feature-flags`),
                apiFetch<ModuleEntitlement[]>(`/platform-admin/tenants/${tenantId}/modules`),
                apiFetch<{ leadCount: number; opportunityCount: number }>(`/platform-admin/tenants/${tenantId}/demo-data`),
            ]).then(([configData, usersData, flagsData, moduleData, demoData]: any[]) => {
                setConfig(configData);
                setMaintenanceDraft({ active: !!configData?.maintenanceActive, message: configData?.maintenanceMessage || "" });
                setUsers(usersData);
                setFeatureFlags(flagsData);
                setModules(moduleData);
                fetchAccessRequests();
                fetchModuleHealth();
                setDemoStatus(demoData);
            }).catch(() => setLoadError(true))
                .finally(() => setLoading(false));
        }
    }, [tenantId]);

    useEffect(() => { loadTenant(); }, [loadTenant]);

    const handleSeedDemoData = async () => {
        setSeedingDemo(true);
        try {
            const result = await apiFetch<{ leadsCreated: number; opportunitiesCreated: number; opportunitiesSkippedReason: string | null }>(
                `/platform-admin/tenants/${tenantId}/demo-data/seed`,
                { method: "POST" },
            );
            toast.success(`Added ${countOf(result.leadsCreated, "demo lead")} and ${countOf(result.opportunitiesCreated, "demo opportunity", "demo opportunities")}`);
            if (result.opportunitiesSkippedReason) toast.info(result.opportunitiesSkippedReason);
            fetchDemoStatus();
        } catch (error: any) {
            toast.error(error.message || "The demo data couldn't be added");
        } finally {
            setSeedingDemo(false);
        }
    };

    const handleResetDemoData = async () => {
        if (!(await confirm({ title: "Delete this workspace's demo data?", description: "Only records added as demo data are removed. Real leads, opportunities and everything else are left alone.", confirmLabel: "Delete demo data", destructive: true }))) return;
        setResettingDemo(true);
        try {
            await apiFetch(`/platform-admin/tenants/${tenantId}/demo-data/reset`, { method: "POST" });
            toast.success("Demo data deleted");
            fetchDemoStatus();
        } catch (error: any) {
            toast.error(error.message || "The demo data couldn't be deleted");
        } finally {
            setResettingDemo(false);
        }
    };

    // Per-module state, the same rule the server uses for dependency checks (the status alone,
    // decision 15) -- see src/lib/module-dependencies.ts.
    const moduleNames = Object.fromEntries(modules.map((module) => [module.key, module.name]));
    const moduleName = (key: string) => moduleNames[key] ?? key;
    const moduleStates = Object.fromEntries(modules.map((module) => [module.key, module.status === "ENABLED" || module.status === "TRIAL"]));
    const dependencyWarnings = dependencyViolations(moduleStates, moduleName);

    const handleModuleStatusChange = async (module: ModuleEntitlement, status: ModuleEntitlement["status"]) => {
        if (status === module.status) return;
        setModuleChange({ module, status });
        const currentEnd = module.trialEndsAt ? new Date(module.trialEndsAt) : null;
        setModuleTrialEnd(dateInputValue(currentEnd && currentEnd.getTime() > Date.now() ? currentEnd : new Date(Date.now() + 14 * DAY_MS)));
        setModuleReason("");
        setModuleChangeError("");
        setModuleImpactFailed(false);
        const disabling = status === "DISABLED" || status === "SUSPENDED";
        if (!disabling) {
            setModuleImpact({ items: [], blockedReason: moduleChangeBlockedReason(moduleStates, module.key, true, moduleName) });
            return;
        }
        setModuleImpact(null);
        try {
            const impact: any = await apiFetch(`/platform-admin/tenants/${tenantId}/modules/${module.key}/impact`);
            setModuleImpact({
                items: Array.isArray(impact?.items) ? impact.items : [],
                blockedReason: typeof impact?.blockedReason === "string" ? impact.blockedReason : moduleChangeBlockedReason(moduleStates, module.key, false, moduleName),
            });
        } catch {
            // The preview is advisory; the server still enforces dependencies on save.
            setModuleImpactFailed(true);
            setModuleImpact({ items: [], blockedReason: moduleChangeBlockedReason(moduleStates, module.key, false, moduleName) });
        }
    };

    const confirmModuleStatusChange = async () => {
        if (!moduleChange) return;
        const { module, status } = moduleChange;
        setSavingModule(module.key);
        setModuleChangeError("");
        try {
            await apiFetch(`/platform-admin/tenants/${tenantId}/modules/${module.key}`, {
                method: "PATCH",
                body: JSON.stringify({ status, reason: moduleReason.trim() || null, trialEndsAt: status === "TRIAL" && moduleTrialEnd ? trialEndIso(moduleTrialEnd) : null }),
            });
            toast.success(`${module.name}: ${plainStatus(status).toLowerCase()}`);
            setModuleChange(null);
            fetchModules();
        } catch (error: any) {
            // Keep the dialog (and the typed reason) open so the admin can read why and retry.
            setModuleChangeError(error.message || "The module couldn't be changed");
        } finally {
            setSavingModule(null);
        }
    };

    const handleToggleSuspend = async () => {
        const suspending = config.tenant.status !== "SUSPENDED";
        // A suspension needs a reason; both are recorded in the workspace's audit log (Section 8 #12).
        const reason = await askText(suspending
            ? { title: "Suspend this workspace?", description: "Everyone in it is signed out straight away and can't sign in until it is unsuspended. Their data is kept.", label: "Reason (kept in the workspace's audit log)", required: true, confirmLabel: "Suspend workspace", destructive: true, typedConfirmation: config.tenant.name }
            : { title: "Unsuspend this workspace?", description: "Its users can sign in again.", label: "Note (optional, kept in the workspace's audit log)", confirmLabel: "Unsuspend" });
        if (reason === null) return;
        setSavingStatus(true);
        try {
            const result = await apiFetch<{ pendingApproval?: boolean }>(`/platform-admin/tenants/${tenantId}/${suspending ? "suspend" : "unsuspend"}`, { method: "POST", body: JSON.stringify({ reason }) });
            if (result?.pendingApproval) {
                toast.success("Request submitted; a different platform admin must approve it before this takes effect.");
                return;
            }
            setConfig({ ...config, tenant: { ...config.tenant, status: suspending ? "SUSPENDED" : "ACTIVE" } });
            toast.success(suspending ? "Workspace suspended" : "Workspace unsuspended");
        } catch (error: any) {
            toast.error(error.message || "The workspace's status couldn't be changed");
        } finally {
            setSavingStatus(false);
        }
    };

    const handleEnvironmentChange = async (environment: string) => {
        setSavingEnvironment(true);
        try {
            await apiFetch(`/platform-admin/tenants/${tenantId}/environment`, { method: "PATCH", body: JSON.stringify({ environment }) });
            setConfig({ ...config, tenant: { ...config.tenant, environment } });
            toast.success(`Environment set to ${humanizeEnum(environment).toLowerCase()}`);
        } catch (error: any) {
            toast.error(error.message || "The environment couldn't be changed");
        } finally {
            setSavingEnvironment(false);
        }
    };

    const handleSaveMaintenance = async () => {
        setSavingMaintenance(true);
        try {
            await apiFetch(`/platform-admin/tenants/${tenantId}/maintenance`, {
                method: "PATCH",
                body: JSON.stringify({ active: maintenanceDraft.active, message: maintenanceDraft.message || null }),
            });
            toast.success("Maintenance banner saved");
        } catch (error: any) {
            toast.error(error.message || "The maintenance banner couldn't be saved");
        } finally {
            setSavingMaintenance(false);
        }
    };

    const handleToggleFlag = async (key: keyof TenantFeatureFlags, checked: boolean) => {
        if (!featureFlags) return;
        setSavingFlag(key);
        const previous = featureFlags;
        setFeatureFlags({ ...featureFlags, [key]: checked });
        try {
            const updated = await apiFetch<TenantFeatureFlags>(`/platform-admin/tenants/${tenantId}/feature-flags`, {
                method: "PATCH",
                body: JSON.stringify({ [key]: checked }),
            });
            setFeatureFlags(updated);
            toast.success(`${FEATURE_FLAG_LABELS[key]} turned ${checked ? "on" : "off"}`);
        } catch (error: any) {
            setFeatureFlags(previous);
            toast.error(error.message || "The switch couldn't be changed");
        } finally {
            setSavingFlag(null);
        }
    };

    const handleImpersonate = async (userId: string, reason: string) => {
        try {
            const data = await apiFetch('/platform-admin/impersonate', {
                method: 'POST',
                body: JSON.stringify({ userId, tenantId, reason })
            });

            // Gap checklist: "privileged action controls" -- when a tenant/platform admin has
            // turned on approval-required for impersonation, this returns a pending request
            // instead of a token. A different platform admin has to approve it, then this
            // admin comes back to /platform-admin/privileged-actions to actually start the
            // session (see privileged-actions.ts for why it can't be handed to the approver).
            if (data.pendingApproval) {
                toast.success("Impersonation request submitted; a different platform admin must approve it before you can start the session.");
                return;
            }

            // F06 fix (WP05): the impersonate route now sets the impersonation session as an
            // HttpOnly cookie directly on its own response (overwriting this admin's own
            // session cookie) -- no raw token to stash in sessionStorage or hand to login()
            // anymore. Exiting impersonation later is handled server-side by
            // /api/platform-admin/exit-impersonation, which knows how to return to this admin
            // via the impersonation session's own `impersonatedBy` reference.
            await login();
            toast.success(`Impersonating ${data.user.email}`);

            // Redirect to dashboard
            router.push('/dashboard');
        } catch (error: any) {
            toast.error(error.message || "Impersonation couldn't be started");
        }
    };

    const submitImpersonate = async () => {
        if (!impersonateTarget || !impersonateReason.trim()) return;
        setImpersonating(true);
        try {
            await handleImpersonate(impersonateTarget.id, impersonateReason.trim());
        } finally {
            setImpersonating(false);
            setImpersonateTarget(null);
            setImpersonateReason("");
        }
    };

    if (loadError) return <ErrorState description="Workspace details could not be loaded." onRetry={loadTenant} />;
    if (loading) return <p role="status" className="text-sm text-muted-foreground">Loading…</p>;
    if (!config) return <ErrorState title="Workspace not found" description="It may have been removed. Go back to the list of workspaces." />;

    const { tenant } = config;

    const cardTitle = "flex min-w-0 flex-wrap items-center gap-2 text-sm";
    const moduleTerm = moduleSearch.trim().toLowerCase();
    const shownModules = modules.filter((module) => !moduleTerm || `${module.name} ${humanizeEnum(module.category)} ${plainStatus(module.status)}`.toLowerCase().includes(moduleTerm));
    const modulesOn = modules.filter((module) => module.status === "ENABLED" || module.status === "TRIAL").length;

    return (
        <div className="@container/tenant min-w-0">
            <PageHeader
                title={tenant.name}
                backHref="/platform-admin/tenants"
                backLabel="Workspaces"
                meta={<>
                    <StatusBadge tone={TENANT_STATUS_TONE[tenant.status] ?? "neutral"} label={plainStatus(tenant.status)} />
                    <Badge variant="outline">{humanizeEnum(tenant.environment || 'PRODUCTION')}</Badge>
                    <span>Plan: {plainStatus(tenant.plan || 'Basic')}</span>
                </>}
                primaryAction={
                    <Button
                        variant={tenant.status === 'ACTIVE' ? 'outline' : 'default'}
                        className={cn("h-auto min-h-8 max-w-full whitespace-normal break-words", tenant.status === 'ACTIVE' && "border-destructive/40 text-destructive hover:bg-destructive/5 hover:text-destructive")}
                        disabled={savingStatus}
                        onClick={handleToggleSuspend}
                    >
                        {tenant.status === 'ACTIVE' ? <ShieldOff className="size-4" /> : <ShieldCheck className="size-4" />}
                        {tenant.status === 'ACTIVE' ? 'Suspend workspace' : 'Unsuspend workspace'}
                    </Button>
                }
            />

            <SettingsSections key={tenantId} label="Workspace section" sections={[
                { id: "operations", label: "Environment & demo", content: <div className="grid min-w-0 gap-3 @min-[900px]/tenant:grid-cols-2">
            <Card className="min-w-0 gap-3">
                <CardHeader>
                    <CardTitle className={cardTitle}>
                        <Wrench className="size-4" aria-hidden />
                        Environment and maintenance
                    </CardTitle>
                </CardHeader>
                <CardContent className="min-w-0 space-y-3">
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0 flex-1 basis-56">
                            <Label htmlFor="tenant-environment">Environment</Label>
                            <p className="text-xs text-muted-foreground">Sandbox and test workspaces are left out of platform reports and billing.</p>
                        </div>
                        <Select value={tenant.environment || 'PRODUCTION'} disabled={savingEnvironment} onValueChange={handleEnvironmentChange}>
                            <SelectTrigger id="tenant-environment" className="w-40"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value="PRODUCTION">Production</SelectItem>
                                <SelectItem value="SANDBOX">Sandbox</SelectItem>
                                <SelectItem value="TEST">Test</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-t pt-3">
                        <div className="min-w-0 flex-1 basis-56">
                            <Label htmlFor="tenant-maintenance">Maintenance banner</Label>
                            <p className="text-xs text-muted-foreground">Shows a message to everyone in this workspace. They can keep working.</p>
                        </div>
                        <Switch id="tenant-maintenance"
                            checked={maintenanceDraft.active}
                            onCheckedChange={(checked) => setMaintenanceDraft({ ...maintenanceDraft, active: checked })}
                        />
                    </div>
                    {maintenanceDraft.active && (
                        <Input
                            aria-label="Maintenance message" placeholder="Message shown to this workspace's users"
                            value={maintenanceDraft.message}
                            onChange={(e) => setMaintenanceDraft({ ...maintenanceDraft, message: e.target.value })}
                        />
                    )}
                    <div className="flex justify-end">
                        <Button size="sm" disabled={savingMaintenance} onClick={handleSaveMaintenance}>Save maintenance banner</Button>
                    </div>
                </CardContent>
            </Card>

            <Card className="min-w-0 gap-3">
                <CardHeader>
                    <CardTitle className={cardTitle}>
                        <FlaskConical className="size-4" aria-hidden />
                        Demo data
                    </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                    <p className="text-xs text-muted-foreground">
                        Adds a small set of sample leads, clearly labelled as demo (and opportunities, if a pipeline is already set up), for exploring this workspace. Each one is marked as demo data, so it can be deleted later without touching any real record.
                    </p>
                    <p className="text-sm">
                        {demoStatus ? (
                            <span>
                                <strong>{demoStatus.leadCount}</strong> demo lead{demoStatus.leadCount === 1 ? "" : "s"} and{" "}
                                <strong>{demoStatus.opportunityCount}</strong> demo opportunit{demoStatus.opportunityCount === 1 ? "y" : "ies"} in this workspace now.
                            </span>
                        ) : (
                            <span className="text-muted-foreground">The demo data count isn&apos;t available.</span>
                        )}
                    </p>
                    <div className="flex min-w-0 flex-wrap justify-end gap-2">
                        <Button
                            size="sm"
                            variant="outline"
                            className="border-destructive/40 text-destructive hover:bg-destructive/5 hover:text-destructive"
                            disabled={resettingDemo || !demoStatus || (demoStatus.leadCount === 0 && demoStatus.opportunityCount === 0)}
                            onClick={handleResetDemoData}
                        >
                            {resettingDemo ? "Deleting…" : "Delete demo data"}
                        </Button>
                        <Button size="sm" variant="outline" disabled={seedingDemo} onClick={handleSeedDemoData}>
                            {seedingDemo ? "Adding demo data…" : "Add demo data"}
                        </Button>
                    </div>
                </CardContent>
            </Card>

                </div> },
                { id: "users", label: "Users & usage", content: <div className="min-w-0 space-y-3">
            <Card className="min-w-0 gap-3">
                <CardHeader className="gap-1">
                    <CardTitle className={cardTitle}>Usage and limits</CardTitle>
                    <p className="text-sm text-muted-foreground">{countOf(users.length, "user")} in total, active and inactive.</p>
                </CardHeader>
                <CardContent>
                    <TenantUsageLimits endpoint={`/platform-admin/tenants/${tenantId}/usage`} editable />
                </CardContent>
            </Card>

            <Card className="min-w-0 gap-2">
                <CardHeader>
                    <CardTitle className={cardTitle}>Users</CardTitle>
                </CardHeader>
                <CardContent>
                    {/* Scrolls inside the card on narrow screens instead of widening the whole page. */}
                    <div className="min-w-0 overflow-x-auto">
                    <Table exportName="Workspace users" data-phone-cards>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Name</TableHead>
                                <TableHead>Email</TableHead>
                                <TableHead>Role</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead>Joined</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {users.map((u) => (
                                <TableRow key={u.id}>
                                    <TableCell className="font-medium">{u.name}</TableCell>
                                    <TableCell>{u.email}</TableCell>
                                    <TableCell>{u.role?.name || 'User'}</TableCell>
                                    <TableCell><StatusBadge tone={u.status === "ACTIVE" ? "success" : "neutral"} label={u.status === "ACTIVE" ? "Active" : "Switched off"} /></TableCell>
                                    <TableCell>{formatWorkspaceRelativeTime(u.createdAt)}</TableCell>
                                    <TableCell className="text-right">
                                        {u.status === "ACTIVE" && <Button
                                            variant="outline"
                                            size="sm"
                                            onClick={() => { setImpersonateTarget({ id: u.id, email: u.email }); setImpersonateReason(""); }}
                                            className="ml-auto"
                                            aria-label={`Impersonate ${u.name || u.email}`}
                                        >
                                            <UserCog className="size-4" />
                                            Impersonate
                                        </Button>}
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                    </div>
                    {users.length === 0 && <p className="pt-2 text-sm text-muted-foreground">This workspace has no users yet.</p>}
                </CardContent>
            </Card>

                </div> },
                { id: "branding", label: "Branding & domain", content: <WorkspaceBrandingEditor allowed embedded basePath={`/platform-admin/tenants/${tenantId}/branding`} /> },
                { id: "features", label: "Feature switches", content: <div className="min-w-0 space-y-3">
            <Card className="min-w-0 gap-3">
                <CardHeader className="gap-1">
                    <CardTitle className={cardTitle}>
                        <Flag className="size-4" aria-hidden />
                        Feature switches
                    </CardTitle>
                    <p className="text-sm text-muted-foreground">Switches that aren&apos;t modules. Opportunities, Automations, Forms, Reports, Payouts and Gamification are switched in Modules. Changes save straight away.</p>
                </CardHeader>
                <CardContent>
                    {!featureFlags ? (
                        <p className="text-sm text-muted-foreground">The feature switches couldn&apos;t be loaded.</p>
                    ) : (
                        <div className="grid gap-2 @min-[700px]/tenant:grid-cols-2 @min-[1100px]/tenant:grid-cols-3">
                            {(Object.keys(FEATURE_FLAG_LABELS) as (keyof TenantFeatureFlags)[]).map((key) => (
                                <label key={key} className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-1.5">
                                    <Label className="text-sm font-medium">{FEATURE_FLAG_LABELS[key]}</Label>
                                    <Switch aria-label={FEATURE_FLAG_LABELS[key]}
                                        checked={!!featureFlags[key]}
                                        disabled={savingFlag === key}
                                        onCheckedChange={(checked) => handleToggleFlag(key, checked)}
                                    />
                                </label>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

                </div> },
                { id: "modules", label: "Modules", content: <div className="min-w-0 space-y-3">
                    <div className="space-y-1">
                        <h2 className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-semibold">
                            <LayoutGrid className="size-4" aria-hidden />
                            Modules
                            <span className="font-normal text-muted-foreground">{modulesOn} of {modules.length} on</span>
                        </h2>
                        <p className="text-sm text-muted-foreground">Core modules stay on. Enabled and Trial turn a module on; each person&apos;s role still decides what they can do in it. A change asks you to confirm, then saves straight away.</p>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <div className="relative min-w-0 flex-1 basis-56 sm:max-w-xs">
                            <label htmlFor="tenant-module-search" className="sr-only">Find a module</label>
                            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                            <Input id="tenant-module-search" className="pl-8" placeholder="Find a module" value={moduleSearch} onChange={(event) => setModuleSearch(event.target.value)} />
                        </div>
                        <span className="min-w-0 break-words text-xs text-muted-foreground" aria-live="polite">
                            {moduleHealthState === "loading" ? "Checking module health…" : moduleHealthState === "error" ? "Module health could not be checked." : "Health checked just now. Failing connectors and backed-up work notify admins once a day."}
                        </span>
                        <Button size="sm" variant="outline" className="h-auto min-h-8 max-w-full whitespace-normal break-words" disabled={moduleHealthState === "loading"} onClick={fetchModuleHealth}>Recheck health</Button>
                    </div>
                    {dependencyWarnings.length > 0 && (
                        <div role="alert" className="space-y-1 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
                            <p className="font-medium">These modules need another module that is off</p>
                            {dependencyWarnings.map((warning) => <p key={warning.moduleKey} className="break-words">{warning.message}</p>)}
                        </div>
                    )}
                    {accessRequests.length > 0 && (
                        <section aria-label="Pending module requests" className="space-y-2 rounded-lg border bg-card px-3 py-2">
                            <p className="text-sm font-medium">Requests from this workspace</p>
                            {accessRequests.map((request) => (
                                <div key={request.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t pt-2 first:border-t-0 first:pt-0">
                                    <div className="min-w-0 flex-1 basis-48 break-words text-sm">
                                        <p className="font-medium">{request.moduleName}</p>
                                        <p className="text-xs text-muted-foreground">{request.requestedByName || request.requestedByEmail || "A workspace admin"} · {formatWorkspaceDate(request.createdAt)}</p>
                                        {request.message && <p className="mt-1 text-xs">&ldquo;{request.message}&rdquo;</p>}
                                    </div>
                                    <div className="flex flex-wrap gap-2">
                                        <Button size="sm" variant="outline" onClick={() => openResolve(request, "DECLINED")}>Decline</Button>
                                        <Button size="sm" onClick={() => openResolve(request, "APPROVED")}>Approve…</Button>
                                    </div>
                                </div>
                            ))}
                        </section>
                    )}
                    {modules.length === 0 ? (
                        <p className="text-sm text-muted-foreground">No modules are available.</p>
                    ) : shownModules.length === 0 ? (
                        <p className="text-sm text-muted-foreground">No modules match this search.</p>
                    ) : (
                        // Two or three modules per line (UI review 23 Dec 2026, L5): one full-width row each made this tab almost four screens long.
                        <div className="grid min-w-0 gap-2 @min-[700px]/tenant:grid-cols-2 @min-[1100px]/tenant:grid-cols-3">
                            {shownModules.map((module) => (
                                <div key={module.key} className="min-w-0 rounded-lg border bg-card px-3 py-2">
                                    <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                                        <div className="min-w-0 flex-1 basis-32 break-words">
                                            <p className="break-words text-sm font-medium">{module.name}</p>
                                            <p className="text-xs text-muted-foreground">{humanizeEnum(module.category)}{requiredModules(module.key).length > 0 ? ` · needs ${requiredModules(module.key).map(moduleName).join(" and ")}` : ""}</p>
                                        </div>
                                        <Select
                                            value={module.status}
                                            disabled={module.isCore || savingModule === module.key}
                                            onValueChange={(value) => handleModuleStatusChange(module, value as ModuleEntitlement["status"])}
                                        >
                                            {/* Wraps instead of clipping: at 200% text a fixed-height picker was too narrow to show "Enabled". */}
                                            <SelectTrigger aria-label={`${module.name} status`} className={cn("w-full gap-1 px-2 font-medium whitespace-normal data-[size=default]:h-auto min-h-8 *:data-[slot=select-value]:line-clamp-none *:data-[slot=select-value]:[overflow-wrap:anywhere] sm:w-[124px]", MODULE_STATUS_BADGE[module.status])}><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                {module.availability !== "NOT_BUILT" && <SelectItem value="ENABLED">Enabled</SelectItem>}
                                                {module.availability !== "NOT_BUILT" && <SelectItem value="TRIAL">Trial</SelectItem>}
                                                <SelectItem value="SUSPENDED">Suspended</SelectItem>
                                                <SelectItem value="DISABLED">Disabled</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                    {(module.isCore || module.availability === "NOT_BUILT" || module.availability === "PLATFORM_OFF" || healthWorthShowing(moduleHealth[module.key])) && (
                                        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5">
                                            {module.isCore && <Badge variant="outline" className="rounded-md text-xs">Core · always on</Badge>}
                                            {module.availability === "NOT_BUILT" && <Badge variant="outline" className="rounded-md text-xs">Not built yet</Badge>}
                                            {module.availability === "PLATFORM_OFF" && <Badge variant="outline" className="rounded-md text-xs">Off for the whole platform</Badge>}
                                            {healthWorthShowing(moduleHealth[module.key]) && <ModuleHealthBadge health={moduleHealth[module.key]} />}
                                        </div>
                                    )}
                                    {moduleHealth[module.key] && <ModuleHealthIssues health={moduleHealth[module.key]} links={false} showDetail />}
                                    {module.status === "TRIAL" && <p className="mt-1 text-xs">{module.trialEndsAt ? `Trial ends ${formatWorkspaceDate(module.trialEndsAt)}, then it is suspended (data kept).` : "Trial has no end date. Set one to have it end automatically."}</p>}
                                    {!!module.pausedCount && <p className="mt-1 text-xs text-muted-foreground">{module.pausedCount} scheduled item{module.pausedCount === 1 ? "" : "s"} paused; restored when the module is turned on.</p>}
                                    {MODULE_COVERAGE_NOTES[module.key] && <p className="mt-1 text-xs font-medium">{MODULE_COVERAGE_NOTES[module.key]}</p>}
                                    {module.availability && module.availability !== "AVAILABLE" && <p className="mt-1 text-xs text-muted-foreground">{MODULE_AVAILABILITY_NOTES[module.availability]}</p>}
                                </div>
                            ))}
                        </div>
                    )}
                </div> }
            ]} />

            <StandardDialog
                open={!!moduleChange}
                onClose={() => { if (!savingModule) setModuleChange(null); }}
                title={moduleChange ? `Change ${moduleChange.module.name} to ${plainStatus(moduleChange.status).toLowerCase()}?` : ""}
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setModuleChange(null)} disabled={!!savingModule}>Cancel</Button>
                        <Button onClick={confirmModuleStatusChange} disabled={!!savingModule || !moduleImpact || !!moduleImpact.blockedReason || (moduleChange?.status === "TRIAL" && !moduleTrialEnd)}>
                            {savingModule ? "Saving…" : "Save change"}
                        </Button>
                    </>
                }
            >
                <div className="min-w-0 space-y-3 text-sm">
                    {!moduleImpact ? (
                        <p role="status">Checking what this change affects…</p>
                    ) : moduleImpact.blockedReason ? (
                        <p role="alert" className="break-words text-destructive">{moduleImpact.blockedReason}</p>
                    ) : moduleChange && (moduleChange.status === "DISABLED" || moduleChange.status === "SUSPENDED") ? (
                        <>
                            <p>Records are kept. Until the module is turned on again, people in this workspace can&apos;t use it, and these are paused:</p>
                            {moduleImpact.items.length ? (
                                <ul className="list-disc space-y-1 pl-5">
                                    {moduleImpact.items.map((item) => (
                                        <li key={item.label} className="break-words">{item.label}: <span className="font-medium">{item.count === null ? "not known" : item.count}</span></li>
                                    ))}
                                </ul>
                            ) : <p className="text-muted-foreground">No active items were found for this module.</p>}
                            {moduleImpactFailed && <p className="text-muted-foreground">What this affects couldn&apos;t be loaded. Modules that need this one are still checked when you save.</p>}
                        </>
                    ) : (
                        <>
                            <p>People in this workspace will be able to use {moduleChange?.module.name} if their role allows it.</p>
                            {!!moduleChange?.module.pausedCount && <p>{moduleChange.module.pausedCount} scheduled item{moduleChange.module.pausedCount === 1 ? "" : "s"} paused when it was switched off will be restored.</p>}
                        </>
                    )}
                    {moduleChange?.status === "TRIAL" && !moduleImpact?.blockedReason && (
                        <div className="space-y-1">
                            <Label htmlFor="module-trial-end">Trial ends on</Label>
                            <Input id="module-trial-end" type="date" value={moduleTrialEnd} min={dateInputValue(new Date(Date.now() + DAY_MS))} onChange={(event) => setModuleTrialEnd(event.target.value)} />
                            <p className="text-xs text-muted-foreground">Platform and workspace admins are warned 7 days before. At the end date the module is suspended (data kept, scheduled work paused), together with any enabled module that depends on it.</p>
                        </div>
                    )}
                    {!moduleImpact?.blockedReason && (
                        <div className="space-y-1">
                            <Label htmlFor="module-change-reason">Reason (optional, recorded in the audit log)</Label>
                            <Textarea id="module-change-reason" value={moduleReason} maxLength={500} onChange={(event) => setModuleReason(event.target.value)} />
                        </div>
                    )}
                    {moduleChangeError && <p role="alert" className="break-words text-destructive">{moduleChangeError}</p>}
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!resolving}
                onClose={() => { if (!resolveSaving) setResolving(null); }}
                title={resolving ? `${resolving.decision === "APPROVED" ? "Approve" : "Decline"} ${resolving.request.moduleName}?` : ""}
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setResolving(null)} disabled={resolveSaving}>Cancel</Button>
                        <Button onClick={confirmResolve} disabled={resolveSaving || (resolving?.decision === "APPROVED" && resolveStatus === "TRIAL" && !resolveTrialEnd)}>
                            {resolveSaving ? "Saving…" : resolving?.decision === "APPROVED" ? "Approve" : "Decline"}
                        </Button>
                    </>
                }
            >
                <div className="min-w-0 space-y-3 text-sm">
                    {resolving?.decision === "APPROVED" && (
                        <>
                            <div className="space-y-1">
                                <Label htmlFor="resolve-status">Grant as</Label>
                                <Select value={resolveStatus} onValueChange={(value) => setResolveStatus(value as "ENABLED" | "TRIAL")}>
                                    <SelectTrigger id="resolve-status" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="ENABLED">Enabled</SelectItem>
                                        <SelectItem value="TRIAL">Trial</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                            {resolveStatus === "TRIAL" && (
                                <div className="space-y-1">
                                    <Label htmlFor="resolve-trial-end">Trial ends on</Label>
                                    <Input id="resolve-trial-end" type="date" value={resolveTrialEnd} min={dateInputValue(new Date(Date.now() + DAY_MS))} onChange={(event) => setResolveTrialEnd(event.target.value)} />
                                </div>
                            )}
                        </>
                    )}
                    <div className="space-y-1">
                        <Label htmlFor="resolve-note">Note to the requester (optional)</Label>
                        <Textarea id="resolve-note" value={resolveNote} maxLength={1000} onChange={(event) => setResolveNote(event.target.value)} />
                    </div>
                    {resolveError && <p role="alert" className="break-words text-destructive">{resolveError}</p>}
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!impersonateTarget}
                onClose={() => setImpersonateTarget(null)}
                title={`Impersonate ${impersonateTarget?.email ?? ""}`}
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setImpersonateTarget(null)}>Cancel</Button>
                        <Button onClick={submitImpersonate} disabled={impersonating || !impersonateReason.trim()}>
                            {impersonating ? "Starting…" : "Start impersonation"}
                        </Button>
                    </>
                }
            >
                <div className="space-y-3 py-2">
                    <p className="text-sm text-muted-foreground">
                        You will see the app exactly as this user does. A reason is needed; it is kept in the audit log with every action taken during the session. The session ends after 4 hours, whether or not it is used.
                    </p>
                    <div className="space-y-1.5">
                        <Label htmlFor="impersonate-reason">Reason (required)</Label>
                        <Textarea
                            id="impersonate-reason"
                            rows={3}
                            value={impersonateReason}
                            onChange={(e) => setImpersonateReason(e.target.value)}
                            placeholder="e.g. Investigating support ticket #1234; user reports missing lead data"
                            autoFocus
                        />
                    </div>
                </div>
            </StandardDialog>
        </div>
    );
}
