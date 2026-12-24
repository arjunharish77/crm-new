"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api";
import { requiredModules } from "@/lib/module-dependencies";
import { TenantUsageLimits } from "@/components/admin/tenant-usage-limits";
import { ModuleHealthBadge, ModuleHealthIssues, healthWorthShowing, type ModuleHealth } from "@/components/admin/module-health";
import { formatWorkspaceDate } from "@/lib/date-format";

type TenantModule = {
    key: string;
    name: string;
    description: string | null;
    category: string;
    isCore: boolean;
    status: "ENABLED" | "DISABLED" | "SUSPENDED" | "TRIAL";
    trialEndsAt: string | null;
    pendingRequest: { id: string; createdAt: string } | null;
};

const STATUS_LABEL: Record<TenantModule["status"], string> = { ENABLED: "Enabled", TRIAL: "Trial", SUSPENDED: "Suspended", DISABLED: "Not included" };

// Tenant admins (decision 2026-09-29): see this workspace's modules and ask for access. Only
// platform admins change what is enabled; approvals and declines arrive as notifications.
export default function WorkspaceModulesPage() {
    const [modules, setModules] = useState<TenantModule[] | null>(null);
    const [loadError, setLoadError] = useState("");
    const [requesting, setRequesting] = useState<TenantModule | null>(null);
    const [message, setMessage] = useState("");
    const [saving, setSaving] = useState(false);
    const [requestError, setRequestError] = useState("");
    const [health, setHealth] = useState<Record<string, ModuleHealth>>({});
    const [healthError, setHealthError] = useState("");

    const load = useCallback(async () => {
        setLoadError("");
        try {
            setModules(await apiFetch<TenantModule[]>("/settings/modules"));
        } catch (error: any) {
            setLoadError(error.status === 403 ? "Only workspace administrators can view modules." : error.originalMessage || error.message || "Unable to load modules");
        }
    }, []);
    // Health is computed live and loads on its own, so a slow or failed check never hides the modules.
    const loadHealth = useCallback(async () => {
        setHealthError("");
        try {
            const rows = await apiFetch<unknown>("/settings/modules/health");
            if (!Array.isArray(rows)) throw new Error("Module health is not available right now.");
            setHealth(Object.fromEntries((rows as ModuleHealth[]).map((row) => [row.moduleKey, row])));
        } catch (error: any) {
            setHealthError(error.originalMessage || error.message || "Module health is not available right now.");
        }
    }, []);
    useEffect(() => { void load(); void loadHealth(); }, [load, loadHealth]);

    const names = Object.fromEntries((modules ?? []).map((module) => [module.key, module.name]));

    const submitRequest = async () => {
        if (!requesting) return;
        setSaving(true);
        setRequestError("");
        try {
            await apiFetch("/settings/modules/requests", { method: "POST", body: JSON.stringify({ moduleKey: requesting.key, message: message.trim() || null }) });
            toast.success(`Request for ${requesting.name} sent`);
            setRequesting(null);
            await load();
        } catch (error: any) {
            setRequestError(error.message || "Unable to send the request");
        } finally {
            setSaving(false);
        }
    };

    const withdraw = async (module: TenantModule) => {
        if (!module.pendingRequest) return;
        try {
            await apiFetch(`/settings/modules/requests/${module.pendingRequest.id}`, { method: "DELETE" });
            toast.success("Request withdrawn");
            await load();
        } catch (error: any) {
            toast.error(error.message || "Unable to withdraw the request");
        }
    };

    if (loadError) return <><PageHeader title="Modules" /><ErrorState title="Modules unavailable" description={loadError} onRetry={load} /></>;

    const optional = (modules ?? []).filter((module) => !module.isCore);
    const core = (modules ?? []).filter((module) => module.isCore);

    // One line per module: what it is, its state, and what is missing with the link that fixes it.
    const list = !modules ? <TableSkeleton rows={16} columns={4} hasToolbar={false} /> : (
        <div className="min-w-0 space-y-3">
            {healthError && (
                <div role="alert" className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-destructive">
                    <span className="min-w-0 break-words">Module health: {healthError}</span>
                    <Button size="sm" variant="outline" onClick={loadHealth}>Retry</Button>
                </div>
            )}
            <div className="overflow-hidden rounded-xl border bg-card">
                <Table data-phone-cards exportName="Modules">
                    <TableHeader>
                        <TableRow>
                            <TableHead>Module</TableHead>
                            <TableHead>State</TableHead>
                            <TableHead>Needs attention</TableHead>
                            <TableHead><span className="sr-only">Actions</span></TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody autoPage={false}>
                        {optional.map((module) => {
                            const moduleHealth = health[module.key];
                            const requires = requiredModules(module.key);
                            const hasIssues = !!moduleHealth && (moduleHealth.issues.length > 0 || moduleHealth.checksFailed > 0);
                            const notes = module.status === "TRIAL" && module.trialEndsAt ? `Trial ends ${formatWorkspaceDate(module.trialEndsAt)}. After that it is suspended (your data is kept) unless it is enabled.`
                                : module.status === "SUSPENDED" ? "Suspended: your data is kept and scheduled work is paused until it is enabled again." : "";
                            return (
                                <TableRow key={module.key}>
                                    <TableCell className="max-w-[30rem]">
                                        {/* One line: the name, then what it is, cut short with the full text on hover. */}
                                        <div className="flex min-w-0 items-baseline gap-2">
                                            <span className="shrink-0 font-medium">{module.name}</span>
                                            {module.description ? <span className="min-w-0 truncate text-xs text-muted-foreground" title={module.description}>{module.description}</span> : null}
                                        </div>
                                    </TableCell>
                                    <TableCell data-label="State">
                                        <div className="flex flex-wrap items-center gap-1">
                                            <Badge variant="outline">{STATUS_LABEL[module.status]}</Badge>
                                            {healthWorthShowing(moduleHealth) && <ModuleHealthBadge health={moduleHealth} />}
                                        </div>
                                    </TableCell>
                                    <TableCell data-label="Needs attention" className="max-w-[30rem] whitespace-normal">
                                        {hasIssues ? <div className="[&>ul]:mt-0 [&>ul]:text-sm"><ModuleHealthIssues health={moduleHealth} links /></div> : null}
                                        {notes ? <p className="text-sm">{notes}</p> : null}
                                        {module.pendingRequest ? <p className="text-sm">Request pending since {formatWorkspaceDate(module.pendingRequest.createdAt)}.</p> : null}
                                        {requires.length > 0 && module.status !== "ENABLED" ? <p className="text-xs text-muted-foreground">Requires {requires.map((key) => names[key] ?? key).join(" and ")}.</p> : null}
                                        {!hasIssues && !notes && !module.pendingRequest && !(requires.length > 0 && module.status !== "ENABLED") ? <span className="text-muted-foreground">—</span> : null}
                                    </TableCell>
                                    <TableCell className="text-right">
                                        {module.status === "ENABLED" ? null : module.pendingRequest ? (
                                            <Button size="sm" variant="outline" aria-label={`Withdraw the request for ${module.name}`} onClick={() => withdraw(module)}>Withdraw request</Button>
                                        ) : (
                                            <Button size="sm" variant="outline" aria-label={module.status === "TRIAL" ? `Request to keep ${module.name}` : `Request ${module.name}`} onClick={() => { setRequesting(module); setMessage(""); setRequestError(""); }}>
                                                {module.status === "TRIAL" ? "Request to keep" : "Request"}
                                            </Button>
                                        )}
                                    </TableCell>
                                </TableRow>
                            );
                        })}
                    </TableBody>
                </Table>
            </div>
            <p className="text-sm text-muted-foreground">Always included: {core.map((module) => module.name).join(", ")}.</p>
        </div>
    );

    return (
        <div className="min-w-0">
            <PageHeader title="Modules" description="What your workspace includes. Ask for another module here; your CRM provider adds it to your plan." />
            <SettingsSections
                label="Modules"
                sections={[
                    { id: "modules", label: "Modules", content: list },
                    { id: "usage", label: "Usage and limits", content: <TenantUsageLimits endpoint="/settings/usage" editable={false} /> },
                ]}
            />

            <StandardDialog
                open={!!requesting}
                onClose={() => { if (!saving) setRequesting(null); }}
                title={requesting ? `Request ${requesting.name}` : ""}
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setRequesting(null)} disabled={saving}>Cancel</Button>
                        <Button onClick={submitRequest} disabled={saving}>{saving ? "Sending…" : "Send request"}</Button>
                    </>
                }
            >
                <div className="min-w-0 space-y-2 text-sm">
                    <p>Your CRM provider gets your request and replies by notification.</p>
                    <Label htmlFor="module-request-message">Message (optional)</Label>
                    <Textarea id="module-request-message" value={message} maxLength={1000} onChange={(event) => setMessage(event.target.value)} placeholder="What you need it for, how many users…" />
                    {requestError && <p role="alert" className="break-words text-destructive">{requestError}</p>}
                </div>
            </StandardDialog>
        </div>
    );
}
