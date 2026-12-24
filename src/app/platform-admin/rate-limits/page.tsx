"use client";

import { PageHeader } from "@/components/layout/page-header";
import { useEffect, useState } from "react";
import { AlertTriangle, Info, Shield } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ErrorState } from "@/components/common/error-state";
import { Section } from "@/components/common/section";
import { StatCard } from "@/components/dashboard/stat-card";
import { useAuth } from "@/providers/auth-provider";
import { toast } from "sonner";
import { formatCount } from "@/lib/display/format";
import { rateLimitLabel } from "@/lib/display/labels";

// F23 fix (WP11): this page previously called an API route that didn't exist at all
// (/api/platform-admin/rate-limits/stats), silently falling back to 0 for every figure --
// indistinguishable from "genuinely zero violations." The route now exists and returns real
// data, but there is no PERSISTENT rate-limit violation log in this app (the underlying Redis
// counters are intentionally ephemeral, ~10-minute windows) -- so this shows a live snapshot of
// currently-active violations, explicitly labeled as such, rather than fabricating an "all
// time"/"last 24h" history this system doesn't actually track.
interface RateLimitSnapshot {
    live: boolean;
    scanned: boolean;
    totalActive: number;
    byTenant: { tenantId: string; tenantName: string; violationCount: number }[];
    byCategory: { category: string; violationCount: number }[];
}

export default function RateLimitsPage() {
    const [stats, setStats] = useState<RateLimitSnapshot | null>(null);
    const [loading, setLoading] = useState(true);
    const [unavailable, setUnavailable] = useState(false);
    const { isAuthenticated, user } = useAuth();

    useEffect(() => {
        if (isAuthenticated) {
            fetchStats();
        }
    }, [isAuthenticated]);

    const fetchStats = async () => {
        setLoading(true);
        try {
            const res = await fetch(`/api/platform-admin/rate-limits/stats`);

            if (res.ok) {
                const data = await res.json();
                setStats(data);
                setUnavailable(!data.scanned);
            } else {
                setUnavailable(true);
                toast.error("The rate limits couldn't be loaded");
            }
        } catch (error) {
            setUnavailable(true);
            toast.error("The rate limits couldn't be loaded");
        } finally {
            setLoading(false);
        }
    };

    if (!user?.isPlatformAdmin) return <ErrorState kind="permission" title="Only Super Admins can see this page" />;

    const empty = <p className="text-sm text-muted-foreground">{unavailable ? "Not available right now." : "Nobody is over a limit right now."}</p>;

    return (
        <div className="min-w-0">
            <PageHeader title="Rate limits" description="Requests turned away for going over the limits, by workspace and by kind of limit. About the last 10 minutes; older figures aren't kept." />
            {loading ? <p role="status" className="text-sm text-muted-foreground">Loading…</p> : (
                <div className="space-y-3">
                    {unavailable && (
                        <Alert>
                            <Info className="text-status-warning-foreground" />
                            <AlertDescription>
                                These figures can&apos;t be read right now, because Redis isn&apos;t answering or isn&apos;t set up here.
                                That doesn&apos;t mean nobody is over a limit. The limits themselves keep working.
                            </AlertDescription>
                        </Alert>
                    )}

                    <div className="grid gap-3 sm:grid-cols-2">
                        <StatCard title="Over a limit now, in all workspaces" value={unavailable ? "—" : formatCount(stats?.totalActive ?? 0)} icon={<Shield />} />
                        <StatCard title="Workspaces over a limit now" value={unavailable ? "—" : formatCount(stats?.byTenant.length ?? 0)} icon={<AlertTriangle />} />
                    </div>

                    <div className="grid gap-x-6 lg:grid-cols-2">
                        <Section title="Workspaces over a limit now" description="Requests turned away in the last 10 minutes." className="border-b-0">
                            {stats?.byTenant && stats.byTenant.length > 0 ? (
                                <ul className="divide-y rounded-lg border bg-card text-sm">
                                    {stats.byTenant.map((tenant) => (
                                        <li key={tenant.tenantId} className="flex min-w-0 items-center justify-between gap-3 px-3 py-1.5">
                                            <span className="min-w-0 break-words font-medium">{tenant.tenantName}</span>
                                            <span className="shrink-0 font-semibold tabular-nums">{formatCount(tenant.violationCount)}</span>
                                        </li>
                                    ))}
                                </ul>
                            ) : empty}
                        </Section>

                        <Section title="By kind of limit" description="Which limit was reached, and how many requests it turned away." className="border-b-0 lg:pt-0">
                            {stats?.byCategory && stats.byCategory.length > 0 ? (
                                <ul className="divide-y rounded-lg border bg-card text-sm">
                                    {stats.byCategory.map((row) => (
                                        <li key={row.category} className="flex min-w-0 items-center justify-between gap-3 px-3 py-1.5">
                                            <span className="min-w-0 break-words font-medium">{rateLimitLabel(row.category)}</span>
                                            <span className="shrink-0 font-semibold tabular-nums">{formatCount(row.violationCount)}</span>
                                        </li>
                                    ))}
                                </ul>
                            ) : empty}
                        </Section>
                    </div>
                </div>
            )}
        </div>
    );
}
