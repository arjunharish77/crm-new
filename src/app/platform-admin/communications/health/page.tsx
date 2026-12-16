"use client";

import { PageHeader } from "@/components/layout/page-header";
import { PlatformHealthConsole } from "@/components/communications/health/platform-health-console";
import { useAuth } from "@/providers/auth-provider";
import { ErrorState } from "@/components/common/error-state";

// Platform admin › Email health (Communications P2 WP-M): service heartbeats, queue ages, SES quota
// headroom, quarantine, stuck outcomes and each workspace's route and reputation. Read only; it links
// the existing consoles for every action. Super Admin only (layout guard + the API checks again).
export default function PlatformEmailHealthPage() {
    const { user } = useAuth();
    if (!user?.isPlatformAdmin) return <ErrorState kind="permission" title="Only Super Admins can see this page" />;
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Email health" description="Is Communications email working: the service, queues, the shared SES quota, stuck messages and each workspace's route and reputation." />
            <PlatformHealthConsole />
        </div>
    );
}
