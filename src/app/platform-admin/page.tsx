"use client";

import { useCallback, useEffect, useState } from "react";
import { Activity, Building, CircleCheck, Users } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { StatCard } from "@/components/dashboard/stat-card";
import { apiFetch } from "@/lib/api";
import { formatCount } from "@/lib/display/format";
import { AttentionCard } from "./attention-card";

export default function PlatformAdminDashboard() {
    const [stats, setStats] = useState({
        totalTenants: 0,
        totalUsers: 0,
        activeTenants: 0,
        totalLeads: 0
    });
    const [loading, setLoading] = useState(true);

    const [loadError, setLoadError] = useState(false);
    const loadStats = useCallback(() => {
        setLoading(true); setLoadError(false);
        apiFetch('/platform-admin/tenants')
            .then((tenants: any[]) => {
                const totalTenants = tenants.length;
                const activeTenants = tenants.filter(t => t.status === 'ACTIVE').length;
                const totalUsers = tenants.reduce((acc, t) => acc + (t._count?.users || 0), 0);
                const totalLeads = tenants.reduce((acc, t) => acc + (t._count?.leads || 0), 0);

                setStats({ totalTenants, totalUsers, activeTenants, totalLeads });
            })
            .catch(() => setLoadError(true))
            .finally(() => setLoading(false));
    }, []);

    useEffect(() => { loadStats(); }, [loadStats]);

    return (
        <div className="@container/platform min-w-0">
            <PageHeader title="Overview" description="What needs a look, and the platform in numbers." />
            <div className="mb-4"><AttentionCard /></div>
            {loading ? <p role="status" className="text-sm text-muted-foreground">Loading…</p> : loadError ? (
                <ErrorState description="Platform overview could not be loaded." onRetry={loadStats} />
            ) : (
                <div className="grid gap-3 @min-[550px]/platform:grid-cols-2 @min-[1050px]/platform:grid-cols-4">
                    <StatCard title="Workspaces" value={formatCount(stats.totalTenants)} icon={<Building />} />
                    <StatCard title="Active workspaces" value={formatCount(stats.activeTenants)} icon={<CircleCheck />} />
                    <StatCard title="Users in all workspaces" value={formatCount(stats.totalUsers)} icon={<Users />} />
                    <StatCard title="Leads in all workspaces" value={formatCount(stats.totalLeads)} icon={<Activity />} />
                </div>
            )}
        </div>
    );
}
