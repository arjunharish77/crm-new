"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Copy, KeyRound, Plus, RotateCw, Trash2 } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { apiFetch } from "@/lib/api";
import { EmptyState } from "@/components/common/empty-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StandardDialog } from "@/components/common/standard-dialog";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { useFeature } from "@/components/auth/feature-gate";

type ModuleScope = "none" | "read" | "full";

type ApiKeyRow = {
    id: string;
    name: string;
    permissions: Record<string, "full" | Record<string, boolean>>;
    ipAllowlist: string[] | null;
    rateLimitPerMinute: number;
    expiresAt: string | null;
    lastUsedAt: string | null;
    lastUsedIp: string | null;
    isActive: boolean;
    revokedAt: string | null;
    createdAt: string;
};

type RotationRequest = { id: string; targetId: string | null; status: "PENDING" | "APPROVED" };

const SCOPED_MODULES = [
    { key: "leads", label: "Leads" },
    { key: "opportunities", label: "Opportunities" },
    { key: "users", label: "Users (SCIM provisioning)" },
] as const;

// The key stops working at the start (UTC) of the chosen day, so the earliest choice is tomorrow.
function minExpiryDate() {
    const tomorrow = new Date(Date.now() + 86_400_000);
    return tomorrow.toISOString().slice(0, 10);
}

function scopeFor(permissions: ApiKeyRow["permissions"] | undefined, moduleKey: string): ModuleScope {
    const value = permissions?.[moduleKey];
    if (value === "full") return "full";
    if (value && typeof value === "object" && value.read) return "read";
    return "none";
}

function buildPermissions(scopes: Record<string, ModuleScope>) {
    const permissions: Record<string, "full" | Record<string, boolean>> = {};
    for (const [key, scope] of Object.entries(scopes)) {
        if (scope === "full") permissions[key] = "full";
        else if (scope === "read") permissions[key] = { read: true };
    }
    return permissions;
}

function emptyScopes(): Record<string, ModuleScope> {
    return Object.fromEntries(SCOPED_MODULES.map((m) => [m.key, "none" as ModuleScope]));
}

export default function ApiKeysSettingsPage() {
    const apiAccessEnabled = useFeature("apiAccessEnabled");
    const [keys, setKeys] = useState<ApiKeyRow[]>([]);
    const [rotationRequests, setRotationRequests] = useState<RotationRequest[]>([]);
    const [loadError, setLoadError] = useState(false);
    const [createError, setCreateError] = useState("");
    const [actionError, setActionError] = useState("");
    const [busy, setBusy] = useState(false);
    const [loading, setLoading] = useState(true);
    const [isCreating, setIsCreating] = useState(false);
    const [name, setName] = useState("");
    const [scopes, setScopes] = useState<Record<string, ModuleScope>>(emptyScopes());
    const [ipAllowlistText, setIpAllowlistText] = useState("");
    const [rateLimitPerMinute, setRateLimitPerMinute] = useState("60");
    const [expiresAt, setExpiresAt] = useState("");
    const [saving, setSaving] = useState(false);
    const [revealedSecret, setRevealedSecret] = useState<{ keyId: string; secret: string } | null>(null);
    const [revokeTarget, setRevokeTarget] = useState<ApiKeyRow | null>(null);

    const load = () => {
        if (!apiAccessEnabled) {
            setLoading(false);
            return;
        }
        setLoadError(false);
        setLoading(true);
        Promise.all([apiFetch<ApiKeyRow[]>("/settings/api-keys"), apiFetch<RotationRequest[]>("/privileged-action-requests?kind=api-key-rotation")])
            .then(([data, requests]) => { setKeys(Array.isArray(data) ? data : []); setRotationRequests(Array.isArray(requests) ? requests : []); })
            .catch(() => setLoadError(true))
            .finally(() => setLoading(false));
    };

    useEffect(load, [apiAccessEnabled]);

    const resetCreateForm = () => {
        setName("");
        setScopes(emptyScopes());
        setIpAllowlistText("");
        setRateLimitPerMinute("60");
        setExpiresAt("");
    };

    const handleCreate = async () => {
        if (saving) return;
        setCreateError("");
        const rate = Number(rateLimitPerMinute);
        if (!Number.isInteger(rate) || rate < 1) { setCreateError("Rate limit must be a positive whole number."); return; }
        setSaving(true);
        try {
            const ipAllowlist = ipAllowlistText
                .split(/[\n,]/)
                .map((v) => v.trim())
                .filter(Boolean);
            const created = await apiFetch<ApiKeyRow & { secret: string }>("/settings/api-keys", {
                method: "POST",
                body: JSON.stringify({
                    name,
                    permissions: buildPermissions(scopes),
                    ipAllowlist,
                    rateLimitPerMinute: rate,
                    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
                }),
            });
            toast.success("API key created");
            setIsCreating(false);
            resetCreateForm();
            setRevealedSecret({ keyId: created.id, secret: created.secret });
            load();
        } catch (error: any) {
            setCreateError(error?.message || "Failed to create API key");
        } finally {
            setSaving(false);
        }
    };

    const handleRotate = async (key: ApiKeyRow, approvalRequestId?: string) => {
        if (busy) return;
        setBusy(true);
        setActionError("");
        try {
            const rotated = await apiFetch<(ApiKeyRow & { secret: string }) | { pendingApproval: true; requestId: string; approvalStatus?: string }>(`/settings/api-keys/${key.id}/rotate`, { method: "POST", ...(approvalRequestId ? { body: JSON.stringify({ approvalRequestId }) } : {}) });
            if ("pendingApproval" in rotated) {
                toast.success(rotated.approvalStatus === "APPROVED" ? "Already approved. Choose Complete rotation to copy the new secret." : "Rotation requested. After another admin approves, refresh this page and choose Complete rotation.");
                load();
                return;
            }
            toast.success("API key rotated. The outgoing secret works for up to 24 hours; another rotation replaces it.");
            setRevealedSecret({ keyId: rotated.id, secret: rotated.secret });
            load();
        } catch (error: any) {
            setActionError(error?.message || "Failed to rotate API key");
        } finally { setBusy(false); }
    };

    const handleRevoke = async () => {
        if (!revokeTarget || busy) return;
        setBusy(true);
        setActionError("");
        try {
            await apiFetch(`/settings/api-keys/${revokeTarget.id}`, { method: "DELETE" });
            toast.success("API key revoked");
            setRevokeTarget(null);
            load();
        } catch (error: any) {
            setActionError(error?.message || "Failed to revoke API key");
        } finally { setBusy(false); }
    };

    if (!apiAccessEnabled) {
        return (
            <div className="min-w-0">
                <PageHeader title="API keys" description="Keys that let other systems use this workspace's API." />
                <p className="text-sm text-muted-foreground">API access is not turned on for this workspace. Ask Unnatify to turn it on.</p>
            </div>
        );
    }

    const SCOPE_WORD: Record<ModuleScope, string> = { none: "", read: "read", full: "read and create" };

    return (
        <div className="min-w-0">
            <PageHeader title="API keys" description="Keys that let other systems use this workspace's API, each with its own access, rate limit and expiry."
                secondaryActions={<Button variant="outline" disabled={loading || busy} onClick={load}>Refresh</Button>}
                primaryAction={<Button disabled={loading || loadError || busy} onClick={() => { setCreateError(""); setIsCreating(true); }}><Plus className="size-4" />New API key</Button>}
            />
            {rotationRequests.length > 0 && <p className="mb-2 text-sm text-muted-foreground">A rotation is waiting. After another admin approves it, choose Refresh, then Complete rotation. The new secret is shown once, to you.</p>}
            {actionError && !revokeTarget && <p role="alert" className="mb-2 break-words text-sm text-destructive">{actionError}</p>}

            {loading ? (
                <TableSkeleton rows={3} columns={6} hasToolbar={false} />
            ) : loadError ? <ErrorState description="API keys could not be loaded." onRetry={load} /> : keys.length === 0 ? (
                <EmptyState icon={<KeyRound />} title="No API keys yet" description="Create a key for each system that connects, so you can limit and revoke them one by one." action={<Button variant="outline" disabled={busy} onClick={() => { setCreateError(""); setIsCreating(true); }}><Plus className="size-4" />New API key</Button>} />
            ) : (
                <div className="overflow-hidden rounded-xl border bg-card">
                    <Table data-phone-cards>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Key</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead>Access</TableHead>
                                <TableHead>Limits</TableHead>
                                <TableHead>Last used</TableHead>
                                <TableHead>Expires</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {keys.map((key) => {
                                const approval = rotationRequests.find(request => request.targetId === key.id);
                                const expired = !!key.expiresAt && new Date(key.expiresAt).getTime() <= Date.now();
                                const access = SCOPED_MODULES.filter((m) => scopeFor(key.permissions, m.key) !== "none").map((m) => `${m.label}: ${SCOPE_WORD[scopeFor(key.permissions, m.key)]}`).join(", ");
                                return (
                                    <TableRow key={key.id}>
                                        <TableCell className="max-w-[18rem] whitespace-normal">
                                            <p className="break-all font-medium">{key.name}</p>
                                            <p className="break-all font-mono text-xs text-muted-foreground">{key.id}</p>
                                        </TableCell>
                                        <TableCell data-label="Status">
                                            <div className="flex flex-wrap gap-1">
                                                <StatusBadge tone={key.isActive ? "success" : "neutral"} label={key.isActive ? "Active" : "Revoked"} />
                                                {expired ? <StatusBadge tone="danger" label="Expired" /> : null}
                                            </div>
                                        </TableCell>
                                        <TableCell data-label="Access" className="max-w-[16rem] whitespace-normal">{access || <span className="text-muted-foreground">No access given</span>}</TableCell>
                                        <TableCell data-label="Limits" className="text-muted-foreground">{key.rateLimitPerMinute} a minute · {key.ipAllowlist?.length ? `${key.ipAllowlist.length} ${key.ipAllowlist.length === 1 ? "address" : "addresses"}` : "any address"}</TableCell>
                                        <TableCell data-label="Last used" className="text-muted-foreground">{key.lastUsedAt ? formatWorkspaceRelativeTime(key.lastUsedAt) : "Never"}</TableCell>
                                        <TableCell data-label="Expires" className="text-muted-foreground">{key.expiresAt ? formatWorkspaceDateTime(key.expiresAt) : "Never"}</TableCell>
                                        <TableCell className="text-right">
                                            <div className="flex flex-wrap items-center justify-end gap-1">
                                                <Button variant="outline" size="sm" onClick={() => handleRotate(key, approval?.status === "APPROVED" ? approval.id : undefined)} disabled={busy || !key.isActive || approval?.status === "PENDING"}>
                                                    <RotateCw className="size-3.5" />
                                                    {approval?.status === "APPROVED" ? "Complete rotation" : approval?.status === "PENDING" ? "Awaiting approval" : "Rotate"}
                                                </Button>
                                                {approval?.status === "APPROVED" && <Button variant="ghost" size="sm" disabled={busy || !key.isActive} onClick={() => handleRotate(key)}>New request</Button>}
                                                <Button variant="ghost" size="sm" className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => { setActionError(""); setRevokeTarget(key); }} disabled={busy || !key.isActive}>
                                                    <Trash2 className="size-3.5" />
                                                    Revoke
                                                </Button>
                                            </div>
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                </div>
            )}

            <StandardDialog
                open={isCreating}
                onClose={() => { if (!saving) setIsCreating(false); }}
                title="New API key"
                maxWidth="sm"
                actions={
                    <>
                        <Button disabled={saving} variant="outline" onClick={() => setIsCreating(false)}>Cancel</Button>
                        <Button onClick={handleCreate} disabled={!name.trim() || saving}>{saving ? "Creating…" : "Create key"}</Button>
                    </>
                }
            >
                <div className="min-w-0 space-y-3">
                    {createError && <p role="alert" className="break-words text-sm text-destructive">{createError}</p>}
                    <div className="space-y-1.5">
                        <Label htmlFor="key-name">Name</Label>
                        <Input id="key-name" disabled={saving} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Marketing automation script" />
                    </div>

                    <div className="space-y-1.5">
                        <Label>Module access</Label>
                        {SCOPED_MODULES.map((m) => (
                            <div key={m.key} className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                                <span className="text-sm">{m.label}</span>
                                <Select disabled={saving}
                                    value={scopes[m.key]}
                                    onValueChange={(value) => setScopes((current) => ({ ...current, [m.key]: value as ModuleScope }))}
                                >
                                    <SelectTrigger aria-label={`${m.label} access`} className="w-full min-w-0 sm:w-40"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="none">No access</SelectItem>
                                        <SelectItem value="read">Read only</SelectItem>
                                        <SelectItem value="full">Read &amp; create</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        ))}
                    </div>

                    <div className="space-y-1.5">
                        <Label htmlFor="key-ips">IP allowlist (optional)</Label>
                        <Textarea id="key-ips" disabled={saving}
                            value={ipAllowlistText}
                            onChange={(e) => setIpAllowlistText(e.target.value)}
                            placeholder="One IP per line; leave blank to allow any IP"
                            rows={2}
                        />
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                            <Label htmlFor="key-rate">Rate limit (per minute)</Label>
                            <Input id="key-rate" disabled={saving} type="number" min={1} value={rateLimitPerMinute} onChange={(e) => setRateLimitPerMinute(e.target.value)} />
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor="key-expiry">Expires (optional)</Label>
                            <Input id="key-expiry" disabled={saving} type="date" min={minExpiryDate()} value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
                        </div>
                    </div>
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!revealedSecret}
                onClose={() => setRevealedSecret(null)}
                title="API key secret"
                maxWidth="sm"
                actions={<Button onClick={() => setRevealedSecret(null)}>Done</Button>}
            >
                <div className="space-y-3 py-2">
                    <Alert variant="destructive">
                        <KeyRound />
                        <AlertDescription>This secret is shown once. Copy it now -- it can&apos;t be retrieved again (only rotated).</AlertDescription>
                    </Alert>
                    <div className="space-y-1.5">
                        <Label>Key ID</Label>
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <code className="min-w-0 flex-1 break-all rounded-md border bg-muted px-2 py-1.5 text-xs">{revealedSecret?.keyId}</code>
                            <Button aria-label="Copy key ID" variant="outline" size="icon-sm" onClick={() => revealedSecret && navigator.clipboard.writeText(revealedSecret.keyId).catch(() => toast.error("Copy failed. Select and copy the key ID manually."))}>
                                <Copy className="size-3.5" />
                            </Button>
                        </div>
                    </div>
                    <div className="space-y-1.5">
                        <Label>Secret</Label>
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <code className="min-w-0 flex-1 break-all rounded-md border bg-muted px-2 py-1.5 text-xs">{revealedSecret?.secret}</code>
                            <Button aria-label="Copy secret" variant="outline" size="icon-sm" onClick={() => revealedSecret && navigator.clipboard.writeText(revealedSecret.secret).catch(() => toast.error("Copy failed. Select and copy the secret manually."))}>
                                <Copy className="size-3.5" />
                            </Button>
                        </div>
                    </div>
                    <div className="space-y-1.5">
                        <Label>Example request</Label>
                        <code className="block whitespace-pre-wrap break-all rounded-md border bg-muted px-2 py-1.5 text-xs">
                            {`curl -H "Authorization: Bearer ${revealedSecret?.keyId}.${revealedSecret?.secret}" \\\n  ${typeof window !== "undefined" ? window.location.origin : ""}/api/v1/leads`}
                        </code>
                    </div>
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!revokeTarget}
                onClose={() => { if (!busy) setRevokeTarget(null); }}
                title="Revoke API key"
                maxWidth="sm"
                actions={
                    <>
                        <Button disabled={busy} variant="outline" onClick={() => setRevokeTarget(null)}>Cancel</Button>
                        <Button disabled={busy} variant="destructive" onClick={handleRevoke}>{busy ? "Revoking…" : "Revoke"}</Button>
                    </>
                }
            >
                {actionError && <p role="alert" className="break-words text-sm text-destructive">{actionError}</p>}
                <p className="break-words py-2 text-sm text-muted-foreground">
                    Revoking &quot;{revokeTarget?.name}&quot; immediately blocks any further requests using it. This can&apos;t be undone --
                    a new key would need to be created instead.
                </p>
            </StandardDialog>
        </div>
    );
}
