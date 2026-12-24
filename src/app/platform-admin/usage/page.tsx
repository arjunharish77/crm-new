"use client";

import { PageHeader } from "@/components/layout/page-header";
import { useEffect, useState } from "react";
import { Activity, Ban, Building, CircleCheck, CircleX, Clock, Database, FlaskConical, Info, Target, Users, Zap } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ErrorState } from "@/components/common/error-state";
import { Section } from "@/components/common/section";
import { StatCard } from "@/components/dashboard/stat-card";
import { useAuth } from "@/providers/auth-provider";
import { toast } from "sonner";
import { formatCount } from "@/lib/display/format";
import { countOf } from "@/lib/display/labels";

interface UsageOverview {
    tenants: {
        total: number;
        active: number;
        suspended: number;
        trial: number;
    };
    users: {
        total: number;
        byTenant: { tenantId: string; count: number }[];
    };
    data: {
        leads: number;
        opportunities: number;
        activities: number;
    };
}

interface AutomationStats {
    totalRules: number;
    executions: {
        total: number;
        success: number;
        failed: number;
        last24h: number;
    };
    topRules: {
        ruleId: string;
        ruleName: string;
        executionCount: number;
    }[];
}

export default function UsagePage() {
    const [usage, setUsage] = useState<UsageOverview | null>(null);
    const [automation, setAutomation] = useState<AutomationStats | null>(null);
    const [loading, setLoading] = useState(true);
    // F23 fix (WP11): this page previously called two API routes that didn't exist at all,
    // silently falling back to 0 for every figure on a failed fetch -- indistinguishable from a
    // real zero. Both routes now exist and return real platform-wide data; this flag only
    // covers a genuine failure (network/auth/transient error) going forward.
    const [unavailable, setUnavailable] = useState(false);
    const { isAuthenticated, user } = useAuth();

    useEffect(() => {
        if (isAuthenticated) {
            fetchData();
        }
    }, [isAuthenticated]);

    const fetchData = async () => {
        setLoading(true);
        try {
            // F06 fix (WP05): session auth is now an HttpOnly cookie the browser attaches
            // automatically for these same-origin requests -- no Authorization header to build.
            const [usageRes, automationRes] = await Promise.all([
                fetch(`/api/platform-admin/usage/overview`),
                fetch(`/api/platform-admin/automation/stats`),
            ]);

            if (usageRes.ok && automationRes.ok) {
                const [usageData, automationData] = await Promise.all([
                    usageRes.json(),
                    automationRes.json(),
                ]);
                setUsage(usageData);
                setAutomation(automationData);
                setUnavailable(false);
            } else {
                setUnavailable(true);
                toast.error("The usage figures couldn't be loaded");
            }
        } catch (error) {
            setUnavailable(true);
            toast.error("The usage figures couldn't be loaded");
        } finally {
            setLoading(false);
        }
    };

    if (!user?.isPlatformAdmin) return <ErrorState kind="permission" title="Only Super Admins can see this page" />;

    const successRate = automation?.executions.total
        ? ((automation.executions.success / automation.executions.total) * 100).toFixed(1)
        : "0";
    const topRules = automation?.topRules?.slice(0, 5) ?? [];

    return (
        <div className="@container/usage min-w-0">
            <PageHeader title="Usage" description="Workspaces, records and automation runs across every workspace." />
            {loading ? <p role="status" className="text-sm text-muted-foreground">Loading…</p> : (
                <div className="space-y-3">
                    {unavailable && (
                        <Alert>
                            <Info className="text-status-warning-foreground" />
                            <AlertDescription>The usage figures couldn&apos;t be loaded, so the ones below may be old or missing. Reload the page to try again.</AlertDescription>
                        </Alert>
                    )}

                    <div className="grid gap-3 @min-[550px]/usage:grid-cols-2 @min-[1050px]/usage:grid-cols-4">
                        <StatCard title="Workspaces" value={formatCount(usage?.tenants.total || 0)} icon={<Building />} />
                        <StatCard title="Active workspaces" value={formatCount(usage?.tenants.active || 0)} icon={<CircleCheck />} />
                        <StatCard title="Workspaces on trial" value={formatCount(usage?.tenants.trial || 0)} icon={<FlaskConical />} />
                        <StatCard title="Suspended workspaces" value={formatCount(usage?.tenants.suspended || 0)} icon={<Ban />} />
                        <StatCard title="Users" value={formatCount(usage?.users.total || 0)} icon={<Users />} />
                        <StatCard title="Leads" value={formatCount(usage?.data.leads || 0)} icon={<Database />} />
                        <StatCard title="Opportunities" value={formatCount(usage?.data.opportunities || 0)} icon={<Target />} />
                        <StatCard title="Activities logged" value={formatCount(usage?.data.activities || 0)} icon={<Activity />} />
                    </div>

                    <Section title="Automations" description={`How often automations run, across all workspaces. ${formatCount(automation?.executions.success || 0)} of ${countOf(automation?.executions.total || 0, "run")} worked.`}>
                        <div className="grid gap-3 @min-[550px]/usage:grid-cols-2 @min-[1050px]/usage:grid-cols-4">
                            <StatCard title="Automation rules" value={formatCount(automation?.totalRules || 0)} icon={<Zap />} />
                            <StatCard title="Runs that worked" value={`${successRate}%`} icon={<CircleCheck />} />
                            <StatCard title="Failed runs" value={formatCount(automation?.executions.failed || 0)} icon={<CircleX />} />
                            <StatCard title="Runs in the last 24 hours" value={formatCount(automation?.executions.last24h || 0)} icon={<Clock />} />
                        </div>
                    </Section>

                    {topRules.length > 0 && (
                        <Section title="Busiest automation rules">
                            <ul className="divide-y rounded-lg border bg-card text-sm">
                                {topRules.map((rule) => (
                                    <li key={rule.ruleId} className="flex min-w-0 items-center justify-between gap-3 px-3 py-1.5">
                                        <span className="min-w-0 break-words font-medium">{rule.ruleName}</span>
                                        <span className="shrink-0 tabular-nums text-muted-foreground">{countOf(rule.executionCount, "run")}</span>
                                    </li>
                                ))}
                            </ul>
                        </Section>
                    )}
                </div>
            )}
        </div>
    );
}
