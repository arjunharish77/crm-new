"use client";

import { PageHeader } from "@/components/layout/page-header";
import { PlatformGatesConsole } from "@/components/communications/gates/platform-gates-console";
import { useAuth } from "@/providers/auth-provider";
import { ErrorState } from "@/components/common/error-state";
import { EmailOnboardingPanel } from "@/components/communications/platform/platform-email-onboarding-panel";

// Platform admin › Communications controls (Communications P2 WP-A): the emergency stop for all
// tenant communications and each workspace's Communications features. Super Admin only (layout
// guard + every API route checks again).
export default function PlatformCommunicationControlsPage() {
    const { user } = useAuth();
    if (!user?.isPlatformAdmin) return <ErrorState kind="permission" title="Only Super Admins can see this page" />;
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Communications controls" description="Stop all workspace communications in an emergency, and switch Communications features on or off per workspace." />
            <PlatformGatesConsole />
            {/* PA-08 (21 Dec 2026): the four onboarding steps per workspace, with links. */}
            <EmailOnboardingPanel />
        </div>
    );
}
