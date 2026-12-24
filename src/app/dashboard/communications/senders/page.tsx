"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/providers/auth-provider";
import { PageHeader } from "@/components/layout/page-header";
import { EmailSendersPanel } from "@/components/communications/senders/email-senders-panel";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { emailSettingsHref } from "@/components/communications/email-settings-links";

// Communications › Email senders (Communications P2 WP-G; owner decision Q7). Since 24 Dec 2026 this page
// is for people who aren't workspace admins: the senders they may use and their own personal sender.
// Admins manage senders in Settings › Messaging & AI › Email, Senders tab, and are sent on to it (Settings
// is for admins only, so this can't be a plain redirect).
export default function EmailSendersPage() {
    const { user } = useAuth();
    const router = useRouter();
    const isAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
    useEffect(() => { if (isAdmin) router.replace(emailSettingsHref("senders")); }, [isAdmin, router]);
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Email senders" description="The names and addresses you can send email from." />
            {isAdmin ? <FormSkeleton rows={3} label="Opening the Senders tab" /> : <EmailSendersPanel />}
        </div>
    );
}
