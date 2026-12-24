'use client';

import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, CheckCircle2, CircleHelp, RotateCw, Search, ShieldOff, TriangleAlert, XCircle } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from '@/components/ui/table';
import { SettingsSections } from '@/components/layout/settings-sections';
import { PageHeader } from '@/components/layout/page-header';
import { ErrorState } from '@/components/common/error-state';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { StatCard } from '@/components/dashboard/stat-card';
import { StatusBadge } from '@/components/common/status-badge';
import { plainStatus } from '@/lib/display/labels';
import { apiFetch } from '@/lib/api';
import { formatWorkspaceRelativeTime } from '@/lib/date-format';
import { toast } from 'sonner';
import { humanizeEnum } from "@/lib/display/status";

interface PlatformAdminApp {
    id: string;
    ownerTenantId: string;
    ownerTenantName: string;
    name: string;
    category: string;
    isActive: boolean;
    // One row per (app, installing tenant) -- a published app can have several. tenantId/
    // tenantName/installStatus are null only for the (rare) case of an app with no install row
    // at all.
    tenantId: string | null;
    tenantName: string | null;
    installStatus: string | null;
    createdAt: string;
    publishStatus?: string;
    trustLevel?: string;
}

interface PendingVersion {
    id: string;
    appId: string;
    appName: string;
    ownerTenantName: string;
    version: number;
    changeNotes: string | null;
    createdAt: string;
    publishStatus: string;
}

interface PendingPlatformPermissionChange {
    id: string;
    tenantId: string;
    appId: string;
    appName: string;
    pendingPlatformPermissions: Record<string, string>;
    updatedAt: string;
}

interface AppTenantBlock {
    id: string;
    appId: string;
    appName: string;
    tenantId: string;
    tenantName: string;
    reason: string | null;
    createdAt: string;
}

interface SuspectedOutage {
    hostname: string;
    affectedAppCount: number;
}

interface TenantSummary {
    id: string;
    name: string;
}

// What the API calls an app's health and trust level, in words (the stored codes are never shown).
const HEALTH_STATUS: Record<string, { label: string; icon: React.ReactNode }> = {
    OK: { label: 'Working', icon: <CheckCircle2 /> },
    DEGRADED: { label: 'Failing sometimes', icon: <TriangleAlert /> },
    ERROR: { label: 'Failing', icon: <XCircle /> },
    UNKNOWN: { label: 'Not checked yet', icon: <CircleHelp /> },
};

const TRUST_LEVELS = ['UNVERIFIED', 'VERIFIED', 'TRUSTED'] as const;
const TRUST_LEVEL_LABEL: Record<string, string> = { UNVERIFIED: 'Unverified', VERIFIED: 'Verified', TRUSTED: 'Trusted' };
const TRUST_LEVEL_CLASSNAMES: Record<string, string> = {
    UNVERIFIED: 'border-muted bg-muted text-muted-foreground',
    VERIFIED: 'border-status-info bg-status-info text-status-info-foreground',
    TRUSTED: 'border-status-success bg-status-success text-status-success-foreground',
};

const cardTitle = 'text-sm';

export default function PlatformMarketplacePage() {
    const confirm = useConfirm();
    const askText = useAskText();
    const [apps, setApps] = useState<PlatformAdminApp[]>([]);
    const [healthOverview, setHealthOverview] = useState<Record<string, number> | null>(null);
    const [pendingVersions, setPendingVersions] = useState<PendingVersion[]>([]);
    const [pendingPlatformPermissions, setPendingPlatformPermissions] = useState<PendingPlatformPermissionChange[]>([]);
    const [suspectedOutages, setSuspectedOutages] = useState<SuspectedOutage[]>([]);
    const [blocks, setBlocks] = useState<AppTenantBlock[]>([]);
    const [tenants, setTenants] = useState<TenantSummary[]>([]);
    const [loading, setLoading] = useState(true);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [reviewingId, setReviewingId] = useState<string | null>(null);
    const [permissionReviewingId, setPermissionReviewingId] = useState<string | null>(null);
    const [trustSavingId, setTrustSavingId] = useState<string | null>(null);

    const [loadError, setLoadError] = useState(false);
    const [search, setSearch] = useState('');
    const requestVersion = useRef(0);
    const load = useCallback(() => {
        const version = ++requestVersion.current;
        setLoadError(false);
        setLoading(true);
        Promise.all([
            apiFetch<PlatformAdminApp[]>('/platform-admin/marketplace/apps'),
            apiFetch<Record<string, number>>('/platform-admin/marketplace/health-overview'),
            apiFetch<PendingVersion[]>('/platform-admin/marketplace/pending-versions'),
            apiFetch<PendingPlatformPermissionChange[]>('/platform-admin/marketplace/pending-platform-permission-changes'),
            apiFetch<SuspectedOutage[]>('/platform-admin/marketplace/suspected-outages'),
            apiFetch<AppTenantBlock[]>('/platform-admin/marketplace/blocks'),
            apiFetch<TenantSummary[]>('/platform-admin/tenants'),
        ])
            .then(([appsData, healthData, versionsData, permissionChangesData, outagesData, blocksData, tenantsData]) => {
                if (version !== requestVersion.current) return;
                setApps(Array.isArray(appsData) ? appsData : []);
                setHealthOverview(healthData);
                setPendingVersions(Array.isArray(versionsData) ? versionsData : []);
                setPendingPlatformPermissions(Array.isArray(permissionChangesData) ? permissionChangesData : []);
                setSuspectedOutages(Array.isArray(outagesData) ? outagesData : []);
                setBlocks(Array.isArray(blocksData) ? blocksData : []);
                setTenants(Array.isArray(tenantsData) ? tenantsData : []);
            })
            .catch(() => { if (version === requestVersion.current) setLoadError(true); })
            .finally(() => { if (version === requestVersion.current) setLoading(false); });
    }, []);

    useEffect(() => { load(); return () => { requestVersion.current++; }; }, [load]);

    const changeTrustLevel = async (app: PlatformAdminApp, trustLevel: string) => {
        setTrustSavingId(app.id);
        try {
            await apiFetch(`/platform-admin/marketplace/apps/${app.id}/trust-level`, { method: 'POST', body: JSON.stringify({ trustLevel }) });
            toast.success(`"${app.name}" is now ${(TRUST_LEVEL_LABEL[trustLevel] ?? humanizeEnum(trustLevel)).toLowerCase()}`);
            load();
        } catch (error: any) {
            toast.error(error?.message || "The trust level couldn't be changed");
        } finally {
            setTrustSavingId(null);
        }
    };

    const blockTenant = async (app: PlatformAdminApp) => {
        const findTenant = (name: string) => tenants.find((t) => t.name.toLowerCase() === name.trim().toLowerCase());
        const tenantName = await askText({
            title: `Block a workspace from “${app.name}”`,
            // Only new install requests are refused (blockAppForTenant, marketplace-postgres.ts); an install the workspace has is untouched.
            description: "The workspace can no longer ask to install this app. An install it already has keeps working.",
            label: "Workspace name",
            confirmLabel: "Continue",
            singleLine: true,
            required: true,
            validate: (value) => {
                const match = findTenant(value);
                if (!match) return "No workspace has that name";
                if (match.id === app.ownerTenantId) return "This is the workspace that owns the app";
                return null;
            },
        });
        if (tenantName === null) return;
        const tenant = findTenant(tenantName);
        if (!tenant) return;
        const reason = await askText({ title: `Block ${tenant.name}?`, label: "Reason (optional, kept in the audit trail)", confirmLabel: "Block workspace", destructive: true });
        if (reason === null) return;
        setBusyId(`block:${app.id}`);
        try {
            await apiFetch(`/platform-admin/marketplace/apps/${app.id}/blocks`, { method: 'POST', body: JSON.stringify({ tenantId: tenant.id, reason: reason || null }) });
            toast.success(`"${tenant.name}" blocked from "${app.name}"`);
            load();
        } catch (error: any) {
            toast.error(error?.message || "The workspace couldn't be blocked");
        } finally {
            setBusyId(null);
        }
    };

    const unblockTenant = async (block: AppTenantBlock) => {
        setBusyId(`unblock:${block.id}`);
        try {
            await apiFetch(`/platform-admin/marketplace/apps/${block.appId}/blocks/${block.tenantId}`, { method: 'DELETE' });
            toast.success(`"${block.tenantName}" unblocked from "${block.appName}"`);
            load();
        } catch (error: any) {
            toast.error(error?.message || "The workspace couldn't be unblocked");
        } finally {
            setBusyId(null);
        }
    };

    const reviewVersion = async (version: PendingVersion, action: 'approve' | 'reject') => {
        let reason: string | null = null;
        if (action === 'reject') {
            reason = await askText({ title: `Reject ${version.appName} v${version.version}?`, description: "The developer sees the reason.", label: "Reason (optional)", confirmLabel: "Reject version", destructive: true });
            if (reason === null) return;
        }
        setReviewingId(version.id);
        try {
            await apiFetch(`/platform-admin/marketplace/versions/${version.id}/${action}`, {
                method: 'POST',
                body: action === 'reject' ? JSON.stringify({ reason: reason || null }) : undefined,
            });
            toast.success(
                action === 'approve'
                    ? version.publishStatus === 'PENDING_REVIEW'
                        ? `"${version.appName}" published to the catalog`
                        : `v${version.version} approved`
                    : `v${version.version} rejected`,
            );
            load();
        } catch (error: any) {
            toast.error(error?.message || `The version couldn't be ${action === 'approve' ? 'approved' : 'rejected'}`);
        } finally {
            setReviewingId(null);
        }
    };

    // Gap checklist Module 16's scoped-app-permissions sub-item, "platform-admin-only restricted
    // capabilities", built per explicit user decision: any write-scope permission an install
    // requested (at initial approval or a later upgrade) needs this separate sign-off.
    const reviewPlatformPermissionChange = async (change: PendingPlatformPermissionChange, action: 'approve' | 'reject') => {
        // The reject endpoint takes no reason (only tenantId), so this is a plain confirm.
        if (action === 'reject') {
            const tenantName = tenants.find((t) => t.id === change.tenantId)?.name ?? 'this workspace';
            const ok = await confirm({
                title: `Reject write access for “${change.appName}”?`,
                description: `The request from ${tenantName} is cleared and the app keeps only the access it already has.`,
                confirmLabel: 'Reject request',
                destructive: true,
            });
            if (!ok) return;
        }
        setPermissionReviewingId(change.id);
        try {
            await apiFetch(`/platform-admin/marketplace/installs/${change.id}/${action}-platform-permissions`, {
                method: 'POST',
                body: JSON.stringify({ tenantId: change.tenantId }),
            });
            toast.success(action === 'approve' ? `Write access granted for "${change.appName}"` : `Write access request rejected for "${change.appName}"`);
            load();
        } catch (error: any) {
            toast.error(error?.message || `The request couldn't be ${action === 'approve' ? 'approved' : 'rejected'}`);
        } finally {
            setPermissionReviewingId(null);
        }
    };

    const unpublishApp = async (app: PlatformAdminApp) => {
        const reason = await askText({ title: `Unpublish “${app.name}”?`, description: "It leaves the catalog. Workspaces that already installed it keep it.", label: "Reason (optional, kept in the audit trail)", confirmLabel: "Unpublish", destructive: true });
        if (reason === null) return;
        setBusyId(`unpublish:${app.id}`);
        try {
            await apiFetch(`/platform-admin/marketplace/apps/${app.id}/unpublish`, { method: 'POST', body: JSON.stringify({ reason: reason || null }) });
            toast.success(`"${app.name}" removed from the catalog`);
            load();
        } catch (error: any) {
            toast.error(error?.message || "The app couldn't be unpublished");
        } finally {
            setBusyId(null);
        }
    };

    const suspendApp = async (app: PlatformAdminApp) => {
        const reason = await askText({ title: `Suspend “${app.name}”?`, description: "It stops working in every workspace that installed it until it is reinstated.", label: "Reason (optional, kept in the audit trail)", confirmLabel: "Suspend app", destructive: true });
        if (reason === null) return;
        setBusyId(app.id);
        try {
            await apiFetch(`/platform-admin/marketplace/apps/${app.id}/suspend`, {
                method: 'POST',
                body: JSON.stringify({ reason: reason || null }),
            });
            toast.success(`"${app.name}" suspended`);
            load();
        } catch (error: any) {
            toast.error(error?.message || "The app couldn't be suspended");
        } finally {
            setBusyId(null);
        }
    };

    const rotateSecret = async (app: PlatformAdminApp) => {
        if (!app.tenantId) return;
        if (!(await confirm({ title: `Rotate ${app.tenantName}'s credential for “${app.name}”?`, description: "The current credential stops working straight away, so that workspace has to update its integration.", confirmLabel: "Rotate credential", destructive: true }))) return;
        setBusyId(`${app.id}:${app.tenantId}`);
        try {
            await apiFetch(`/platform-admin/marketplace/apps/${app.id}/rotate-secret`, { method: 'POST', body: JSON.stringify({ tenantId: app.tenantId }) });
            toast.success('Credential rotated. Tell the workspace to update its integration.');
        } catch (error: any) {
            toast.error(error?.message || "The credential couldn't be rotated");
        } finally {
            setBusyId(null);
        }
    };

    const visibleApps = apps.filter(app => [app.name, app.ownerTenantName, app.tenantName, app.category].some(value => value?.toLowerCase().includes(search.trim().toLowerCase())));

    return (
        <div className="min-w-0">
            <PageHeader title="Marketplace" description="Review apps before they are published, approve write access, manage installs and watch app health." />
            {loading ? <p role="status" className="text-sm text-muted-foreground">Loading marketplace…</p> : loadError ? <ErrorState description="Marketplace could not be loaded." onRetry={load} /> : <SettingsSections label="Marketplace section" sections={[
            { id: 'reviews', label: `Reviews (${pendingVersions.length + pendingPlatformPermissions.length})`, content: <div className="grid min-w-0 gap-3 xl:grid-cols-2">
            <Card className="min-w-0">
                <CardHeader>
                    <CardTitle className={cardTitle}>Versions waiting for review</CardTitle>
                    <CardDescription>
                        Approving an app&apos;s first version publishes it for every workspace. Approving a later
                        version lets the published app&apos;s change go live.
                    </CardDescription>
                </CardHeader>
                <CardContent className="min-w-0">
                    {pendingVersions.length === 0 ? (
                        <p className="text-sm text-muted-foreground">Nothing is waiting for review.</p>
                    ) : (
                        <div className="divide-y">
                            {pendingVersions.map((version) => (
                                <div key={version.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
                                    <div className="min-w-0 max-w-full break-words">
                                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                                            <p className="min-w-0 max-w-full break-words text-sm font-medium">{version.appName}</p>
                                            <Badge variant="outline">v{version.version}</Badge>
                                            <Badge variant="outline" className="max-w-full whitespace-normal break-all">{version.ownerTenantName}</Badge>
                                            {version.publishStatus === 'PENDING_REVIEW' && <Badge>First publish</Badge>}
                                        </div>
                                        {version.changeNotes && <p className="text-xs text-muted-foreground">{version.changeNotes}</p>}
                                        <p className="text-xs text-muted-foreground">Submitted {formatWorkspaceRelativeTime(version.createdAt)}</p>
                                    </div>
                                    <div className="flex items-center gap-1.5">
                                        <Button variant="outline" size="sm" disabled={reviewingId === version.id} onClick={() => reviewVersion(version, 'reject')}>
                                            <XCircle className="size-3.5" />
                                            Reject
                                        </Button>
                                        <Button size="sm" disabled={reviewingId === version.id} onClick={() => reviewVersion(version, 'approve')}>
                                            <CheckCircle2 className="size-3.5" />
                                            Approve
                                        </Button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

            <Card className="min-w-0">
                <CardHeader>
                    <CardTitle className={cardTitle}>Write access waiting for approval</CardTitle>
                    <CardDescription>
                        When an app asks to change records in a module (at install or in a later version), a
                        Super Admin has to approve it here. Read-only access needs only the workspace admin.
                    </CardDescription>
                </CardHeader>
                <CardContent className="min-w-0">
                    {pendingPlatformPermissions.length === 0 ? (
                        <p className="text-sm text-muted-foreground">Nothing is waiting for review.</p>
                    ) : (
                        <div className="divide-y">
                            {pendingPlatformPermissions.map((change) => (
                                <div key={change.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
                                    <div className="min-w-0 max-w-full break-words">
                                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                                            <p className="min-w-0 max-w-full break-words text-sm font-medium">{change.appName}</p>
                                            <Badge variant="outline" className="max-w-full whitespace-normal break-all" title={change.tenantId}>{tenants.find((t) => t.id === change.tenantId)?.name ?? "A workspace that isn't listed"}</Badge>
                                        </div>
                                        <p className="text-xs text-muted-foreground">
                                            Asks to change: {Object.keys(change.pendingPlatformPermissions).map((key) => humanizeEnum(key)).join(", ")}
                                        </p>
                                        <p className="text-xs text-muted-foreground">Updated {formatWorkspaceRelativeTime(change.updatedAt)}</p>
                                    </div>
                                    <div className="flex items-center gap-1.5">
                                        <Button variant="outline" size="sm" disabled={permissionReviewingId === change.id} onClick={() => reviewPlatformPermissionChange(change, 'reject')}>
                                            <XCircle className="size-3.5" />
                                            Reject
                                        </Button>
                                        <Button size="sm" disabled={permissionReviewingId === change.id} onClick={() => reviewPlatformPermissionChange(change, 'approve')}>
                                            <CheckCircle2 className="size-3.5" />
                                            Approve
                                        </Button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

            </div> },
            { id: 'blocks', label: `Blocked installs (${blocks.length})`, content: <Card className="min-w-0">
                <CardHeader>
                    <CardTitle className={cardTitle}>Blocked installs</CardTitle>
                    <CardDescription>
                        Workspaces a Super Admin has blocked from installing one app. Only new install requests
                        are blocked; an install the workspace already had is not affected. To block one, open
                        Registered apps and choose Block workspace.
                    </CardDescription>
                </CardHeader>
                <CardContent className="min-w-0">
                    {blocks.length === 0 ? (
                        <p className="text-sm text-muted-foreground">No workspace is blocked from any app.</p>
                    ) : (
                        <div className="divide-y">
                            {blocks.map((block) => (
                                <div key={block.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
                                    <div className="min-w-0 max-w-full break-words">
                                        <p className="text-sm">
                                            <span className="font-medium">{block.tenantName}</span> blocked from{' '}
                                            <span className="font-medium">{block.appName}</span>
                                        </p>
                                        {block.reason && <p className="text-xs text-muted-foreground">{block.reason}</p>}
                                    </div>
                                    <Button variant="outline" size="sm" disabled={busyId === `unblock:${block.id}`} onClick={() => unblockTenant(block)}>
                                        Unblock
                                    </Button>
                                </div>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

             },
            { id: 'health', label: 'App health', content: <div className="min-w-0 space-y-3">
                <p className="text-sm text-muted-foreground">How many installed apps are in each state, across the platform. Counts only; no workspace, app or record is named here.</p>
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                    {healthOverview && Object.entries(healthOverview).map(([status, count]) => (
                        <StatCard key={status} title={HEALTH_STATUS[status]?.label ?? humanizeEnum(status)} value={count} icon={HEALTH_STATUS[status]?.icon ?? <Activity />} />
                    ))}
                </div>
                {suspectedOutages.length > 0 && (
                    <div className="space-y-2">
                        <h2 className="text-sm font-semibold">Providers that may be down</h2>
                        {suspectedOutages.map((outage) => (
                            <div key={outage.hostname} className="flex min-w-0 flex-wrap items-center justify-between gap-2 break-all rounded-md border border-status-warning bg-status-warning px-3 py-1.5 text-sm">
                                <span className="font-medium">{outage.hostname}</span>
                                <span className="text-xs text-muted-foreground">{outage.affectedAppCount} {outage.affectedAppCount === 1 ? 'app is' : 'apps are'} failing now, across workspaces</span>
                            </div>
                        ))}
                    </div>
                )}
            </div> },
            { id: 'apps', label: `Registered apps (${apps.length})`, content: <div className="min-w-0 space-y-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-3">
                        <div className="relative min-w-0 flex-1 basis-64 sm:max-w-sm">
                            <label htmlFor="app-search" className="sr-only">Search registered apps</label>
                            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                            <Input id="app-search" className="pl-8" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search by app, owner, workspace or category" />
                        </div>
                        <p className="text-xs text-muted-foreground" role="status">One row for each install. {visibleApps.length === apps.length ? `${apps.length} ${apps.length === 1 ? 'row' : 'rows'}` : `${visibleApps.length} of ${apps.length} rows`}.</p>
                    </div>
                    {visibleApps.length === 0 ? (
                        <p className="rounded-lg border bg-card px-4 py-3 text-sm text-muted-foreground">{apps.length ? 'No apps match your search.' : 'No apps are registered on this platform yet.'}</p>
                    ) : (
                        <Card className="min-w-0 gap-0 overflow-x-auto py-0">
                        <Table exportName="Marketplace apps" className="min-w-[1000px]">
                            <TableHeader>
                                <TableRow>
                                    <TableHead>App</TableHead>
                                    <TableHead>Owner</TableHead>
                                    <TableHead>Installed in</TableHead>
                                    <TableHead>Category</TableHead>
                                    <TableHead>Install</TableHead>
                                    <TableHead>Trust level</TableHead>
                                    <TableHead>Registered</TableHead>
                                    <TableHead className="text-right">Actions</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {/* Names wrap between words: breaking anywhere let the four row buttons squeeze them to one letter a line. */}
                                {visibleApps.map((app) => (
                                    <TableRow key={`${app.id}:${app.tenantId ?? 'no-install'}`}>
                                        <TableCell className="max-w-60 whitespace-normal break-words font-medium">{app.name}</TableCell>
                                        <TableCell className="max-w-60 whitespace-normal break-words">{app.ownerTenantName}</TableCell>
                                        <TableCell className="max-w-60 whitespace-normal break-words">{app.tenantName ?? '—'}</TableCell>
                                        <TableCell>{humanizeEnum(app.category)}</TableCell>
                                        <TableCell>
                                            {app.isActive
                                                ? (app.installStatus ? <StatusBadge tone={app.installStatus === 'ACTIVE' ? 'success' : 'neutral'} label={plainStatus(app.installStatus)} /> : <StatusBadge tone="neutral" label="Not installed" />)
                                                : <StatusBadge tone="danger" label="Suspended by the platform" />}
                                        </TableCell>
                                        <TableCell>
                                            <Select value={app.trustLevel ?? 'UNVERIFIED'} disabled={trustSavingId === app.id} onValueChange={(value) => changeTrustLevel(app, value)}>
                                                <SelectTrigger size="sm" aria-label={`Trust level for ${app.name}`} className={`w-32 ${TRUST_LEVEL_CLASSNAMES[app.trustLevel ?? 'UNVERIFIED'] ?? ''}`}><SelectValue /></SelectTrigger>
                                                <SelectContent>
                                                    {TRUST_LEVELS.map((level) => <SelectItem key={level} value={level}>{TRUST_LEVEL_LABEL[level]}</SelectItem>)}
                                                </SelectContent>
                                            </Select>
                                        </TableCell>
                                        <TableCell className="text-xs text-muted-foreground">{formatWorkspaceRelativeTime(app.createdAt)}</TableCell>
                                        <TableCell className="text-right">
                                            <div className="flex justify-end gap-1.5">
                                                <Button
                                                    variant="outline"
                                                    size="sm"
                                                    disabled={!app.tenantId || busyId === `${app.id}:${app.tenantId}`}
                                                    onClick={() => rotateSecret(app)}
                                                >
                                                    <RotateCw className="size-3.5" />
                                                    Rotate credential
                                                </Button>
                                                {app.publishStatus === 'PUBLISHED' && (
                                                    <Button variant="outline" size="sm" disabled={busyId === `block:${app.id}`} onClick={() => blockTenant(app)}>
                                                        Block workspace
                                                    </Button>
                                                )}
                                                {app.publishStatus === 'PUBLISHED' && (
                                                    <Button
                                                        variant="outline"
                                                        size="sm"
                                                        disabled={busyId === `unpublish:${app.id}`}
                                                        onClick={() => unpublishApp(app)}
                                                    >
                                                        Unpublish
                                                    </Button>
                                                )}
                                                <Button
                                                    variant="outline"
                                                    size="sm"
                                                    className="text-destructive hover:text-destructive"
                                                    disabled={busyId === app.id || !app.isActive}
                                                    onClick={() => suspendApp(app)}
                                                >
                                                    <ShieldOff className="size-3.5" />
                                                    Suspend
                                                </Button>
                                            </div>
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                        </Card>
                    )}
            </div> }
            ]} />}
        </div>
    );
}
