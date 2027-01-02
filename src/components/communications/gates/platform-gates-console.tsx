"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { COMMUNICATION_FEATURES, type CommunicationFeatureState } from "@/lib/communication-gates/registry";
import { ErrorState } from "@/components/common/error-state";
import { useReasonDialog } from "@/components/common/reason-dialog";
import { Section } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import type { StatusTone } from "@/lib/display/status";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { WorkspaceFilterBar, filterWorkspaceRows, type WorkspaceFilterMode } from "@/components/communications/shared/workspace-filter";
import { HoverLink } from "@/components/common/hover-link";

// Communications P2 WP-A: Super Admin controls for tenant communications. The platform emergency
// stop (holds every workspace's communications; sign-in and security email are not affected) and
// each workspace's Communications features (off until switched on here; every change audited).
// The API answers with codes only; the texts live here.

const API = "/platform-admin/communications";

export type EmergencyStop = {
    active: boolean; reason: string | null; startedAt: string | null; startedByEmail: string | null;
    liftedAt: string | null; liftedByEmail: string | null; liftReason: string | null; version: number; updatedAt: string | null;
};
type FeatureCell = { state: CommunicationFeatureState; status: string | null; trialEndsAt: string | null; reason: string | null; updatedAt: string | null };
export type TenantGates = { tenantId: string; tenantName: string; tenantStatus: string | null; features: Record<string, FeatureCell> };
export type GatesData = { emergencyStop: EmergencyStop; tenants: TenantGates[] };

const ERROR_TEXT: Record<string, string> = {
    INVALID_INPUT: "Check the values and try again (a reason needs at least 5 characters).",
    CONFIRMATION_MISMATCH: "The confirmation text didn't match.",
    STOP_UNCHANGED: "The emergency stop is already in that state.",
    SETTINGS_CHANGED: "Someone else changed the emergency stop. Reload and try again.",
    FEATURE_UNAVAILABLE: "That feature isn't built yet and can't be switched on.",
    TENANT_NOT_FOUND: "Workspace not found.",
    RATE_LIMITED: "Too many changes in a short time. Wait a few minutes.",
    FORBIDDEN: "Only active platform admins can do this.",
    INTERNAL_ERROR: "Something went wrong. Try again.",
};

export function gateErrorText(caught: unknown) {
    const body = (caught as { body?: { code?: string; message?: string } })?.body;
    if (body?.code === "MODULE_DEPENDENCY" && body.message) return body.message;
    return (body?.code && ERROR_TEXT[body.code]) || "Something went wrong. Try again.";
}

const STATE_TEXT: Record<CommunicationFeatureState, { label: string; tone: StatusTone }> = {
    ON: { label: "On", tone: "success" },
    TRIAL: { label: "Trial", tone: "info" },
    OFF: { label: "Off", tone: "neutral" },
    SUSPENDED: { label: "Suspended", tone: "warning" },
    TRIAL_EXPIRED: { label: "Trial ended", tone: "warning" },
    UNAVAILABLE: { label: "Not built", tone: "neutral" },
};

export function FeatureStateBadge({ cell }: { cell: FeatureCell | undefined }) {
    const state = cell?.state ?? "OFF";
    const text = STATE_TEXT[state];
    const label = state === "TRIAL" && cell?.trialEndsAt ? `Trial until ${formatWorkspaceDateTime(cell.trialEndsAt)}` : text.label;
    return <StatusBadge tone={text.tone} label={label} />;
}

const reasonRule = (value: string) => (value.length < 5 ? "At least 5 characters." : value.length > 1000 ? "At most 1000 characters." : null);
const SWITCHABLE = COMMUNICATION_FEATURES.filter((feature) => feature.storage === "MODULE");

export function EmergencyStopPanel({ stop, onChanged }: { stop: EmergencyStop; onChanged: () => Promise<void> }) {
    const [reasonDialog, askReason] = useReasonDialog();
    const [busy, setBusy] = useState(false);
    const change = async () => {
        const starting = !stop.active;
        const reason = await askReason({
            title: starting ? "Stop all workspace communications?" : "Resume workspace communications?",
            description: starting
                ? "Every workspace's email, SMS and WhatsApp stops at once. Messages already queued are held and go out when you resume; anything asked for while stopped is recorded as not sent and is never sent later. Sign-in and security emails keep working."
                : "Queued workspace messages start sending again. Messages recorded as not sent during the stop stay unsent.",
            label: "Reason (recorded in the platform audit log)",
            confirmLabel: starting ? "Stop all workspace communications" : "Resume",
            required: true,
            destructive: starting,
            validate: reasonRule,
            typedConfirmation: starting ? "STOP" : "RESUME",
        });
        if (reason === null) return;
        setBusy(true);
        try {
            await apiFetch(`${API}/emergency-stop`, { method: "PUT", body: JSON.stringify({ active: starting, reason, confirmation: starting ? "STOP" : "RESUME", expectedVersion: stop.version }) });
            toast.success(starting ? "Workspace communications stopped" : "Workspace communications resumed");
        } catch (caught) {
            toast.error(gateErrorText(caught));
        } finally {
            setBusy(false);
            await onChanged();
        }
    };
    return (
        <Section
            title="Emergency stop"
            description="Holds every workspace's communications at once. Platform sign-in and security email is never affected."
            actions={(
                <Button type="button" variant={stop.active ? "outline" : "destructive"} disabled={busy} onClick={change}>
                    {stop.active ? "Resume workspace communications" : "Stop all workspace communications"}
                </Button>
            )}
        >
            <div className="min-w-0 space-y-2 text-sm" data-emergency-stop={stop.active ? "active" : "inactive"}>
                <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">Status</span>
                    <StatusBadge tone={stop.active ? "danger" : "success"} label={stop.active ? "Stopped" : "Running"} />
                </div>
                {stop.active ? (
                    <p className="break-words text-muted-foreground">
                        Stopped {stop.startedAt ? formatWorkspaceDateTime(stop.startedAt) : ""}{stop.startedByEmail ? ` by ${stop.startedByEmail}` : ""}. Reason: {stop.reason ?? "—"}
                    </p>
                ) : stop.liftedAt ? (
                    <p className="break-words text-muted-foreground">
                        Last resumed {formatWorkspaceDateTime(stop.liftedAt)}{stop.liftedByEmail ? ` by ${stop.liftedByEmail}` : ""}. Reason: {stop.liftReason ?? "—"}
                    </p>
                ) : null}
            </div>
            {reasonDialog}
        </Section>
    );
}

type Editing = { tenant: TenantGates; featureKey: string; status: string; trialEndsAt: string; reason: string };

export function FeatureChangeDialog({ editing, onClose, onSaved }: { editing: Editing | null; onClose: () => void; onSaved: () => Promise<void> }) {
    const [value, setValue] = useState<Editing | null>(editing);
    const [busy, setBusy] = useState(false);
    useEffect(() => { setValue(editing); }, [editing]);
    if (!value) return null;
    const feature = SWITCHABLE.find((item) => item.key === value.featureKey);
    const reasonError = value.reason.trim() ? reasonRule(value.reason.trim()) : "A reason is required.";
    const trialMissing = value.status === "TRIAL" && !value.trialEndsAt;
    const save = async () => {
        setBusy(true);
        try {
            const trialEndsAt = value.status === "TRIAL" ? new Date(`${value.trialEndsAt}T23:59:59`).toISOString() : null;
            await apiFetch(`${API}/gates/${encodeURIComponent(value.tenant.tenantId)}`, {
                method: "PATCH",
                body: JSON.stringify({ featureKey: value.featureKey, status: value.status, reason: value.reason.trim(), trialEndsAt }),
            });
            toast.success("Saved");
            onClose();
            await onSaved();
        } catch (caught) {
            toast.error(gateErrorText(caught));
        } finally {
            setBusy(false);
        }
    };
    return (
        <StandardDialog
            open
            onClose={onClose}
            title={`Communications for ${value.tenant.tenantName}`}
            subtitle="Recorded in the workspace's module log and the platform audit log."
            maxWidth="xs"
            actions={(
                <>
                    <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
                    <Button type="button" disabled={busy || !!reasonError || trialMissing || (!feature?.built && value.status !== "DISABLED")} onClick={save}>Save</Button>
                </>
            )}
        >
            <div className="space-y-4">
                <div className="space-y-1.5">
                    <Label htmlFor="comm-gate-feature">Feature</Label>
                    <Select value={value.featureKey} onValueChange={(featureKey) => setValue({ ...value, featureKey, status: value.tenant.features[featureKey]?.status ?? "DISABLED" })}>
                        <SelectTrigger id="comm-gate-feature" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            {SWITCHABLE.map((item) => <SelectItem key={item.key} value={item.key}>{item.name}{item.built ? "" : " (not built)"}</SelectItem>)}
                        </SelectContent>
                    </Select>
                    {feature ? <p className="text-xs text-muted-foreground">{feature.description}</p> : null}
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="comm-gate-status">Status</Label>
                    <Select value={value.status} onValueChange={(status) => setValue({ ...value, status })}>
                        <SelectTrigger id="comm-gate-status" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value="ENABLED">On</SelectItem>
                            <SelectItem value="TRIAL">Trial</SelectItem>
                            <SelectItem value="DISABLED">Off</SelectItem>
                            <SelectItem value="SUSPENDED">Suspended</SelectItem>
                        </SelectContent>
                    </Select>
                </div>
                {value.status === "TRIAL" ? (
                    <div className="space-y-1.5">
                        <Label htmlFor="comm-gate-trial">Trial ends on</Label>
                        <Input id="comm-gate-trial" type="date" value={value.trialEndsAt} onChange={(event) => setValue({ ...value, trialEndsAt: event.target.value })} />
                        <p className="text-xs text-muted-foreground">Sending stops the moment the trial ends.</p>
                    </div>
                ) : null}
                <div className="space-y-1.5">
                    <Label htmlFor="comm-gate-reason">Reason</Label>
                    <Textarea id="comm-gate-reason" value={value.reason} onChange={(event) => setValue({ ...value, reason: event.target.value })} aria-invalid={value.reason.trim() && reasonError ? true : undefined} />
                    {value.reason.trim() && reasonError ? <p className="text-xs text-destructive">{reasonError}</p> : null}
                </div>
            </div>
        </StandardDialog>
    );
}

export function TenantGatesTable({ tenants: allTenants, onEdit }: { tenants: TenantGates[]; onEdit: (tenant: TenantGates) => void }) {
    // PA-07: search and "only with a feature on" / "only with problems" (suspended workspace, suspended feature or ended trial).
    const [search, setSearch] = useState("");
    const [mode, setMode] = useState<WorkspaceFilterMode>("all");
    if (!allTenants.length) return <p className="text-sm text-muted-foreground">No workspaces yet.</p>;
    const states = (tenant: TenantGates) => Object.values(tenant.features).map((cell) => cell?.state ?? "OFF");
    const tenants = filterWorkspaceRows(allTenants, search, mode, {
        enabled: (tenant) => states(tenant).some((state) => state === "ON" || state === "TRIAL"),
        problems: (tenant) => (!!tenant.tenantStatus && tenant.tenantStatus !== "ACTIVE") || states(tenant).some((state) => state === "SUSPENDED" || state === "TRIAL_EXPIRED"),
    });
    return (
        <div className="min-w-0 space-y-3">
        <WorkspaceFilterBar id="gates-workspaces" search={search} onSearch={setSearch} mode={mode} onMode={setMode} enabledLabel="With a feature on" problemsLabel="With problems" shown={tenants.length} total={allTenants.length} />
        <div className="overflow-x-auto">
            <Table exportName="Email features by workspace" data-phone-cards>
                <TableHeader>
                    <TableRow>
                        <TableHead>Workspace</TableHead>
                        {COMMUNICATION_FEATURES.map((feature) => <TableHead key={feature.key}>{feature.name}</TableHead>)}
                        <TableHead><span className="sr-only">Change</span></TableHead>
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {tenants.map((tenant) => (
                        <TableRow key={tenant.tenantId} data-tenant-row={tenant.tenantId}>
                            <TableCell className="min-w-0 break-words font-medium">
                                {tenant.tenantName}
                                {tenant.tenantStatus && tenant.tenantStatus !== "ACTIVE" ? <span className="ml-2"><StatusBadge tone="warning" label="Suspended workspace" /></span> : null}
                            </TableCell>
                            {COMMUNICATION_FEATURES.map((feature) => <TableCell key={feature.key}><FeatureStateBadge cell={tenant.features[feature.key]} /></TableCell>)}
                            <TableCell>
                                <Button type="button" size="sm" variant="outline" onClick={() => onEdit(tenant)} aria-label={`Change Communications features for ${tenant.tenantName}`}>Change</Button>
                            </TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
            {!tenants.length ? <p className="py-3 text-sm text-muted-foreground">No workspaces match.</p> : null}
        </div>
        </div>
    );
}

export function PlatformGatesConsole() {
    const [data, setData] = useState<GatesData | null>(null);
    const [failed, setFailed] = useState(false);
    const [editing, setEditing] = useState<Editing | null>(null);
    const load = useCallback(async () => {
        setFailed(false);
        try { setData(await apiFetch<GatesData>(`${API}/gates`)); } catch { setFailed(true); }
    }, []);
    useEffect(() => { void load(); }, [load]);
    if (failed) return <ErrorState title="Communications controls couldn't be loaded" onRetry={load} />;
    if (!data) return <FormSkeleton rows={3} />;
    return (
        <div className="min-w-0">
            <EmergencyStopPanel stop={data.emergencyStop} onChanged={load} />
            <Section
                title="Workspace features"
                description={<>Every Communications feature is off for a workspace until switched on here. A trial stops sending the moment it ends. Email domains (and the domain limit) are set on the <HoverLink className="underline underline-offset-2" href="/platform-admin/communications/email-domains">Email domains</HoverLink> page. These features only affect the new Communications service, not today&apos;s email connectors.</>}
            >
                <TenantGatesTable
                    tenants={data.tenants}
                    onEdit={(tenant) => setEditing({ tenant, featureKey: SWITCHABLE[0].key, status: tenant.features[SWITCHABLE[0].key]?.status ?? "DISABLED", trialEndsAt: "", reason: "" })}
                />
            </Section>
            <FeatureChangeDialog editing={editing} onClose={() => setEditing(null)} onSaved={load} />
        </div>
    );
}
