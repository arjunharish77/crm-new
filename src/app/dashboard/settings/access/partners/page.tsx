"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { UserPlus, UsersRound } from "lucide-react";
import { toast } from "sonner";
import { TableSkeleton } from "@/components/common/skeletons";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { AddPartnerDialog } from "./add-partner-dialog";
import { BulkActionsToolbar } from "@/components/bulk-actions/bulk-toolbar";
import { showBulkResult } from "@/lib/bulk-selection";
import { AddPartnerLoginDialog } from "./add-partner-login-dialog";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useConfirm } from "@/components/common/dialogs-provider";
import { plainStatus } from "@/lib/display/labels";

type PartnerProfile = {
    id: string;
    legalBusinessName: string;
    gstin: string | null;
    status: "ACTIVE" | "SUSPENDED";
    invoiceNumberPrefix: string;
    partnerOrganizationId: string | null;
    parentPartnerProfileId: string | null;
    canAccessPayouts: boolean;
    partnerLoginRole: "PRIMARY" | "MANAGER" | "MEMBER" | "FINANCE";
    user: { id: string; name: string; email: string; status: string } | null;
};

export default function PartnersPage() {
    const confirm = useConfirm();
    const partnersEnabled = useModuleEnabled("PARTNERS");
    const [partners, setPartners] = useState<PartnerProfile[]>([]);
    const [loading, setLoading] = useState(true);
    const [dialogOpen, setDialogOpen] = useState(false);
    const [loginDialogPartner, setLoginDialogPartner] = useState<PartnerProfile | null>(null);
    const [loginsPartnerId, setLoginsPartnerId] = useState<string | null>(null);
    const [updatingProfileId, setUpdatingProfileId] = useState<string | null>(null);
    const [selectedPartnerIds, setSelectedPartnerIds] = useState<string[]>([]);

    const [fetchError, setFetchError] = useState<string | null>(null);

    const fetchPartners = useCallback(async () => {
        setLoading(true);
        setFetchError(null);
        try {
            const data = await apiFetch<PartnerProfile[]>("/partners");
            setPartners(Array.isArray(data) ? data : []);
        } catch (error) {
            toast.error("Failed to fetch partners");
            setFetchError("Failed to load partners.");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchPartners();
    }, [fetchPartners]);

    const primaryPartners = partners.filter((partner) => partner.partnerLoginRole === "PRIMARY" || !partner.parentPartnerProfileId);
    const loginsFor = (partner: PartnerProfile) =>
        partners.filter((candidate) => {
            if (partner.partnerOrganizationId && candidate.partnerOrganizationId === partner.partnerOrganizationId) return true;
            return candidate.id === partner.id;
        });

    const updatePartner = async (partner: PartnerProfile, patch: Partial<PartnerProfile>) => {
        setUpdatingProfileId(partner.id);
        try {
            await apiFetch(`/partners/${partner.id}`, { method: "PATCH", body: JSON.stringify(patch) });
            toast.success("Partner login updated");
            fetchPartners();
        } catch (error: any) {
            toast.error(error.message || "Failed to update partner login");
        } finally {
            setUpdatingProfileId(null);
        }
    };

    // Bulk suspend -- loops the same single-login PATCH endpoint updatePartner already uses
    // (no bulk endpoint exists, matching the pattern used for Leads/Opportunities delete).
    // Scoped to primary-partner cards, not nested logins, since a "row" in this two-level
    // grouped layout is ambiguous at the login level.
    const handleBulkSuspend = async () => {
        if (selectedPartnerIds.length === 0) return;
        if (!(await confirm({ title: `Suspend ${selectedPartnerIds.length} partner${selectedPartnerIds.length === 1 ? "" : "s"}?`, confirmLabel: "Suspend", destructive: true }))) return;
        let suspended = 0;
        const failures: Array<{ id: string; label: string; reason?: string }> = [];
        for (const id of selectedPartnerIds) {
            try {
                await apiFetch(`/partners/${id}`, { method: "PATCH", body: JSON.stringify({ status: "SUSPENDED" }) });
                suspended += 1;
            } catch (error: any) {
                const partner = partners.find((item) => item.id === id);
                failures.push({ id, label: partner?.legalBusinessName || id, reason: error?.message });
            }
        }
        // Failed partners stay selected for a retry, and the summary says which and why (UI/UX plan B12).
        showBulkResult({ done: "suspended", succeeded: suspended, noun: ["partner", "partners"], failures });
        setSelectedPartnerIds(failures.map((failure) => failure.id));
        fetchPartners();
    };

    const loginsPartner = loginsPartnerId ? partners.find((partner) => partner.id === loginsPartnerId) ?? null : null;
    const windowLogins = loginsPartner ? loginsFor(loginsPartner) : [];

    return (
        <div className="min-w-0">
            <PageHeader title="Partners" description="Partner organisations, their sign-ins and what each can see."
                secondaryActions={<QueueExportButton moduleName="PARTNERS" />}
                primaryAction={partnersEnabled ? <Button onClick={() => setDialogOpen(true)}><UserPlus className="size-4" />Add partner</Button> : undefined}
            />

            {!partnersEnabled && (
                <p className="mb-3 text-sm text-muted-foreground">Partners is turned off for this workspace. You can still see partners here; adding and changing them waits until it is turned on again.</p>
            )}

            {loading ? (
                <TableSkeleton rows={6} columns={5} hasToolbar={false} />
            ) : fetchError ? (
                <ErrorState description={fetchError} onRetry={fetchPartners} />
            ) : partners.length === 0 ? (
                <EmptyState
                    title="No partners yet"
                    description="A partner signs in to their own portal and sees only their own records."
                    action={partnersEnabled ? <Button variant="outline" onClick={() => setDialogOpen(true)}><UserPlus className="size-4" />Add partner</Button> : undefined}
                />
            ) : (
                <div className="overflow-hidden rounded-xl border bg-card">
                    <Table data-phone-cards>
                        <TableHeader>
                            <TableRow>
                                <TableHead className="w-9"><span className="sr-only">Select</span></TableHead>
                                <TableHead>Partner</TableHead>
                                <TableHead>Main contact</TableHead>
                                <TableHead>Tax</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead>Sign-ins</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {primaryPartners.map((partner) => {
                                const logins = loginsFor(partner);
                                return (
                                    <TableRow key={partner.id} data-state={selectedPartnerIds.includes(partner.id) ? "selected" : undefined}>
                                        <TableCell>
                                            <Checkbox
                                                checked={selectedPartnerIds.includes(partner.id)}
                                                onCheckedChange={(checked) => setSelectedPartnerIds((prev) => checked ? [...prev, partner.id] : prev.filter((id) => id !== partner.id))}
                                                aria-label={`Select ${partner.legalBusinessName}`}
                                            />
                                        </TableCell>
                                        <TableCell className="max-w-[20rem] whitespace-normal">
                                            <HoverLink href={`/dashboard/settings/access/partners/${partner.id}`} className="break-words font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{partner.legalBusinessName}</HoverLink>
                                        </TableCell>
                                        <TableCell data-label="Main contact" className="whitespace-normal md:max-w-[20rem]">
                                            <div className="min-w-0 max-md:text-right">
                                              <span className="break-words">{partner.user?.name || "—"}</span>
                                              {partner.user?.email ? <span className="block break-all text-xs text-muted-foreground">{partner.user.email}</span> : null}
                                            </div>
                                        </TableCell>
                                        <TableCell data-label="Tax">{partner.gstin ? "GST registered" : "Not registered"}</TableCell>
                                        <TableCell data-label="Status"><StatusBadge tone={partner.status === "ACTIVE" ? "success" : "neutral"} label={plainStatus(partner.status)} /></TableCell>
                                        <TableCell data-label="Sign-ins">
                                            <Button variant="ghost" size="sm" className="-ml-2" onClick={() => setLoginsPartnerId(partner.id)}>
                                                <UsersRound className="size-4" />{logins.length} {logins.length === 1 ? "sign-in" : "sign-ins"}
                                            </Button>
                                        </TableCell>
                                        <TableCell className="text-right">
                                            {partnersEnabled ? <Button variant="ghost" size="sm" onClick={() => setLoginDialogPartner(partner)}><UserPlus className="size-4" />Add login</Button> : null}
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                </div>
            )}

            {/* A partner's sign-ins open in a window; each choice saves as soon as it is changed. */}
            <StandardDialog
                open={!!loginsPartner}
                onClose={() => setLoginsPartnerId(null)}
                title={loginsPartner ? `Sign-ins of ${loginsPartner.legalBusinessName}` : ""}
                subtitle="A change saves as soon as you make it."
                maxWidth="md"
                actions={
                    <>
                        {partnersEnabled && loginsPartner ? <Button variant="outline" onClick={() => setLoginDialogPartner(loginsPartner)}><UserPlus className="size-4" />Add login</Button> : null}
                        <Button onClick={() => setLoginsPartnerId(null)}>Done</Button>
                    </>
                }
            >
                <Table data-phone-cards>
                    <TableHeader>
                        <TableRow>
                            <TableHead>Person</TableHead>
                            <TableHead>Login role</TableHead>
                            <TableHead>Reports to</TableHead>
                            <TableHead>Status</TableHead>
                            <TableHead>Sees payouts</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {windowLogins.map((login) => (
                            <TableRow key={login.id}>
                                <TableCell className="max-w-[13rem] whitespace-normal">
                                    <span className="break-words font-medium">{login.user?.name || login.legalBusinessName}</span>
                                    <span className="block break-all text-xs text-muted-foreground">{login.user?.email}</span>
                                </TableCell>
                                <TableCell data-label="Login role">
                                    <Select
                                        value={login.partnerLoginRole}
                                        disabled={updatingProfileId === login.id || !partnersEnabled}
                                        onValueChange={(value) => updatePartner(login, { partnerLoginRole: value as PartnerProfile["partnerLoginRole"] })}
                                    >
                                        <SelectTrigger size="sm" aria-label={`Login role of ${login.user?.name || login.legalBusinessName}`} className="w-32"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="PRIMARY">Primary</SelectItem>
                                            <SelectItem value="MANAGER">Manager</SelectItem>
                                            <SelectItem value="MEMBER">Member</SelectItem>
                                            <SelectItem value="FINANCE">Finance</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </TableCell>
                                <TableCell data-label="Reports to">
                                    <Select
                                        value={login.parentPartnerProfileId || "__none__"}
                                        disabled={updatingProfileId === login.id || login.id === loginsPartner?.id || !partnersEnabled}
                                        onValueChange={(value) => updatePartner(login, { parentPartnerProfileId: value === "__none__" ? null : value })}
                                    >
                                        <SelectTrigger size="sm" aria-label={`Who ${login.user?.name || login.legalBusinessName} reports to`} className="w-40"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="__none__">Nobody</SelectItem>
                                            {windowLogins.filter((candidate) => candidate.id !== login.id).map((candidate) => (
                                                <SelectItem key={candidate.id} value={candidate.id}>{candidate.user?.name || candidate.user?.email || candidate.id}</SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </TableCell>
                                <TableCell data-label="Status">
                                    <Select
                                        value={login.status}
                                        disabled={updatingProfileId === login.id || !partnersEnabled}
                                        onValueChange={(value) => updatePartner(login, { status: value as PartnerProfile["status"] })}
                                    >
                                        <SelectTrigger size="sm" aria-label={`Status of ${login.user?.name || login.legalBusinessName}`} className="w-32"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="ACTIVE">Active</SelectItem>
                                            <SelectItem value="SUSPENDED">Suspended</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </TableCell>
                                <TableCell data-label="Sees payouts">
                                    <Switch
                                        aria-label={`${login.user?.name || login.legalBusinessName} sees payouts`}
                                        checked={login.canAccessPayouts}
                                        disabled={updatingProfileId === login.id || !partnersEnabled}
                                        onCheckedChange={(checked) => updatePartner(login, { canAccessPayouts: checked === true })}
                                    />
                                </TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </StandardDialog>

            <AddPartnerDialog
                open={dialogOpen}
                onOpenChange={setDialogOpen}
                onSuccess={() => {
                    setDialogOpen(false);
                    fetchPartners();
                }}
            />
            <AddPartnerLoginDialog
                open={!!loginDialogPartner}
                onOpenChange={(open) => {
                    if (!open) setLoginDialogPartner(null);
                }}
                partner={loginDialogPartner}
                logins={loginDialogPartner ? loginsFor(loginDialogPartner) : []}
                onSuccess={() => {
                    setLoginDialogPartner(null);
                    fetchPartners();
                }}
            />

            <BulkActionsToolbar
                selectedCount={selectedPartnerIds.length}
                onClearSelection={() => setSelectedPartnerIds([])}
                module="partners"
                onSuspend={handleBulkSuspend}
            />
        </div>
    );
}
