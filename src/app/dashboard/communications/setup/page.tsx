"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/providers/auth-provider";
import { EmailSetupChecklist, type EmailSetupView } from "@/components/communications/setup/email-setup-checklist";
import { Section } from "@/components/common/section";
import Link from "next/link";

// P3 WP-3O: the workspace email settings that stay in Settings › Messaging & AI, linked from here so the
// checklist, the Communications pages and Settings all lead to the same place.
const EMAIL_SETTINGS = [
    { href: "/dashboard/settings/messaging/email-preferences", title: "Email preferences", description: "Postal address for marketing email, the unsubscribe page and suppressed addresses (Do not Email is set on each lead)." },
    { href: "/dashboard/settings/messaging/email-alerts", title: "Email alerts", description: "Who is told about bounces, failures and spam reports, and the low-credit warning." },
    { href: "/dashboard/settings/messaging/email-credits", title: "Email credits", description: "Credits left and recent use (read only)." },
    { href: "/dashboard/settings/messaging/email-approvals", title: "Email campaign approvals", description: "Rules that send some campaigns for review (off by default)." },
    { href: "/dashboard/settings/messaging/email-routing", title: "Email routing", description: "Rules that choose the sender when none is picked." },
] as const;

// Communications › Email setup (Communications P2 WP-M; moved from Settings › Messaging by P3 WP-3O, the old
// address redirects and Settings still links here): what this workspace needs before it can
// send email through Unnatify, and who fixes each item. Tenant Admins only (the API checks again).
export default function EmailSetupPage() {
    const { user } = useAuth();
    const isAdmin = Boolean(user?.isTenantAdmin || user?.isPlatformAdmin);
    const [view, setView] = useState<EmailSetupView | null>(null);
    const [failed, setFailed] = useState(false);
    const load = useCallback(async () => {
        setFailed(false);
        try {
            setView(await apiFetch<EmailSetupView>("/communications/email-setup"));
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { if (isAdmin) void load(); }, [isAdmin, load]);

    return (
        <div className="min-w-0 space-y-4">
            <PageHeader
                title="Email setup"
                description="What this workspace needs before it can send email through Unnatify. Items marked for you link to the page where you fix them; Unnatify handles the rest."
                actions={isAdmin ? <Button variant="outline" size="sm" onClick={() => void load()}>Check again</Button> : undefined}
            />
            {!isAdmin ? <ErrorState kind="permission" title="Only workspace admins can see the email setup" /> : failed ? <ErrorState title="The email setup couldn't be loaded" onRetry={load} /> : !view ? (
                <div className="flex justify-center py-12"><Loader2 className="size-6 animate-spin text-muted-foreground" aria-label="Loading" /></div>
            ) : <EmailSetupChecklist view={view} />}
            {isAdmin ? (
                <Section title="Email settings" layout="split" description="Workspace email settings in Settings › Messaging & AI.">
                    <ul className="divide-y rounded-xl border bg-card">
                        {EMAIL_SETTINGS.map((item) => (
                            <li key={item.href} className="p-3">
                                <Link href={item.href} className="text-sm font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{item.title}</Link>
                                <p className="text-xs text-muted-foreground">{item.description}</p>
                            </li>
                        ))}
                    </ul>
                </Section>
            ) : null}
        </div>
    );
}
