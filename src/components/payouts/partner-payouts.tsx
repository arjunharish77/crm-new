"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Receipt, Download, Info, TriangleAlert, FileWarning } from "lucide-react";
import { toast } from "sonner";
import { TableSkeleton } from "@/components/common/skeletons";
import { EmptyState } from "@/components/common/empty-state";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { useFeature } from "@/components/auth/feature-gate";
import { useAuth } from "@/providers/auth-provider";
import { InvoicesPanel } from "./invoice-list";
import { PAYOUT_STATUS } from "./payout-actions";
import { formatMoney } from "@/lib/display/format";
import { eventLabel, plainStatus } from "@/lib/display/labels";

// Commission is recorded in rupees (the invoice list shows it the same way).
const money = (amount: number | string) => formatMoney(amount);

type Payout = {
    id: string;
    totalCommissionAmount: number;
    status: "DRAFT" | "APPROVED" | "INVOICED" | "PAID";
    paymentReference: string | null;
    invoiceId: string | null;
    isHeld?: boolean;
    createdAt: string;
};

type LedgerEntry = {
    id: string;
    entryType: string;
    baseAmount: number | null;
    commissionAmount: number;
    createdAt: string;
    triggerEvent: string | null;
};

type InvoiceTemplate = {
    logoUrl: string | null;
    footerNotes: string | null;
    signatoryName: string | null;
};

type PartnerProfile = {
    legalBusinessName: string | null;
    gstin: string | null;
    panNumber: string | null;
    registeredState: string | null;
};

const CHANGE_REQUEST_FIELDS = ["legalBusinessName", "gstin", "panNumber", "registeredState"] as const;
type ChangeRequestField = (typeof CHANGE_REQUEST_FIELDS)[number];
const CHANGE_REQUEST_LABEL: Record<ChangeRequestField, string> = {
    legalBusinessName: "Legal business name",
    gstin: "GSTIN (leave blank if not GST-registered)",
    panNumber: "PAN",
    registeredState: "Registered state",
};
const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/;
const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

type PartnerChangeRequest = {
    id: string;
    status: "PENDING" | "APPROVED" | "REJECTED";
    proposedChanges: Record<string, unknown>;
    reviewComment: string | null;
    createdAt: string;
};

type PayoutBreakdown = {
    payout: Payout;
    cycle: { cycleLabel: string; startDate: string; endDate: string };
    ledgerEntries: LedgerEntry[];
    history: { id: string; action: string; metadata: any; createdAt: string }[];
};

type PayoutDispute = {
    id: string;
    reason: string;
    status: "OPEN" | "RESOLVED" | "DISMISSED";
    resolutionNotes: string | null;
    createdAt: string;
};

export function PartnerPayouts() {
    const { user } = useAuth();
    const payoutsEnabled = useFeature("payoutsEnabled");
    const [payouts, setPayouts] = useState<Payout[]>([]);
    const [ledger, setLedger] = useState<LedgerEntry[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [generatingFor, setGeneratingFor] = useState<string | null>(null);

    const [template, setTemplate] = useState<InvoiceTemplate>({ logoUrl: "", footerNotes: "", signatoryName: "" });
    const [savingTemplate, setSavingTemplate] = useState(false);
    const [profile, setProfile] = useState<PartnerProfile | null>(null);
    // Gap checklist Module 10's "approval inbox" item, "partner changes" sub-item -- a partner
    // could never change their own profile at all before this (PATCH /api/partners/[id] is
    // tenant-admin-only); this is the new self-service request path, gated behind admin approval.
    const [changeRequestOpen, setChangeRequestOpen] = useState(false);
    const [changeRequestForm, setChangeRequestForm] = useState({ legalBusinessName: "", gstin: "", panNumber: "", registeredState: "" });
    const [submittingChangeRequest, setSubmittingChangeRequest] = useState(false);
    // Shown inside the dialog, next to the field (UI/UX plan §5.17: errors were toasts only).
    const [changeRequestErrors, setChangeRequestErrors] = useState<Partial<Record<ChangeRequestField | "form", string>>>({});
    const [myChangeRequests, setMyChangeRequests] = useState<PartnerChangeRequest[]>([]);

    const [breakdownTarget, setBreakdownTarget] = useState<Payout | null>(null);
    const [breakdown, setBreakdown] = useState<PayoutBreakdown | null>(null);
    const [loadingBreakdown, setLoadingBreakdown] = useState(false);
    const [breakdownError, setBreakdownError] = useState(false);
    const breakdownRequest = useRef(0);
    const [disputes, setDisputes] = useState<PayoutDispute[]>([]);

    const [disputeTarget, setDisputeTarget] = useState<Payout | null>(null);
    const [disputeReason, setDisputeReason] = useState("");
    const [submittingDispute, setSubmittingDispute] = useState(false);

    const fetchPayouts = useCallback(() => {
        return apiFetch<Payout[]>("/partners/me/payouts");
    }, []);

    const loadPayoutWorkspace = useCallback(() => {
        setLoading(true);
        setLoadError(false);
        Promise.all([
            fetchPayouts(),
            apiFetch<LedgerEntry[]>("/partners/me/commission-ledger"),
            apiFetch<InvoiceTemplate | null>("/partners/me/invoice-template"),
            apiFetch<PartnerProfile | null>("/partners/me"),
        ])
            .then(([payoutsData, ledgerData, templateData, profileData]) => {
                setPayouts(Array.isArray(payoutsData) ? payoutsData : []);
                setLedger(Array.isArray(ledgerData) ? ledgerData : []);
                if (templateData) {
                    setTemplate({
                        logoUrl: templateData.logoUrl ?? "",
                        footerNotes: templateData.footerNotes ?? "",
                        signatoryName: templateData.signatoryName ?? "",
                    });
                }
                setProfile(profileData ?? null);
            })
            .catch(() => setLoadError(true))
            .finally(() => setLoading(false));
        apiFetch<PartnerChangeRequest[]>("/partners/me/change-requests").then((data) => setMyChangeRequests(Array.isArray(data) ? data : [])).catch(() => undefined);
    }, [fetchPayouts]);
    useEffect(() => { loadPayoutWorkspace(); }, [loadPayoutWorkspace]);

    const openChangeRequest = () => {
        setChangeRequestForm({
            legalBusinessName: profile?.legalBusinessName ?? "",
            gstin: profile?.gstin ?? "",
            panNumber: profile?.panNumber ?? "",
            registeredState: profile?.registeredState ?? "",
        });
        setChangeRequestErrors({});
        setChangeRequestOpen(true);
    };

    const submitChangeRequest = async () => {
        // Send only what changed; GSTIN and PAN are checked for shape before they reach the admin.
        const changes: Partial<Record<ChangeRequestField, string>> = {};
        const errors: Partial<Record<ChangeRequestField | "form", string>> = {};
        for (const field of CHANGE_REQUEST_FIELDS) {
            const raw = changeRequestForm[field].trim();
            const value = field === "gstin" || field === "panNumber" ? raw.toUpperCase() : raw;
            if (value === (profile?.[field] ?? "")) continue;
            changes[field] = value;
        }
        if (changes.legalBusinessName === "") errors.legalBusinessName = "Enter your legal business name.";
        if (changes.gstin && !GSTIN_PATTERN.test(changes.gstin)) errors.gstin = "A GSTIN has 15 characters, for example 29ABCDE1234F1Z5.";
        if (changes.panNumber && !PAN_PATTERN.test(changes.panNumber)) errors.panNumber = "A PAN has 10 characters, for example ABCDE1234F.";
        if (!Object.keys(changes).length) errors.form = "Change at least one detail before sending the request.";
        setChangeRequestErrors(errors);
        if (Object.keys(errors).length) return;
        setSubmittingChangeRequest(true);
        try {
            const created = await apiFetch<PartnerChangeRequest>("/partners/me/change-requests", {
                method: "POST",
                body: JSON.stringify(changes),
            });
            setMyChangeRequests((current) => [created, ...current]);
            toast.success("Request sent. Your admin will review it.");
            setChangeRequestOpen(false);
        } catch (error: any) {
            setChangeRequestErrors({ form: error?.message || "Your request couldn't be sent. Try again." });
        } finally {
            setSubmittingChangeRequest(false);
        }
    };

    const pendingChangeRequest = myChangeRequests.find((request) => request.status === "PENDING");

    const openBreakdown = async (payout: Payout) => {
        const version = ++breakdownRequest.current;
        setBreakdownTarget(payout);
        setBreakdown(null);
        setDisputes([]);
        setBreakdownError(false);
        setLoadingBreakdown(true);
        try {
            const [breakdownData, disputeData] = await Promise.all([
                apiFetch<PayoutBreakdown>(`/payouts/${payout.id}/breakdown`),
                apiFetch<PayoutDispute[]>(`/payouts/${payout.id}/disputes`),
            ]);
            if (version !== breakdownRequest.current) return;
            setBreakdown(breakdownData);
            setDisputes(Array.isArray(disputeData) ? disputeData : []);
        } catch (error: any) {
            if (version === breakdownRequest.current) setBreakdownError(true);
        } finally {
            if (version === breakdownRequest.current) setLoadingBreakdown(false);
        }
    };

    const handleRaiseDispute = async () => {
        if (!disputeTarget) return;
        setSubmittingDispute(true);
        try {
            await apiFetch(`/payouts/${disputeTarget.id}/disputes`, {
                method: "POST",
                body: JSON.stringify({ reason: disputeReason }),
            });
            toast.success("Dispute raised — your admin has been notified");
            setDisputeTarget(null);
            setDisputeReason("");
            if (breakdownTarget?.id === disputeTarget.id) {
                const disputeData = await apiFetch<PayoutDispute[]>(`/payouts/${disputeTarget.id}/disputes`).catch(() => []);
                setDisputes(Array.isArray(disputeData) ? disputeData : []);
            }
        } catch (error: any) {
            toast.error(error.message || "Failed to raise dispute");
        } finally {
            setSubmittingDispute(false);
        }
    };

    const taxReadiness = profile
        ? {
              gstNoted: !!profile.gstin,
              stateSet: !!profile.registeredState,
              panSet: !!profile.panNumber,
          }
        : null;
    const taxReady = taxReadiness ? taxReadiness.stateSet && taxReadiness.panSet : true;

    const handleGenerateInvoice = async (payoutId: string) => {
        setGeneratingFor(payoutId);
        try {
            await apiFetch(`/payouts/${payoutId}/generate-invoice`, { method: "POST" });
            toast.success("Invoice generated");
            setPayouts(await fetchPayouts());
        } catch (error: any) {
            toast.error(error.message || "Failed to generate invoice");
        } finally {
            setGeneratingFor(null);
        }
    };

    const handleSaveTemplate = async () => {
        setSavingTemplate(true);
        try {
            await apiFetch("/partners/me/invoice-template", { method: "PUT", body: JSON.stringify(template) });
            toast.success("Invoice template saved");
        } catch (error: any) {
            toast.error(error.message || "Failed to save invoice template");
        } finally {
            setSavingTemplate(false);
        }
    };

    if (!payoutsEnabled) {
        return (
            <div className="mx-auto min-w-0 max-w-[1680px]">
                <EmptyState title="Payouts isn't enabled" description="This feature isn't enabled for your workspace. Contact your admin if you think this is a mistake." />
            </div>
        );
    }

    if (loadError) return <><PageHeader title="My payouts" /><ErrorState description="Payout history and profile details could not be loaded." onRetry={loadPayoutWorkspace} /></>;
    if (loading) return <><PageHeader title="My payouts" /><TableSkeleton rows={3} columns={2} /></>;
    return (
        <div className="min-w-0">
            <PageHeader title="My payouts" description="Your commission and payout history." actions={<QueueExportButton moduleName="PAYOUTS" />} />

            {taxReadiness && !taxReady && (
                <Alert variant="destructive" className="mt-4">
                    <TriangleAlert className="size-4" />
                    <AlertTitle>Tax details incomplete</AlertTitle>
                    <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                            {!taxReadiness.stateSet && "Registered state is missing. "}
                            {!taxReadiness.panSet && "PAN number is missing. "}
                            {!taxReadiness.gstNoted && "No GSTIN on file — invoices will be issued as unregistered. "}
                        </span>
                        <Button size="sm" variant="outline" onClick={openChangeRequest} disabled={!!pendingChangeRequest}>
                            {pendingChangeRequest ? "Change waiting for review" : "Request a profile change"}
                        </Button>
                    </AlertDescription>
                </Alert>
            )}

            {profile && !(taxReadiness && !taxReady) && (
                <div className="mt-4 flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-3">
                    <div className="min-w-0 flex-1 basis-40">
                        <p className="text-sm font-medium">My profile</p>
                        <p className="break-words text-xs text-muted-foreground">{profile.legalBusinessName || "No business name on file"}</p>
                    </div>
                    <Button size="sm" variant="outline" onClick={openChangeRequest} disabled={!!pendingChangeRequest}>
                        {pendingChangeRequest ? "Change waiting for review" : "Request a profile change"}
                    </Button>
                </div>
            )}

            <StandardDialog
                open={changeRequestOpen}
                onClose={() => setChangeRequestOpen(false)}
                title="Request a profile change"
                subtitle="Your admin reviews and approves this before it takes effect."
                actions={
                    <>
                        <Button variant="outline" onClick={() => setChangeRequestOpen(false)}>Cancel</Button>
                        <Button onClick={submitChangeRequest} disabled={submittingChangeRequest}>
                            {submittingChangeRequest ? "Sending…" : "Send for approval"}
                        </Button>
                    </>
                }
            >
                <div className="space-y-3 py-2">
                    {changeRequestErrors.form ? (
                        <Alert variant="destructive" role="alert"><AlertDescription>{changeRequestErrors.form}</AlertDescription></Alert>
                    ) : null}
                    {CHANGE_REQUEST_FIELDS.map((field) => {
                        const error = changeRequestErrors[field];
                        const id = `change-request-${field}`;
                        return (
                            <div key={field} className="min-w-0 space-y-1.5">
                                <Label htmlFor={id}>{CHANGE_REQUEST_LABEL[field]}</Label>
                                <Input
                                    id={id}
                                    value={changeRequestForm[field]}
                                    aria-invalid={!!error}
                                    aria-describedby={error ? `${id}-error` : undefined}
                                    autoCapitalize={field === "gstin" || field === "panNumber" ? "characters" : undefined}
                                    onChange={(e) => {
                                        const value = e.target.value;
                                        setChangeRequestForm((f) => ({ ...f, [field]: value }));
                                        if (error || changeRequestErrors.form) setChangeRequestErrors((current) => ({ ...current, [field]: undefined, form: undefined }));
                                    }}
                                />
                                {error ? <p id={`${id}-error`} className="text-xs text-destructive">{error}</p> : null}
                            </div>
                        );
                    })}
                    {myChangeRequests.length > 0 && (
                        <div className="space-y-1.5 border-t pt-3">
                            <p className="text-xs font-medium text-muted-foreground">Your requests</p>
                            {myChangeRequests.slice(0, 5).map((request) => (
                                <div key={request.id} className="flex min-w-0 flex-wrap items-center justify-between text-xs">
                                    <span className="text-muted-foreground">{formatWorkspaceDateTime(request.createdAt)}</span>
                                    <Badge tone={request.status === "APPROVED" ? "success" : request.status === "REJECTED" ? "danger" : "warning"}>
                                        {request.status === "APPROVED" ? "Approved" : request.status === "REJECTED" ? "Declined" : "Waiting for review"}
                                    </Badge>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            </StandardDialog>

            <div className="mt-4 rounded-xl border bg-card">
                <Accordion type="single" collapsible>
                    <AccordionItem value="invoice-template" className="border-b-0">
                        <AccordionTrigger className="px-4 py-3 text-sm font-bold hover:no-underline">
                            Invoice template
                        </AccordionTrigger>
                        <AccordionContent className="px-4">
                            <p className="mb-4 text-xs text-muted-foreground">
                                Customize the branding on invoices you generate. The layout itself stays GST-compliant.
                            </p>
                            <div className="min-w-0 space-y-4 break-words">
                                <div className="space-y-2">
                                    <Label htmlFor="payout-field-5">Logo URL (optional)</Label>
                                    <Input id="payout-field-5"
                                        value={template.logoUrl ?? ""}
                                        onChange={(e) => setTemplate((t) => ({ ...t, logoUrl: e.target.value }))}
                                    />
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="payout-field-6">Footer Notes (optional)</Label>
                                    <Textarea id="payout-field-6"
                                        rows={2}
                                        value={template.footerNotes ?? ""}
                                        onChange={(e) => setTemplate((t) => ({ ...t, footerNotes: e.target.value }))}
                                    />
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="payout-field-7">Signatory Name (optional)</Label>
                                    <Input id="payout-field-7"
                                        value={template.signatoryName ?? ""}
                                        onChange={(e) => setTemplate((t) => ({ ...t, signatoryName: e.target.value }))}
                                    />
                                </div>
                                <Button size="sm" onClick={handleSaveTemplate} disabled={savingTemplate}>
                                    {savingTemplate ? "Saving…" : "Save Template"}
                                </Button>
                            </div>
                        </AccordionContent>
                    </AccordionItem>
                </Accordion>
            </div>

            {loading ? (
                <TableSkeleton rows={4} columns={3} />
            ) : (
                <>
                    <h2 className="mt-4 mb-2 text-sm font-semibold">Payouts</h2>
                    {payouts.length === 0 ? (
                        <EmptyState title="No payouts yet" description="Payouts appear here once a cycle including your commission is generated." />
                    ) : (
                        <div className="space-y-3">
                            {payouts.map((payout) => (
                                <div key={payout.id} className="rounded-xl border bg-card p-4">
                                    <div className="flex flex-wrap items-center justify-between gap-3">
                                        <span className="break-words text-xs text-muted-foreground">
                                            {formatWorkspaceDateTime(payout.createdAt)}
                                        </span>
                                        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                                            <span className="text-sm font-bold">
                                                {money(payout.totalCommissionAmount)}
                                            </span>
                                            <Badge tone={PAYOUT_STATUS[payout.status]?.tone ?? "neutral"}>{PAYOUT_STATUS[payout.status]?.label ?? payout.status}</Badge>
                                            {payout.status === "APPROVED" && (
                                                <Button
                                                    size="sm"
                                                    variant="outline"
                                                    onClick={() => handleGenerateInvoice(payout.id)}
                                                    disabled={generatingFor === payout.id}
                                                >
                                                    <Receipt className="size-4" />
                                                    {generatingFor === payout.id ? "Generating…" : "Generate invoice"}
                                                </Button>
                                            )}
                                            {payout.invoiceId && (
                                                <Button size="sm" variant="ghost" asChild>
                                                    <a href={`/api/partner-invoices/${payout.invoiceId}/pdf`} target="_blank" rel="noreferrer">
                                                        <Download className="size-4" />
                                                        Invoice
                                                    </a>
                                                </Button>
                                            )}
                                            <Button size="sm" variant="ghost" onClick={() => openBreakdown(payout)}>
                                                <Info className="size-4" />
                                                Details
                                            </Button>
                                        </div>
                                    </div>
                                    {payout.paymentReference && (
                                        <p className="mt-1 break-words text-xs text-muted-foreground">Ref: {payout.paymentReference}</p>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}

                    <h2 className="mt-4 mb-2 text-sm font-semibold">Invoices</h2>
                    <InvoicesPanel
                        path="/partners/me/invoices"
                        emptyDescription="Invoices appear here once you generate one for an approved payout."
                        canDownload={(invoice) => invoice.partnerId === user?.id}
                        canShare={(invoice) => invoice.partnerId === user?.id}
                    />

                    <Separator className="my-4" />

                    <h2 className="mb-2 text-sm font-semibold">Commission ledger</h2>
                    {ledger.length === 0 ? (
                        <EmptyState title="No commission earned yet" description="Entries appear here as your deals move through opportunity stages." />
                    ) : (
                        <div className="space-y-2">
                            {ledger.map((entry) => (
                                <div key={entry.id} className="rounded-xl border bg-card p-3">
                                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-4">
                                        <div>
                                            <p className="text-sm font-semibold">{plainStatus(entry.entryType)}</p>
                                            <p className="break-words text-xs text-muted-foreground">
                                                {formatWorkspaceDateTime(entry.createdAt)} {entry.triggerEvent ? `· ${eventLabel(entry.triggerEvent)}` : ""}
                                            </p>
                                        </div>
                                        <span className="text-sm font-bold">
                                            {entry.entryType === "CORRECTION_DEBIT" ? "−" : "+"}{money(entry.commissionAmount)}
                                        </span>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </>
            )}

            <StandardDialog
                open={!!breakdownTarget}
                onClose={() => { setBreakdownTarget(null); setBreakdown(null); }}
                title="Payout breakdown"
                maxWidth="sm"
                actions={
                    breakdownTarget ? (
                        <>
                            <Button variant="outline" asChild>
                                <a href={`/api/payouts/${breakdownTarget.id}/statement`} target="_blank" rel="noreferrer">
                                    <Download className="size-4" />
                                    Download statement
                                </a>
                            </Button>
                            <Button
                                variant="destructive"
                                onClick={() => { setDisputeTarget(breakdownTarget); setDisputeReason(""); }}
                            >
                                <FileWarning className="size-4" />
                                Raise a dispute
                            </Button>
                        </>
                    ) : null
                }
            >
                {loadingBreakdown ? (
                    <TableSkeleton rows={3} columns={2} />
                ) : breakdownError ? <ErrorState description="Payout details could not be loaded." onRetry={() => breakdownTarget && openBreakdown(breakdownTarget)} /> : breakdown ? (
                    <div className="min-w-0 space-y-4 break-words">
                        <div>
                            <p className="text-xs font-medium text-muted-foreground">Cycle</p>
                            <p className="text-sm">{breakdown.cycle.cycleLabel}</p>
                        </div>

                        {disputes.length > 0 && (
                            <div className="space-y-2">
                                <p className="text-xs font-medium text-muted-foreground">Disputes</p>
                                {disputes.map((dispute) => (
                                    <div key={dispute.id} className="rounded-lg border bg-surface-container-low p-2 text-xs">
                                        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                                            <span className="font-semibold">{dispute.reason}</span>
                                            <Badge variant="outline" className="rounded-md text-xs">{plainStatus(dispute.status)}</Badge>
                                        </div>
                                        {dispute.resolutionNotes && <p className="mt-1 text-muted-foreground">{dispute.resolutionNotes}</p>}
                                    </div>
                                ))}
                            </div>
                        )}

                        <div>
                            <p className="mb-1 text-xs font-medium text-muted-foreground">Included conversions</p>
                            {breakdown.ledgerEntries.length === 0 ? (
                                <p className="break-words text-xs text-muted-foreground">No commission entries in this payout.</p>
                            ) : (
                                <div className="min-w-0 space-y-1.5">
                                    {breakdown.ledgerEntries.map((entry) => (
                                        <div key={entry.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border bg-card p-2 text-xs">
                                            <span>
                                                {plainStatus(entry.entryType)}
                                                {entry.triggerEvent ? ` · ${eventLabel(entry.triggerEvent)}` : ""}
                                                {" · "}
                                                {formatWorkspaceDateTime(entry.createdAt)}
                                            </span>
                                            <span className="font-semibold">
                                                {entry.entryType === "CORRECTION_DEBIT" ? "−" : "+"}{money(entry.commissionAmount)}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>

                        <div>
                            <p className="mb-1 text-xs font-medium text-muted-foreground">History</p>
                            {breakdown.history.length === 0 ? (
                                <p className="break-words text-xs text-muted-foreground">No status changes recorded yet.</p>
                            ) : (
                                <div className="min-w-0 space-y-1.5">
                                    {breakdown.history.map((event) => (
                                        <div key={event.id} className="rounded-lg border bg-card p-2 text-xs">
                                            <span className="text-muted-foreground">{formatWorkspaceDateTime(event.createdAt)} · </span>
                                            {event.metadata?.hold?.after === true && "Placed on hold"}
                                            {event.metadata?.hold?.after === false && "Hold released"}
                                            {event.metadata?.status && `Status changed to ${plainStatus(event.metadata.status.after)}`}
                                            {event.metadata?.adjustment && `Adjustment: ${plainStatus(event.metadata.adjustment.direction)} ${money(event.metadata.adjustment.amount)} (${event.metadata.adjustment.reason})`}
                                            {!event.metadata?.hold && !event.metadata?.status && !event.metadata?.adjustment && event.action}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>
                ) : null}
            </StandardDialog>

            <StandardDialog
                open={!!disputeTarget}
                onClose={() => setDisputeTarget(null)}
                title="Raise a Payout Dispute"
                maxWidth="xs"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setDisputeTarget(null)}>Cancel</Button>
                        <Button variant="destructive" onClick={handleRaiseDispute} disabled={!disputeReason.trim() || submittingDispute}>
                            {submittingDispute ? "Submitting…" : "Submit Dispute"}
                        </Button>
                    </>
                }
            >
                <div className="space-y-2">
                    <Label htmlFor="payout-field-8">What looks wrong about this payout?</Label>
                    <Textarea id="payout-field-8"
                        rows={3}
                        placeholder="e.g. Missing commission for opportunity X"
                        value={disputeReason}
                        onChange={(e) => setDisputeReason(e.target.value)}
                    />
                </div>
            </StandardDialog>
        </div>
    );
}
