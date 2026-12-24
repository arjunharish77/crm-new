"use client";

import { PageHeader } from "@/components/layout/page-header";

import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { Edit, Lock, Network, Save, Shield, ShieldCheck, UserCheck, Users, X } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/providers/auth-provider";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatWorkspaceDateTime } from "@/lib/date-format";

type NetworkPolicy = { enforceIpRestrictions: boolean; allowedIpRanges: string[]; blockedIpRanges: string[]; ipRestrictionsApplyToPartners: boolean };

interface SecurityPolicy {
    id?: string;
    tenantId?: string | null;
    minPasswordLength: number;
    requireUppercase: boolean;
    requireLowercase: boolean;
    requireNumbers: boolean;
    requireSpecialChars: boolean;
    passwordExpiryDays: number;
    preventPasswordReuse: number;
    sessionTimeoutMinutes: number;
    maxConcurrentSessions: number;
    enforceSessionTimeout: boolean;
    maxLoginAttempts: number;
    lockoutDurationMinutes: number;
    enableTwoFactor: boolean;
    enforceIpRestrictions: boolean;
    enforceAuditLogging: boolean;
    logFailedLoginAttempts: boolean;
    requireLoginNotifications: boolean;
    mfaEnforcementMode: "DISABLED" | "OPTIONAL" | "REQUIRED_NEW_USERS" | "REQUIRED_ALL";
    mfaEnforcedSince: string | null;
    mfaGracePeriodDays: number;
    privilegedActionApprovalRequired: boolean;
    reassignmentApprovalRequired: boolean;
    reassignmentLimitCount: number | null;
    reassignmentLimitWindowDays: number | null;
    tenantName?: string | null;
    tenant?: {
        id: string;
        name: string;
    };
}

interface NumberFieldProps {
    label: string;
    value: number;
    disabled: boolean;
    onChange: (value: number) => void;
}

function NumberField({ label, value, disabled, onChange }: NumberFieldProps) {
    const id = useId();
    return (
        <div className="flex min-w-0 flex-col justify-end gap-1">
            <Label htmlFor={id}>{label}</Label>
            <Input
                id={id}
                type="number"
                value={Number.isFinite(value) ? value : 0}
                onChange={(event) => onChange(Number.parseInt(event.target.value, 10) || 0)}
                disabled={disabled}
            />
        </div>
    );
}

interface PolicySwitchProps {
    label: string;
    checked: boolean;
    disabled: boolean;
    onCheckedChange: (checked: boolean) => void;
}

function PolicySwitch({ label, checked, disabled, onCheckedChange }: PolicySwitchProps) {
    const id = useId();
    return (
        <div className="flex min-w-0 items-center justify-between gap-3 rounded-md border border-border px-3 py-1.5">
            <Label htmlFor={id} className="min-w-0 text-sm font-medium leading-5">{label}</Label>
            <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} disabled={disabled} />
        </div>
    );
}

export default function SecurityPolicyPage() {
    const [policies, setPolicies] = useState<SecurityPolicy[]>([]);
    const [selectedPolicy, setSelectedPolicy] = useState<SecurityPolicy | null>(null);
    const [editing, setEditing] = useState(false);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [saving, setSaving] = useState(false);
    const { isAuthenticated, user } = useAuth();
    const isPlatformAdmin = user?.isPlatformAdmin;

    useEffect(() => {
        if (isAuthenticated && isPlatformAdmin) {
            fetchPolicies();
        }
    }, [isAuthenticated, isPlatformAdmin]);

    const fetchPolicies = async () => {
        setLoading(true);
        setLoadError(false);
        try {
            const data = await apiFetch("/platform-admin/security/policies");
            setPolicies(data);
            if (data.length > 0) {
                setSelectedPolicy(data[0]);
            }
        } catch (error) {
            setLoadError(true);
        } finally {
            setLoading(false);
        }
    };

    const savePolicy = async () => {
        if (!selectedPolicy) return;

        setSaving(true);
        try {
            const tenantId = selectedPolicy.tenantId || "global";
            await apiFetch(`/platform-admin/security/policy/${tenantId}`, {
                method: "PATCH",
                body: JSON.stringify(selectedPolicy),
            });
            toast.success("Security policy saved");
            fetchPolicies();
            setEditing(false);
        } catch (error) {
            toast.error("The policy couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    const updateField = (field: keyof SecurityPolicy, value: SecurityPolicy[keyof SecurityPolicy]) => {
        if (selectedPolicy) {
            setSelectedPolicy({ ...selectedPolicy, [field]: value });
        }
    };

    // A workspace's sign-in networks. Platform admins are never restricted; "Turn off restrictions"
    // is the recovery path when a workspace has locked itself out. Hooks run before the early return.
    const confirm = useConfirm();
    const [networks, setNetworks] = useState<NetworkPolicy | null>(null);
    const [turningOff, setTurningOff] = useState(false);
    const selectedTenantId = selectedPolicy?.tenantId ?? null;
    useEffect(() => {
        setNetworks(null);
        if (!selectedTenantId || !isPlatformAdmin) return;
        apiFetch<NetworkPolicy>(`/platform-admin/security/policy/${selectedTenantId}/networks`).then(setNetworks).catch(() => setNetworks(null));
    }, [selectedTenantId, isPlatformAdmin]);

    const turnOffNetworks = async () => {
        if (!selectedTenantId || !networks) return;
        const ok = await confirm({
            title: `Turn off sign-in network restrictions for ${selectedPolicy?.tenantName || "this workspace"}?`,
            description: "Everyone in the workspace can sign in from any network again. The approved and blocked lists are kept, so the workspace's admins can turn it back on.",
            confirmLabel: "Turn off restrictions",
            destructive: true,
        });
        if (!ok) return;
        setTurningOff(true);
        try {
            setNetworks(await apiFetch<NetworkPolicy>(`/platform-admin/security/policy/${selectedTenantId}/networks`, {
                method: "PUT",
                body: JSON.stringify({ ...networks, enforceIpRestrictions: false }),
            }));
            toast.success("Restrictions turned off. Every server picks this up within a minute.");
        } catch (caught: any) {
            toast.error(caught?.message || "Restrictions couldn't be turned off");
        } finally {
            setTurningOff(false);
        }
    };

    if (!isPlatformAdmin) return <ErrorState kind="permission" title="Only Super Admins can see this page" />;

    const cardTitle = "flex items-center gap-2 text-sm";
    const cardIcon = "size-4 text-primary";

    return (
        <div className="min-w-0">
            <PageHeader
                title="Security policies"
                description="Password rules, sessions, two-factor and approval rules, per workspace."
                secondaryActions={selectedPolicy && !loadError && !loading && editing ? (
                    <Button variant="outline" disabled={saving} onClick={() => { setSelectedPolicy(policies.find((policy) => (policy.tenantId || "global") === (selectedPolicy?.tenantId || "global")) ?? null); setEditing(false); }}>
                        <X className="size-4" />
                        Cancel
                    </Button>
                ) : undefined}
                primaryAction={selectedPolicy && !loadError && !loading ? (editing ? (
                    <Button onClick={savePolicy} disabled={saving} isLoading={saving}>
                        {saving ? null : <Save className="size-4" />}
                        {saving ? "Saving…" : "Save changes"}
                    </Button>
                ) : (
                    <Button onClick={() => setEditing(true)}>
                        <Edit className="size-4" />
                        Edit policy
                    </Button>
                )) : undefined}
            />
            {loading && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
            {!loading && loadError && <ErrorState description="The security policies couldn't be loaded." onRetry={fetchPolicies} />}
            {!loading && !loadError && !selectedPolicy && <p className="text-sm text-muted-foreground">No security policies found.</p>}

            {!loading && policies.length > 1 && (
                <div className="mb-3 flex min-w-0 flex-wrap items-center gap-2">
                    <Label htmlFor="security-policy" className="text-sm font-normal text-muted-foreground">Policy for</Label>
                    <Select
                        disabled={editing || saving}
                        value={selectedPolicy?.tenantId || "global"}
                        onValueChange={(value) => {
                            const next = policies.find((p) => (p.tenantId || "global") === value);
                            if (next) { setSelectedPolicy(next); setEditing(false); }
                        }}
                    >
                        <SelectTrigger id="security-policy" className="w-full sm:w-72"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            {policies.map((p) => (
                                <SelectItem key={p.tenantId || "global"} value={p.tenantId || "global"}>
                                    {p.tenantId ? (p.tenantName || p.tenantId) : "Default for every workspace"}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    {!editing && <span className="text-xs text-muted-foreground">Choose Edit policy to change these.</span>}
                </div>
            )}

            {!loading && selectedPolicy && !loadError && (
                <div className="grid gap-3 xl:grid-cols-2">
                    <Card className="gap-3 xl:col-span-2">
                        <CardHeader className="gap-1">
                            <CardTitle className={cardTitle}>
                                <Lock className={cardIcon} aria-hidden />
                                Password rules
                            </CardTitle>
                            <CardDescription>Checked when an account is made, when someone changes their password, and at sign-in.</CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-3">
                            <div className="grid gap-3 sm:grid-cols-3">
                                <NumberField
                                    label="Shortest password allowed"
                                    value={selectedPolicy.minPasswordLength}
                                    onChange={(value) => updateField("minPasswordLength", value)}
                                    disabled={!editing}
                                />
                                <NumberField
                                    label="Password expires after (days, 0 = never)"
                                    value={selectedPolicy.passwordExpiryDays}
                                    onChange={(value) => updateField("passwordExpiryDays", value)}
                                    disabled={!editing}
                                />
                                <NumberField
                                    label="Old passwords that can't be used again"
                                    value={selectedPolicy.preventPasswordReuse}
                                    onChange={(value) => updateField("preventPasswordReuse", value)}
                                    disabled={!editing}
                                />
                            </div>
                            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                                <PolicySwitch
                                    label="Needs a capital letter"
                                    checked={selectedPolicy.requireUppercase}
                                    onCheckedChange={(checked) => updateField("requireUppercase", checked)}
                                    disabled={!editing}
                                />
                                <PolicySwitch
                                    label="Needs a small letter"
                                    checked={selectedPolicy.requireLowercase}
                                    onCheckedChange={(checked) => updateField("requireLowercase", checked)}
                                    disabled={!editing}
                                />
                                <PolicySwitch
                                    label="Needs a number"
                                    checked={selectedPolicy.requireNumbers}
                                    onCheckedChange={(checked) => updateField("requireNumbers", checked)}
                                    disabled={!editing}
                                />
                                <PolicySwitch
                                    label="Needs a special character"
                                    checked={selectedPolicy.requireSpecialChars}
                                    onCheckedChange={(checked) => updateField("requireSpecialChars", checked)}
                                    disabled={!editing}
                                />
                            </div>
                        </CardContent>
                    </Card>

                    <Card className="gap-3 xl:col-span-2">
                        <CardHeader className="gap-1">
                            <CardTitle className={cardTitle}>
                                <Shield className={cardIcon} aria-hidden />
                                Sign-in and sessions
                            </CardTitle>
                            <CardDescription>Applied at sign-in and on every page.</CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-3">
                            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                                <NumberField
                                    label="Sign out after no activity for (minutes)"
                                    value={selectedPolicy.sessionTimeoutMinutes}
                                    onChange={(value) => updateField("sessionTimeoutMinutes", value)}
                                    disabled={!editing}
                                />
                                <NumberField
                                    label="Devices signed in at once"
                                    value={selectedPolicy.maxConcurrentSessions}
                                    onChange={(value) => updateField("maxConcurrentSessions", value)}
                                    disabled={!editing}
                                />
                                <NumberField
                                    label="Wrong passwords before a lockout"
                                    value={selectedPolicy.maxLoginAttempts}
                                    onChange={(value) => updateField("maxLoginAttempts", value)}
                                    disabled={!editing}
                                />
                                <NumberField
                                    label="Lockout lasts (minutes)"
                                    value={selectedPolicy.lockoutDurationMinutes}
                                    onChange={(value) => updateField("lockoutDurationMinutes", value)}
                                    disabled={!editing}
                                />
                            </div>
                            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                                <PolicySwitch
                                    label="Sign people out after no activity"
                                    checked={selectedPolicy.enforceSessionTimeout}
                                    onCheckedChange={(checked) => updateField("enforceSessionTimeout", checked)}
                                    disabled={!editing}
                                />
                            </div>
                        </CardContent>
                    </Card>

                    <Card className="gap-3">
                        <CardHeader className="gap-1">
                            <CardTitle className={cardTitle}>
                                <ShieldCheck className={cardIcon} aria-hidden />
                                Two-factor sign-in
                            </CardTitle>
                            <CardDescription>
                                Whether people must confirm their sign-in with a second step.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-2">
                            <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                                <div className="flex min-w-0 flex-col justify-end gap-1">
                                    <Label htmlFor="security-mfa-mode">Who needs it</Label>
                                    <Select
                                        value={selectedPolicy.mfaEnforcementMode}
                                        onValueChange={(value) => updateField("mfaEnforcementMode", value as SecurityPolicy["mfaEnforcementMode"])}
                                        disabled={!editing}
                                    >
                                        <SelectTrigger id="security-mfa-mode" className="w-full"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="DISABLED">Off: nobody can use it</SelectItem>
                                            <SelectItem value="OPTIONAL">Optional: people can turn it on themselves</SelectItem>
                                            <SelectItem value="REQUIRED_NEW_USERS">Required for new users (created after this is turned on)</SelectItem>
                                            <SelectItem value="REQUIRED_ALL">Required for all users</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <NumberField
                                    label="Days to set it up"
                                    value={selectedPolicy.mfaGracePeriodDays}
                                    onChange={(value) => updateField("mfaGracePeriodDays", value)}
                                    disabled={!editing}
                                />
                            </div>
                            <p className="text-xs text-muted-foreground">
                                When it is required, people can still sign in without it for this many days while they set it up.
                                After that they can&apos;t sign in until they set it up or an admin resets it.
                                {selectedPolicy.mfaEnforcedSince && (
                                    <> Counted from {formatWorkspaceDateTime(selectedPolicy.mfaEnforcedSince)}.</>
                                )}
                            </p>
                        </CardContent>
                    </Card>

                    <Card className="gap-3">
                        <CardHeader className="gap-1">
                            <CardTitle className={cardTitle}>
                                <UserCheck className={cardIcon} aria-hidden />
                                Approval rules
                            </CardTitle>
                            <CardDescription>
                                When on, a different workspace admin must approve a permission template change or API key
                                rotation before it takes effect; see Security › Approvals for the approval queue.
                            </CardDescription>
                        </CardHeader>
                        <CardContent>
                            <PolicySwitch
                                label="Require a second admin's approval for sensitive changes"
                                checked={selectedPolicy.privilegedActionApprovalRequired}
                                onCheckedChange={(checked) => updateField("privilegedActionApprovalRequired", checked)}
                                disabled={!editing}
                            />
                        </CardContent>
                    </Card>

                    <Card className="gap-3 xl:col-span-2">
                        <CardHeader className="gap-1">
                            <CardTitle className={cardTitle}>
                                <Users className={cardIcon} aria-hidden />
                                Changing a record&apos;s owner
                            </CardTitle>
                            <CardDescription>
                                Limits on moving records to another owner, one at a time or in bulk.
                            </CardDescription>
                        </CardHeader>
                        <CardContent>
                            <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-4">
                                <NumberField
                                    label="Most times one record can change owner (0 = no limit)"
                                    value={selectedPolicy.reassignmentLimitCount ?? 0}
                                    onChange={(value) => updateField("reassignmentLimitCount", value > 0 ? value : null)}
                                    disabled={!editing}
                                />
                                <NumberField
                                    label="Counted over (days)"
                                    value={selectedPolicy.reassignmentLimitWindowDays ?? 7}
                                    onChange={(value) => updateField("reassignmentLimitWindowDays", value > 0 ? value : null)}
                                    disabled={!editing}
                                />
                                <div className="sm:col-span-2">
                                    <PolicySwitch
                                        label="Require a second admin's approval before a reassignment takes effect"
                                        checked={selectedPolicy.reassignmentApprovalRequired}
                                        onCheckedChange={(checked) => updateField("reassignmentApprovalRequired", checked)}
                                        disabled={!editing}
                                    />
                                </div>
                            </div>
                        </CardContent>
                    </Card>

                    {selectedPolicy.tenantId && networks && (
                        <Card className="gap-3 xl:col-span-2">
                            <CardHeader className="gap-1">
                                <CardTitle className={cardTitle}>
                                    <Network className={cardIcon} aria-hidden />
                                    Sign-in networks
                                </CardTitle>
                                <CardDescription>
                                    Set by the workspace&apos;s admins in Settings › Security &amp; compliance › Sign-in networks.
                                    Platform admins are never restricted.
                                </CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-1.5 text-sm">
                                <p>{networks.enforceIpRestrictions ? "Restricted to approved networks." : "Not restricted."} {networks.ipRestrictionsApplyToPartners ? "Also applies to partner users." : "Partner users are exempt."}</p>
                                {networks.allowedIpRanges.length > 0 && <p className="break-words">Approved: <span className="font-mono">{networks.allowedIpRanges.join(", ")}</span></p>}
                                {networks.blockedIpRanges.length > 0 && <p className="break-words">Blocked: <span className="font-mono">{networks.blockedIpRanges.join(", ")}</span></p>}
                                {networks.enforceIpRestrictions && (
                                    <Button variant="outline" size="sm" onClick={turnOffNetworks} isLoading={turningOff}>Turn off restrictions</Button>
                                )}
                            </CardContent>
                        </Card>
                    )}
                </div>
            )}
        </div>
    );
}
