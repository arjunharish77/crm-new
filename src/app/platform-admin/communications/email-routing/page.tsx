"use client";

import { PageHeader } from "@/components/layout/page-header";
import { PlatformEmailRoutingConsole } from "@/components/communications/routing/platform-email-routing-console";
import { useAuth } from "@/providers/auth-provider";
import { ErrorState } from "@/components/common/error-state";

// Platform admin › Email routing (Communications P2 WP-N): each workspace's move from its own email
// connector to Unnatify email (Q14). Super Admin only (layout guard + every API route checks again).
export default function PlatformEmailRoutingPage() {
    const { user } = useAuth();
    if (!user?.isPlatformAdmin) return <ErrorState kind="permission" title="Only Super Admins can see this page" />;
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Email routing" description="Move each workspace's email from its own connector to Unnatify email, with a canary and a 14-day rollback." />
            <PlatformEmailRoutingConsole />
        </div>
    );
}
