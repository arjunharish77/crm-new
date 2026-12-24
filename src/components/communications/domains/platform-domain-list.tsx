"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { codeWithDetail } from "@/lib/communication-copy/codes";
import { humanizeEnum } from "@/lib/display/status";
import { DomainStatusBadge } from "./domain-status-badge";
import { Section } from "@/components/common/section";
import { WorkspaceFilterBar, filterWorkspaceRows, type WorkspaceFilterMode } from "@/components/communications/shared/workspace-filter";

// Super Admin view (p2-1 task 1.8, reduced for the slice): every workspace's switch and limit (Q4,
// the only thing a Super Admin changes here) and a READ-ONLY list of domains. No repair, restart,
// removal or AWS action is offered.
// UI audit 2026-12-16 (PA-03): DKIM / MAIL FROM statuses and problem codes in words, the code kept as a tooltip.

const VERIFICATION_STATUS: Record<string, string> = { SUCCESS: "Confirmed", PENDING: "Pending", FAILED: "Failed", TEMPORARY_FAILURE: "Temporary failure", NOT_STARTED: "Not started" };
const verificationLabel = (status: string | null) => (status ? VERIFICATION_STATUS[status] ?? humanizeEnum(status) : "—");

export type PlatformTenantRow = { tenantId: string; tenantName: string; enabled: boolean; domainLimit: number; domainCount: number; sesTenantName: string | null };
export type PlatformDomainRow = {
    id: string; tenantId: string; tenantName: string; domain: string; displayDomain: string; mailFromDomain: string; state: string;
    dkimStatus: string | null; mailFromStatus: string | null; verifiedAt: string | null; lastCheckedAt: string | null; nextCheckAt: string | null;
    driftCodes: string[]; lastErrorCode: string | null; sesTenantName: string; sesTenantState: string;
};

export function TenantDomainSettingsRow({ tenant, onSave, saving }: { tenant: PlatformTenantRow; onSave: (value: { tenantId: string; enabled: boolean; domainLimit: number }) => void; saving?: boolean }) {
    const [enabled, setEnabled] = useState(tenant.enabled);
    const [limit, setLimit] = useState(String(tenant.domainLimit));
    const parsed = Number(limit);
    const valid = Number.isInteger(parsed) && parsed >= 0 && parsed <= 50;
    const changed = enabled !== tenant.enabled || parsed !== tenant.domainLimit;
    const switchId = `domains-enabled-${tenant.tenantId}`;
    const limitId = `domains-limit-${tenant.tenantId}`;
    return (
        <TableRow>
            <TableCell className="min-w-0 break-words font-medium">{tenant.tenantName}</TableCell>
            <TableCell>
                <div className="flex items-center gap-2">
                    <Switch id={switchId} checked={enabled} onCheckedChange={setEnabled} />
                    <Label htmlFor={switchId} className="text-sm">{enabled ? "On" : "Off"}</Label>
                </div>
            </TableCell>
            <TableCell>
                <Label htmlFor={limitId} className="sr-only">Domain limit for {tenant.tenantName}</Label>
                <Input id={limitId} className="w-20" inputMode="numeric" value={limit} onChange={(event) => setLimit(event.target.value)} aria-invalid={!valid || undefined} />
            </TableCell>
            <TableCell>{tenant.domainCount}</TableCell>
            <TableCell>
                <Button type="button" size="sm" variant="outline" disabled={!valid || !changed || saving} onClick={() => onSave({ tenantId: tenant.tenantId, enabled, domainLimit: parsed })}>Save</Button>
            </TableCell>
        </TableRow>
    );
}

export function PlatformDomainList({ tenants: allTenants, domains: allDomains, onSaveSettings, savingTenantId }: {
    tenants: PlatformTenantRow[];
    domains: PlatformDomainRow[];
    onSaveSettings: (value: { tenantId: string; enabled: boolean; domainLimit: number }) => void;
    savingTenantId?: string | null;
}) {
    // PA-07: one search for both tables (workspace, or domain) and a quick filter.
    const [search, setSearch] = useState("");
    const [mode, setMode] = useState<WorkspaceFilterMode>("all");
    const domainProblem = (domain: PlatformDomainRow) => !!domain.lastErrorCode || !!domain.driftCodes?.length || domain.state === "FAILED" || domain.state === "VERIFICATION_TIMED_OUT";
    const problemTenants = new Set(allDomains.filter(domainProblem).map((domain) => domain.tenantId));
    const tenants = filterWorkspaceRows(allTenants, search, mode, {
        enabled: (tenant) => tenant.enabled,
        problems: (tenant) => problemTenants.has(tenant.tenantId),
        text: (tenant) => allDomains.filter((domain) => domain.tenantId === tenant.tenantId).map((domain) => domain.displayDomain).join(" "),
    });
    const domains = filterWorkspaceRows(allDomains, search, mode, {
        enabled: (domain) => allTenants.find((tenant) => tenant.tenantId === domain.tenantId)?.enabled ?? false,
        problems: domainProblem,
        text: (domain) => domain.displayDomain,
    });
    return (
        <div className="min-w-0">
            <Section id="domain-workspaces" title="Workspaces" description="Email domains are off for every workspace until turned on here. Every change is kept in the audit log.">
                <WorkspaceFilterBar id="domain-workspaces" search={search} onSearch={setSearch} mode={mode} onMode={setMode} enabledLabel="With email domains on" problemsLabel="With a domain problem" shown={tenants.length} total={allTenants.length} />
                <div className="overflow-x-auto">
                    <Table exportName="Email domain limits" data-phone-cards>
                        <TableHeader>
                            <TableRow><TableHead>Workspace</TableHead><TableHead>Email domains</TableHead><TableHead>Domain limit</TableHead><TableHead>Domains added</TableHead><TableHead><span className="sr-only">Save</span></TableHead></TableRow>
                        </TableHeader>
                        <TableBody>
                            {tenants.map((tenant) => (
                                <TenantDomainSettingsRow key={`${tenant.tenantId}:${tenant.enabled}:${tenant.domainLimit}`} tenant={tenant} onSave={onSaveSettings} saving={savingTenantId === tenant.tenantId} />
                            ))}
                        </TableBody>
                    </Table>
                </div>
                {allTenants.length > 0 && !tenants.length ? <p className="text-sm text-muted-foreground">No workspaces match.</p> : null}
            </Section>
            <Section id="domain-list" title="Domains (read only)" description="Each domain's checks, as the workspace's admins see them. Nothing here can be changed.">
                {allDomains.length && !domains.length ? <p className="text-sm text-muted-foreground">No domains match.</p> : null}
                {domains.length ? (
                    <div className="overflow-x-auto">
                        <Table exportName="Email domains" data-phone-cards>
                            <TableHeader>
                                <TableRow><TableHead>Domain</TableHead><TableHead>Workspace</TableHead><TableHead>Status</TableHead><TableHead>DKIM (signing)</TableHead><TableHead>MAIL FROM (bounces)</TableHead><TableHead>Name in Amazon SES</TableHead><TableHead>Last checked</TableHead><TableHead>Problem</TableHead></TableRow>
                            </TableHeader>
                            <TableBody>
                                {domains.map((domain) => (
                                    <TableRow key={domain.id} data-domain-row={domain.id}>
                                        <TableCell className="break-all font-medium">{domain.displayDomain}</TableCell>
                                        <TableCell className="break-words">{domain.tenantName}</TableCell>
                                        <TableCell><DomainStatusBadge state={domain.state} /></TableCell>
                                        <TableCell title={domain.dkimStatus ?? undefined}>{verificationLabel(domain.dkimStatus)}</TableCell>
                                        <TableCell title={domain.mailFromStatus ?? undefined}>{verificationLabel(domain.mailFromStatus)}</TableCell>
                                        <TableCell className="break-all font-mono text-xs">{domain.sesTenantName}</TableCell>
                                        <TableCell>{domain.lastCheckedAt ? formatWorkspaceDateTime(domain.lastCheckedAt) : "—"}</TableCell>
                                        <TableCell className="min-w-0 text-xs">
                                            {[domain.lastErrorCode, ...(domain.driftCodes ?? [])].filter((code): code is string => !!code).map((code) => {
                                                const problem = codeWithDetail(code);
                                                return <span key={code} title={problem.code} className="block break-words">{problem.text}</span>;
                                            })}
                                            {!domain.lastErrorCode && !domain.driftCodes?.length ? "—" : null}
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                ) : !allDomains.length ? (
                    <p className="text-sm text-muted-foreground">No domains have been added yet.</p>
                ) : null}
            </Section>
        </div>
    );
}
