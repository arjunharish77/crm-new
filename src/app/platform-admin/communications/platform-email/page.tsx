"use client";

import { PageHeader } from "@/components/layout/page-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PlatformEmailConsole } from "@/components/communications/platform-email-console";
import { useAuth } from "@/providers/auth-provider";
import { ErrorState } from "@/components/common/error-state";

// Platform admin › Platform email (Communications P1-4.7): the sign-in/security email route and
// its SES canary, what was sent, provider events left for review, and platform suppressions.
// Super Admin only (layout guard + every API route checks again).
export default function PlatformCommunicationsPage() {
    const { user } = useAuth();
    if (!user?.isPlatformAdmin) return <ErrorState kind="permission" title="Only Super Admins can see this page" />;
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Platform email" description="Sign-in and security emails: which route sends them, the SES canary, delivery and suppressions." />
            <Tabs defaultValue="route" className="min-w-0">
                <TabsList>
                    <TabsTrigger value="route">Route & canary</TabsTrigger>
                    <TabsTrigger value="messages">Messages</TabsTrigger>
                    <TabsTrigger value="quarantine">Quarantined events</TabsTrigger>
                    <TabsTrigger value="suppressions">Suppressions</TabsTrigger>
                </TabsList>
                <TabsContent value="route" className="pt-2"><PlatformEmailConsole.RouteAndCanary /></TabsContent>
                <TabsContent value="messages" className="pt-2"><PlatformEmailConsole.Messages /></TabsContent>
                <TabsContent value="quarantine" className="pt-2"><PlatformEmailConsole.Quarantine /></TabsContent>
                <TabsContent value="suppressions" className="pt-2"><PlatformEmailConsole.Suppressions /></TabsContent>
            </Tabs>
        </div>
    );
}
