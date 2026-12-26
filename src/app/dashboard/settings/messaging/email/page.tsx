"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { ErrorState } from "@/components/common/error-state";
import { Section } from "@/components/common/section";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { EmailSetupPanel } from "@/components/communications/setup/email-setup-panel";
import { EmailDomainsPanel } from "@/components/communications/domains/email-domains-panel";
import { EmailSendersPanel } from "@/components/communications/senders/email-senders-panel";
import { EmailRoutingPanel } from "@/components/communications/routing/email-routing-panel";
import { ApprovalPoliciesManager } from "@/components/communications/approvals/approval-policies";
import { EmailPreferencesPanel } from "@/components/communications/preferences/email-preferences-panel";
import { SuppressionListPanel } from "@/components/communications/preferences/suppression-list-panel";
import { EmailCreditsPanel } from "@/components/communications/credits/email-credits-panel";
import { EmailAlertsPanel } from "@/components/communications/alerts/email-alerts-panel";
import type { EmailSettingsTab } from "@/components/communications/email-settings-links";
import { ChannelMessagingPanel } from "../../integrations/section-messaging";
import { TemplateApprovalSetting } from "../../integrations/template-approval-card";
import { useEmailDomainsSwitch, useModuleTabShown } from "../gates";
import { PartOff } from "../part-off";

// Settings › Messaging & AI › Email (owner, 24 Dec 2026): every email setting on one page, one tab each
// (?section=). These were ten separate entries: Email setup, domains and senders under Communications,
// routing, campaign approvals, preferences (with the suppression list as a tab inside it), credits and
// alerts in Settings, and the older email provider under Integrations. Their addresses redirect to the
// right tab (src/lib/legacy-routes.ts). Each tab keeps the gate its page had; one that is off stays in
// its place and says how to get it (part-off.tsx; owner, 25 Dec 2026):
//   - Domains, Senders, Routing: the Email domains switch a Super Admin turns on for the workspace;
//   - Credits, Alerts: the module COMMUNICATIONS_EMAIL;
//   - campaign approval rules (in Approvals): the module COMMUNICATIONS_EMAIL_CAMPAIGNS.
// Setup, Approvals (the template switch), Preferences, Suppression list and Own mail server need nothing.
export default function EmailSettingsPage() {
    const domains = useEmailDomainsSwitch();
    const emailOn = useModuleTabShown("COMMUNICATIONS_EMAIL");
    const campaignsOn = useModuleTabShown("COMMUNICATIONS_EMAIL_CAMPAIGNS");
    // How often each tab has been opened. A tab stays mounted once it has been opened (its unsaved
    // input is kept), so Domains, Senders and Routing, which each show what another of them changes,
    // read again when their tab is opened again (their `activation`). A hidden tab asks nothing.
    const [opens, setOpens] = useState<Partial<Record<EmailSettingsTab, number>>>({});
    const tabOpened = useCallback((tab: string) => setOpens((current) => ({ ...current, [tab]: (current[tab as EmailSettingsTab] ?? 0) + 1 })), []);

    // The Email domains answer comes a moment after the page opens; only the three tabs it decides wait for it.
    const withDomains = (content: React.ReactNode, title: string, description: string) =>
        domains.state === "loading" ? <FormSkeleton rows={3} />
            : domains.state === "failed" ? <ErrorState title="Couldn't check your email domains" onRetry={domains.retry} />
                : domains.state === "on" ? content : <PartOff title={title} description={description} superAdminHref="/platform-admin/communications/domains" />;
    const withEmail = (content: React.ReactNode, title: string, description: string) => emailOn ? content : <PartOff title={title} description={description} />;

    const tabs: Array<{ id: EmailSettingsTab; label: string; content: React.ReactNode }> = [
        { id: "setup", label: "Setup", content: <EmailSetupPanel /> },
        { id: "domains", label: "Domains", content: withDomains(<EmailDomainsPanel activation={opens.domains ?? 0} />, "Send from your own domain", "Verify your organisation's domain, so email comes from your own address and reaches inboxes.") },
        { id: "senders", label: "Senders", content: withDomains(<EmailSendersPanel activation={opens.senders ?? 0} />, "The addresses your email comes from", "Shared addresses such as admissions@, personal ones, who can use each, and where replies go.") },
        { id: "routing", label: "Routing", content: withDomains(<EmailRoutingPanel activation={opens.routing ?? 0} />, "Rules that pick the sender", "Choose the sending address by record, owner, team or campaign when nobody picks one.") },
        { id: "approvals", label: "Approvals", content: (
            <div className="min-w-0">
                <Section title="Templates" layout="split" description="For every email, SMS and WhatsApp template. Each template's review status is shown where the template is edited.">
                    <TemplateApprovalSetting />
                </Section>
                {campaignsOn ? (
                    <Section title="Email campaigns" layout="stacked" description="Rules that send some email campaigns for review before they can be scheduled or sent. Anyone can still ask for a review when submitting."
                        actions={<Link href="/dashboard/approvals?type=CAMPAIGN" className="text-sm underline underline-offset-2">Waiting for approval</Link>}>
                        <ApprovalPoliciesManager />
                    </Section>
                ) : (
                    <Section title="Email campaigns" layout="stacked">
                        <PartOff title="Rules for email campaigns" description="Send some email campaigns for review before they can be scheduled or sent." />
                    </Section>
                )}
            </div>
        ) },
        { id: "preferences", label: "Preferences", content: <EmailPreferencesPanel /> },
        { id: "suppressions", label: "Suppression list", content: <SuppressionListPanel /> },
        { id: "credits", label: "Credits", content: withEmail(<EmailCreditsPanel />, "Email credits", "How many emails you can still send this month, prepaid packs and recent use.") },
        { id: "alerts", label: "Alerts", content: withEmail(<EmailAlertsPanel />, "Email alerts", "Who is told about bounces, spam reports, low credits and domain problems.") },
        { id: "own-server", label: "Own mail server", content: (
            <ChannelMessagingPanel
                channel="EMAIL"
                providerTitle="Your mail server"
                providerDescription="Sends this workspace's email from your own mail server until the workspace moves to Unnatify email (the Setup tab). After that it isn't used."
                templatesDescription="For automations, journeys and Marketing campaigns. Designed templates (blocks, rich text or HTML) are in Communications › Email templates."
            />
        ) },
    ];

    return (
        <div className="min-w-0">
            <PageHeader title="Email" description="Everything email needs: your sending domain, senders, rules, credits and alerts." />
            <SettingsSections label="Email settings" onValueChange={tabOpened} sections={tabs} />
        </div>
    );
}
