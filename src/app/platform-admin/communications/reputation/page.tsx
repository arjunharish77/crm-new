"use client";

import { PageHeader } from "@/components/layout/page-header";
import { PlatformReputationConsole } from "@/components/communications/reputation/platform-reputation-console";
import { useAuth } from "@/providers/auth-provider";
import { ErrorState } from "@/components/common/error-state";

// Platform admin › Email reputation (Communications P3 WP-3K): bounce and complaint rates per
// workspace, domain and sender, sending states, warm-up caps and remediation. Super Admin only
// (layout guard + every API route checks again).
export default function PlatformEmailReputationPage() {
    const { user } = useAuth();
    if (!user?.isPlatformAdmin) return <ErrorState kind="permission" title="Only Super Admins can see this page" />;
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Email reputation" description="Bounce and complaint rates, sending states and warm-up caps for every workspace on the shared email account. Only a platform admin can restore a paused workspace." />
            <PlatformReputationConsole />
        </div>
    );
}
