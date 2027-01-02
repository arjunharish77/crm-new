"use client";

import { PageHeader } from "@/components/layout/page-header";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { RefreshCw } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { HoverLink } from "@/components/common/hover-link";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SettingsSections } from "@/components/layout/settings-sections";
import { DescriptionList, Section } from "@/components/common/section";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { useFeature } from "@/components/auth/feature-gate";
import { plainStatus } from "@/lib/display/labels";

type ReconciliationRow = {
    id: string;
    name: string;
    email: string;
    status: string;
    externalId: string;
    lastActivity: string | null;
    stale: boolean;
};

type SyncLogRow = {
    id: string;
    resourceType: string;
    resourceId: string | null;
    action: string;
    status: string;
    errorMessage: string | null;
    createdAt: string;
};

export default function ScimPage() {
    const apiAccessEnabled = useFeature("apiAccessEnabled");
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [reconciliation, setReconciliation] = useState<ReconciliationRow[]>([]);
    const [syncLog, setSyncLog] = useState<SyncLogRow[]>([]);
    const [roles, setRoles] = useState<Array<{ id: string; name: string }>>([]);
    const [defaultScimRoleId, setDefaultScimRoleId] = useState("");
    const [saveError, setSaveError] = useState("");
    const [savingDefaultRole, setSavingDefaultRole] = useState(false);

    const load = () => {
        if (!apiAccessEnabled) {
            setLoading(false);
            return;
        }
        setLoading(true);
        setLoadError(false);
        Promise.all([
            apiFetch<ReconciliationRow[]>("/admin/scim/reconciliation"),
            apiFetch<SyncLogRow[]>("/admin/scim/sync-log"),
            apiFetch<{ defaultScimRoleId: string | null }>("/admin/scim/default-role"),
            apiFetch<Array<{ id: string; name: string }>>("/roles"),
        ])
            .then(([reconciliationData, syncLogData, defaultRoleData, rolesData]) => {
                setReconciliation(Array.isArray(reconciliationData) ? reconciliationData : []);
                setSyncLog(Array.isArray(syncLogData) ? syncLogData : []);
                setDefaultScimRoleId(defaultRoleData?.defaultScimRoleId ?? "");
                setRoles(Array.isArray(rolesData) ? rolesData : []);
            })
            .catch(() => setLoadError(true))
            .finally(() => setLoading(false));
    };

    useEffect(load, [apiAccessEnabled]);

    const saveDefaultRole = async (value: string) => {
        if (savingDefaultRole) return;
        setSaveError("");
        setSavingDefaultRole(true);
        try {
            await apiFetch("/admin/scim/default-role", {
                method: "PATCH",
                body: JSON.stringify({ defaultScimRoleId: value || null }),
            });
            setDefaultScimRoleId(value);
            toast.success("Default SCIM role updated");
        } catch (error: any) {
            setSaveError(error?.message || "Failed to update default SCIM role");
        } finally {
            setSavingDefaultRole(false);
        }
    };

    if (!apiAccessEnabled) {
        return (
            <div className="min-w-0">
                <PageHeader title="User provisioning (SCIM)" description="Create and remove users from your identity provider." />
                <p className="text-sm text-muted-foreground">API access is not turned on for this workspace. Provisioning signs in with an API key, so ask Unnatify to turn API access on first.</p>
            </div>
        );
    }

    const setup = (
        <div className="min-w-0">
            <Section layout="split" title="Connection" description="What to enter in your identity provider.">
                <DescriptionList items={[
                    { label: "SCIM address", value: <code className="break-all">/api/scim/v2</code> },
                    { label: "Signs in with", value: <>An API key with Users (SCIM provisioning) access. <HoverLink href="/dashboard/settings/security/api-keys" className="text-primary hover:underline">API keys</HoverLink></> },
                    { label: "Sign-in", value: <>People created this way still need a password before they can sign in; set it in <HoverLink href="/dashboard/settings/access/users" className="text-primary hover:underline">Users</HoverLink>. There is no single sign-on.</> },
                ]} />
            </Section>
            <Section layout="split" title="Default role" description="Used when a new person has no matching role from the identity provider and their team has no default role.">
                {saveError && <p role="alert" className="break-words text-sm text-destructive">{saveError}</p>}
                <Select value={defaultScimRoleId || "none"} onValueChange={(value) => saveDefaultRole(value === "none" ? "" : value)} disabled={savingDefaultRole || loading || loadError}>
                    <SelectTrigger id="scim-default-role" aria-label="Default role for new people" className="w-64 max-w-full"><SelectValue placeholder="None" /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="none">None</SelectItem>
                        {roles.map((role) => <SelectItem key={role.id} value={role.id}>{role.name}</SelectItem>)}
                    </SelectContent>
                </Select>
            </Section>
        </div>
    );

    const people = loading ? <TableSkeleton rows={4} columns={4} hasToolbar={false} /> : reconciliation.length === 0 ? (
        <EmptyState variant="inline" title="Nobody has been created by your identity provider yet" />
    ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
            <Table data-phone-cards exportName="Provisioned people">
                <TableHeader><TableRow><TableHead>Person</TableHead><TableHead>External ID</TableHead><TableHead>Status</TableHead><TableHead>Last sync</TableHead></TableRow></TableHeader>
                <TableBody>
                    {reconciliation.map((row) => (
                        <TableRow key={row.id}>
                            <TableCell className="max-w-[22rem] whitespace-normal"><span className="break-words font-medium">{row.name}</span><span className="block break-all text-xs text-muted-foreground">{row.email}</span></TableCell>
                            <TableCell data-label="External ID" className="max-w-[16rem] whitespace-normal break-all">{row.externalId}</TableCell>
                            <TableCell data-label="Status"><StatusBadge tone={row.status === "ACTIVE" ? "success" : "neutral"} label={plainStatus(row.status)} /></TableCell>
                            <TableCell data-label="Last sync">{row.stale ? <StatusBadge tone="warning" label="Nothing for 30 days or more" /> : formatWorkspaceRelativeTime(row.lastActivity!)}</TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </div>
    );

    const log = loading ? <TableSkeleton rows={4} columns={4} hasToolbar={false} /> : syncLog.length === 0 ? (
        <EmptyState variant="inline" title="No sync activity yet" />
    ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
            <Table data-phone-cards exportName="Provisioning sync log">
                <TableHeader><TableRow><TableHead>When</TableHead><TableHead>What</TableHead><TableHead>Result</TableHead><TableHead>Problem</TableHead></TableRow></TableHeader>
                <TableBody>
                    {syncLog.map((row) => (
                        <TableRow key={row.id}>
                            <TableCell>{formatWorkspaceDateTime(row.createdAt)}</TableCell>
                            <TableCell data-label="What"><span className="font-medium">{row.resourceType}</span> {row.action.toLowerCase()}</TableCell>
                            <TableCell data-label="Result"><StatusBadge tone={row.status === "SUCCESS" ? "success" : row.status === "ERROR" ? "danger" : "neutral"} label={plainStatus(row.status)} /></TableCell>
                            <TableCell data-label="Problem" className="max-w-[26rem] whitespace-normal break-words text-destructive">{row.errorMessage || <span className="text-muted-foreground">—</span>}</TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </div>
    );

    return (
        <div className="min-w-0">
            <PageHeader title="User provisioning (SCIM)" description="Create and remove users from your identity provider, and see what it did." secondaryActions={
                <Button variant="outline" onClick={load} disabled={loading || savingDefaultRole}><RefreshCw className="size-4" />Refresh</Button>
            } />
            {loadError ? <ErrorState variant="inline" description="The provisioning details couldn't be loaded." onRetry={load} /> : (
                <SettingsSections
                    label="User provisioning"
                    sections={[
                        { id: "setup", label: "Setup", content: setup },
                        { id: "people", label: "People", content: people },
                        { id: "log", label: "Sync log", content: log },
                    ]}
                />
            )}
        </div>
    );
}
