"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAuth } from "@/providers/auth-provider";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { PlatformCreditWorkspace, type CreditAction, type PlatformCreditDetail } from "@/components/communications/credits/platform-credit-workspace";
import { formatCredits, parseMajorToMinor, priceText } from "@/components/communications/credits/format";

// Platform admin › Email credits (Communications P2 WP-I; audit A01: a communications credit ledger
// with manual settlement, separate from partner invoices, no payment gateway). Price versions,
// every workspace's credit setup, the latest daily reconciliation, and one workspace's settlement
// panel. Prices are owner input I3: until one exists, every billable tenant send is refused.

type TenantRow = { tenantId: string; tenantName: string; configured: boolean; currency: string | null; includedQuotaPerPeriod: number | null; postpaidEnabled: boolean; postpaidCapCredits: number | null; prepaidAvailable: number; captured30d: number; held: number };
type PriceRow = { id: string; tenantId: string | null; tenantName: string | null; currency: string; unitPriceMinor: string; unitCredits: number; effectiveFrom: string; label: string | null; reason: string; used: boolean };
type Overview = {
    tenants: TenantRow[];
    prices: PriceRow[];
    reconciliation: null | { runDay: string; status: string; finishedAt: string | null; checkedBuckets: number; checkedReservations: number; checkedAttempts: number; attemptChecks: string; expiredBuckets: number; mismatchCount: number;
        mismatches: Array<{ id: string; tenantName: string | null; kind: string; intentRef: string | null; detectedAt: string | null }> };
    platformUsage30d: Array<{ category: string; recipients: number }>;
};

function PriceVersionForm({ tenants, onCreated }: { tenants: TenantRow[]; onCreated: () => Promise<void> }) {
    const [tenantId, setTenantId] = useState("");
    const [currency, setCurrency] = useState("INR");
    const [price, setPrice] = useState("");
    const [unitCredits, setUnitCredits] = useState("1000");
    const [effectiveFrom, setEffectiveFrom] = useState("");
    const [label, setLabel] = useState("");
    const [reason, setReason] = useState("");
    const [busy, setBusy] = useState(false);
    const unitPriceMinor = /^[A-Z]{3}$/.test(currency) ? parseMajorToMinor(price, currency) : null;
    const valid = unitPriceMinor !== null && /^\d+$/.test(unitCredits) && Number(unitCredits) >= 1 && Number(unitCredits) <= 1_000_000 && reason.trim().length >= 3;
    const submit = async () => {
        setBusy(true);
        try {
            await apiFetch("/platform-admin/communications/credits", { method: "POST", body: JSON.stringify({
                tenantId: tenantId || null, currency, unitPriceMinor, unitCredits: Number(unitCredits), effectiveFrom: effectiveFrom ? new Date(effectiveFrom).toISOString() : null, label, reason,
            }) });
            toast.success("Price version created");
            setPrice(""); setLabel(""); setReason(""); setEffectiveFrom("");
            await onCreated();
        } catch (caught: any) {
            toast.error(caught?.message || "Couldn't create the price version");
        } finally {
            setBusy(false);
        }
    };
    return (
        <form className="grid gap-3 sm:grid-cols-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            <div className="space-y-1">
                <Label htmlFor="price-tenant">Applies to</Label>
                <select id="price-tenant" className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={tenantId} onChange={(event) => setTenantId(event.target.value)}>
                    <option value="">Every workspace (platform default)</option>
                    {tenants.map((tenant) => <option key={tenant.tenantId} value={tenant.tenantId}>{tenant.tenantName}</option>)}
                </select>
            </div>
            <div className="space-y-1">
                <Label htmlFor="price-currency">Currency</Label>
                <Input id="price-currency" value={currency} maxLength={3} onChange={(event) => setCurrency(event.target.value.toUpperCase())} />
            </div>
            <div className="space-y-1">
                <Label htmlFor="price-effective">Effective from (empty = now)</Label>
                <Input id="price-effective" type="datetime-local" value={effectiveFrom} onChange={(event) => setEffectiveFrom(event.target.value)} />
            </div>
            <div className="space-y-1">
                <Label htmlFor="price-amount">Price ({currency})</Label>
                <Input id="price-amount" inputMode="decimal" value={price} onChange={(event) => setPrice(event.target.value)} />
            </div>
            <div className="space-y-1">
                <Label htmlFor="price-credits">For this many credits</Label>
                <Input id="price-credits" inputMode="numeric" value={unitCredits} onChange={(event) => setUnitCredits(event.target.value)} />
            </div>
            <div className="space-y-1">
                <Label htmlFor="price-label">Label (optional)</Label>
                <Input id="price-label" value={label} maxLength={120} onChange={(event) => setLabel(event.target.value)} />
            </div>
            <div className="space-y-1 sm:col-span-3">
                <Label htmlFor="price-reason">Reason (kept in the audit log)</Label>
                <Textarea id="price-reason" rows={2} value={reason} maxLength={1000} onChange={(event) => setReason(event.target.value)} />
            </div>
            <div className="sm:col-span-3">
                <Button type="submit" disabled={!valid || busy}>Create price version</Button>
                <p className="mt-1 text-xs text-muted-foreground">Price versions can&apos;t be edited. A new version applies to sends from its start; earlier sends keep the price they were reserved at.</p>
            </div>
        </form>
    );
}

export default function PlatformEmailCreditsPage() {
    const { user } = useAuth();
    const [overview, setOverview] = useState<Overview | null>(null);
    const [failed, setFailed] = useState(false);
    const [selected, setSelected] = useState<string | null>(null);
    const [detail, setDetail] = useState<PlatformCreditDetail | null>(null);
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            setOverview(await apiFetch<Overview>("/platform-admin/communications/credits"));
        } catch {
            setFailed(true);
        }
    }, []);
    const loadDetail = useCallback(async (tenantId: string) => {
        try {
            setDetail(await apiFetch<PlatformCreditDetail>(`/platform-admin/communications/credits/${encodeURIComponent(tenantId)}`));
        } catch (caught: any) {
            toast.error(caught?.message || "The workspace's credits couldn't be loaded");
        }
    }, []);
    useEffect(() => { if (user?.isPlatformAdmin) void load(); }, [user?.isPlatformAdmin, load]);
    useEffect(() => { if (selected) void loadDetail(selected); else setDetail(null); }, [selected, loadDetail]);

    const act = async (action: CreditAction) => {
        if (!selected) return false;
        setBusy(true);
        try {
            await apiFetch(`/platform-admin/communications/credits/${encodeURIComponent(selected)}`, { method: "POST", body: JSON.stringify(action) });
            toast.success("Saved");
            await Promise.all([loadDetail(selected), load()]);
            return true;
        } catch (caught: any) {
            toast.error(caught?.message || "Couldn't save");
            return false;
        } finally {
            setBusy(false);
        }
    };

    if (!user?.isPlatformAdmin) return <div className="p-8 text-center">You do not have permission to view this page.</div>;
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Email credits" description="Credits for client email: prices, included quotas, prepaid packs, postpaid caps and payments recorded by hand. 1 credit = 1 recipient accepted for delivery." />
            {failed ? <ErrorState title="Email credits couldn't be loaded" onRetry={load} /> : !overview ? (
                <div className="flex justify-center py-12"><Loader2 className="size-6 animate-spin text-muted-foreground" aria-label="Loading" /></div>
            ) : (
                <div className="min-w-0">
                    <Section title="Price versions" description={overview.prices.length ? "The newest version in force applies: a workspace's own price first, otherwise the platform default." : "No price is set, so every billable client send is refused. Create a price version when prices are decided."}>
                        {overview.prices.length ? (
                            <div className="min-w-0 overflow-x-auto">
                                <Table>
                                    <TableHeader><TableRow><TableHead>Applies to</TableHead><TableHead>Price</TableHead><TableHead>From</TableHead><TableHead>Label</TableHead><TableHead>Used</TableHead></TableRow></TableHeader>
                                    <TableBody>
                                        {overview.prices.map((price) => (
                                            <TableRow key={price.id}>
                                                <TableCell>{price.tenantName ?? "Every workspace"}</TableCell>
                                                <TableCell className="tabular-nums">{priceText(price.unitPriceMinor, price.unitCredits, price.currency)}</TableCell>
                                                <TableCell className="whitespace-nowrap">{formatWorkspaceDateTime(price.effectiveFrom)}</TableCell>
                                                <TableCell>{price.label ?? "-"}</TableCell>
                                                <TableCell>{price.used ? "Yes" : "No"}</TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                        ) : null}
                        <PriceVersionForm tenants={overview.tenants} onCreated={load} />
                    </Section>
                    <Section title="Workspaces" description="Choose a workspace to change its credits.">
                        <div className="min-w-0 overflow-x-auto">
                            <Table>
                                <TableHeader><TableRow><TableHead>Workspace</TableHead><TableHead className="text-right">Included / month</TableHead><TableHead className="text-right">Prepaid available</TableHead><TableHead>Postpaid</TableHead><TableHead className="text-right">Used (30 days)</TableHead><TableHead className="text-right">On hold</TableHead><TableHead /></TableRow></TableHeader>
                                <TableBody>
                                    {overview.tenants.map((tenant) => (
                                        <TableRow key={tenant.tenantId} data-state={selected === tenant.tenantId ? "selected" : undefined}>
                                            <TableCell className="min-w-0 break-words font-medium">{tenant.tenantName}</TableCell>
                                            <TableCell className="text-right tabular-nums">{tenant.configured ? formatCredits(tenant.includedQuotaPerPeriod) : "Not set up"}</TableCell>
                                            <TableCell className="text-right tabular-nums">{formatCredits(tenant.prepaidAvailable)}</TableCell>
                                            <TableCell>{tenant.postpaidEnabled ? `Up to ${formatCredits(tenant.postpaidCapCredits)}` : "Off"}</TableCell>
                                            <TableCell className="text-right tabular-nums">{formatCredits(tenant.captured30d)}</TableCell>
                                            <TableCell className="text-right tabular-nums">{tenant.held}</TableCell>
                                            <TableCell><Button type="button" size="sm" variant="outline" onClick={() => setSelected(tenant.tenantId)}>Manage</Button></TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    </Section>
                    <Section title="Daily reconciliation" description="Journal versus bucket totals versus accepted sends, checked once a day. Mismatches are flagged, never auto-corrected.">
                        {overview.reconciliation ? (
                            <div className="space-y-2 text-sm">
                                <p>Last run {overview.reconciliation.runDay} ({overview.reconciliation.status}{overview.reconciliation.finishedAt ? `, finished ${formatWorkspaceDateTime(overview.reconciliation.finishedAt)}` : ""}): {overview.reconciliation.checkedBuckets} buckets, {overview.reconciliation.checkedReservations} reservations, {overview.reconciliation.attemptChecks === "RAN" ? `${overview.reconciliation.checkedAttempts} send attempts` : "send attempts not readable"}; {overview.reconciliation.expiredBuckets} grants expired; <strong>{overview.reconciliation.mismatchCount} mismatches</strong>.</p>
                                {overview.reconciliation.mismatches.length ? (
                                    <ul className="space-y-1">
                                        {overview.reconciliation.mismatches.map((mismatch) => <li key={mismatch.id}>{mismatch.tenantName ?? "Workspace"}: {mismatch.kind}{mismatch.intentRef ? ` (${mismatch.intentRef})` : ""}</li>)}
                                    </ul>
                                ) : null}
                            </div>
                        ) : <p className="text-sm text-muted-foreground">Not run yet.</p>}
                        <p className="text-sm text-muted-foreground">Platform sign-in and system email (last 30 days, counted, never billed): {overview.platformUsage30d.length ? overview.platformUsage30d.map((row) => `${row.category.toLowerCase()} ${formatCredits(row.recipients)}`).join(", ") : "none recorded"}.</p>
                    </Section>
                    {selected && !detail ? <div className="flex justify-center py-8"><Loader2 className="size-5 animate-spin text-muted-foreground" aria-label="Loading" /></div> : null}
                    {detail ? <PlatformCreditWorkspace detail={detail} onAction={act} busy={busy} /> : null}
                </div>
            )}
        </div>
    );
}
