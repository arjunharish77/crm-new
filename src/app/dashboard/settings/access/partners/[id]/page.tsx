"use client";

import { useEffect, useState, useCallback } from "react";
import { useParams } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { formatCurrency } from "@/lib/utils";
import { formatWorkspaceDate } from "@/lib/date-format";
import { ErrorState } from "@/components/common/error-state";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { DollarSign, Wallet, Clock3 } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { StatusBadge } from "@/components/common/status-badge";
import { StatCard } from "@/components/dashboard/stat-card";
import { useRecordTitle } from "@/components/app-states/page-title";
import { plainStatus } from "@/lib/display/labels";

type PartnerProfile = {
    id: string; legalBusinessName: string; gstin: string | null; status: "ACTIVE" | "SUSPENDED";
    invoiceNumberPrefix: string; canAccessPayouts: boolean; partnerLoginRole: string;
    user: { id: string; name: string; email: string } | null;
};
type PartnerDashboard = {
    totals: { totalEarned: number; totalPaid: number; pendingPayouts: number };
    recentLedgerEntries: Array<{ id: string; entryType: string; commissionAmount: number; triggerEvent: string; createdAt: string }>;
    recentPayouts: Array<{ id: string; status: string; totalCommissionAmount: number; createdAt: string }>;
};

// Gap checklist Module 17's "embedded analytics surfaces" sub-item ("partner/counselor/team
// mini dashboards"). Previously there was no per-partner detail page anywhere in this codebase --
// settings/partners was a flat admin list only -- so this is a genuinely new page, not a widget
// dropped into an existing one. The mini-dashboard reuses the existing commission-ledger/payout
// data-fetching paths (already partnerId-addressable for tenant-admin callers) rather than a
// new aggregation pipeline.
export default function PartnerDetailPage() {
    const params = useParams<{ id: string }>();
    const [profile, setProfile] = useState<PartnerProfile | null>(null);
    useRecordTitle(profile?.legalBusinessName);
    const [dashboard, setDashboard] = useState<PartnerDashboard | null>(null);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [notFound, setNotFound] = useState(false);

    const fetchAll = useCallback(async () => {
        setLoading(true);
        setLoadError(false);
        setNotFound(false);
        try {
            const [profileData, dashboardData] = await Promise.all([
                apiFetch<PartnerProfile>(`/partners/${params.id}`),
                apiFetch<PartnerDashboard>(`/partners/${params.id}/dashboard`),
            ]);
            setProfile(profileData);
            setDashboard(dashboardData);
        } catch (error: any) {
            if (error?.status === 404) setNotFound(true);
            else setLoadError(true);
        } finally {
            setLoading(false);
        }
    }, [params.id]);

    useEffect(() => {
        fetchAll();
    }, [fetchAll]);

    if (loading) {
        return (
            <div className="@container/partner min-w-0">
                <Skeleton className="mb-4 h-8 w-64" />
                <Skeleton className="h-64 w-full rounded-2xl" />
            </div>
        );
    }

    if (loadError) return <ErrorState description="Partner dashboard could not be loaded." onRetry={fetchAll} />;

    if (notFound || !profile) {
        return (
            <div className="min-w-0">
                <PageHeader title="Partner not found" backHref="/dashboard/settings/access/partners" backLabel="Partners" />
                <p className="text-sm text-muted-foreground">This partner was removed, or the link is wrong.</p>
            </div>
        );
    }

    return (
        <div className="@container/partner min-w-0">
            <PageHeader
                title={profile.legalBusinessName}
                description={[profile.user?.name, profile.user?.email].filter(Boolean).join(" · ")}
                meta={<StatusBadge tone={profile.status === "ACTIVE" ? "success" : "neutral"} label={plainStatus(profile.status)} />}
                backHref="/dashboard/settings/access/partners"
                backLabel="Partners"
            />

            {dashboard ? (
                <div className="mb-4 grid grid-cols-1 gap-3 @min-[750px]/partner:grid-cols-3">
                    <StatCard title="Total commission earned" value={formatCurrency(dashboard.totals.totalEarned)} icon={<DollarSign />} />
                    <StatCard title="Total paid out" value={formatCurrency(dashboard.totals.totalPaid)} icon={<Wallet />} />
                    <StatCard title="Pending payouts" value={dashboard.totals.pendingPayouts} icon={<Clock3 />} />
                </div>
            ) : null}

            <div className="grid gap-4 @min-[1000px]/partner:grid-cols-2">
                <Card className="min-w-0">
                    <CardContent className="min-w-0 p-4">
                        <h2 className="mb-2 text-sm font-semibold">Recent commission ledger</h2>
                        {!dashboard?.recentLedgerEntries.length ? (
                            <p className="text-sm text-muted-foreground">No commission ledger entries yet.</p>
                        ) : (
                            <Table exportName="Partner commissions">
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Type</TableHead>
                                        <TableHead>Amount</TableHead>
                                        <TableHead>Date</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {dashboard.recentLedgerEntries.map((entry) => (
                                        <TableRow key={entry.id}>
                                            <TableCell className="text-xs">{plainStatus(entry.entryType)}</TableCell>
                                            <TableCell>{formatCurrency(entry.commissionAmount)}</TableCell>
                                            <TableCell className="text-xs text-muted-foreground">{formatWorkspaceDate(entry.createdAt)}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        )}
                    </CardContent>
                </Card>

                <Card className="min-w-0">
                    <CardContent className="min-w-0 p-4">
                        <h2 className="mb-2 text-sm font-semibold">Recent payouts</h2>
                        {!dashboard?.recentPayouts.length ? (
                            <p className="text-sm text-muted-foreground">No payouts yet.</p>
                        ) : (
                            <Table exportName="Partner payouts">
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Status</TableHead>
                                        <TableHead>Amount</TableHead>
                                        <TableHead>Date</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {dashboard.recentPayouts.map((payout) => (
                                        <TableRow key={payout.id}>
                                            <TableCell><Badge variant="outline" className="text-xs">{plainStatus(payout.status)}</Badge></TableCell>
                                            <TableCell>{formatCurrency(payout.totalCommissionAmount)}</TableCell>
                                            <TableCell className="text-xs text-muted-foreground">{formatWorkspaceDate(payout.createdAt)}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        )}
                    </CardContent>
                </Card>
            </div>
        </div>
    );
}
