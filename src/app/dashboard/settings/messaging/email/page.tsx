"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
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
import { useEmailDomainsTabShown, useModuleTabShown } from "../gates";

// Settings › Messaging & AI › Email (owner, 24 Dec 2026): every email setting on one page, one tab each
// (?section=). These were ten separate entries: Email setup, domains and senders under Communications,
// routing, campaign approvals, preferences (with the suppression list as a tab inside it), credits and
// alerts in Settings, and the older email provider under Integrations. Their addresses redirect to the
// right tab (src/lib/legacy-routes.ts). Each tab keeps the gate its page had:
//   - Domains, Senders, Routing: the Email domains switch a Super Admin turns on for the workspace;
//   - Credits, Alerts: the module COMMUNICATIONS_EMAIL;
//   - campaign approval rules (in Approvals): the module COMMUNICATIONS_EMAIL_CAMPAIGNS.
// Setup, Approvals (the template switch), Preferences, Suppression list and Own mail server are always there.
export default function EmailSettingsPage() {
    const domainsOn = useEmailDomainsTabShown();
    const emailOn = useModuleTabShown("COMMUNICATIONS_EMAIL");
    const campaignsOn = useModuleTabShown("COMMUNICATIONS_EMAIL_CAMPAIGNS");
    // How often each tab has been opened. A tab stays mounted once it has been opened (its unsaved
    // input is kept), so Domains, Senders and Routing, which each show what another of them changes,
    // read again when their tab is opened again (their `activation`). A hidden tab asks nothing.
    const [opens, setOpens] = useState<Partial<Record<EmailSettingsTab, number>>>({});
    const tabOpened = useCallback((tab: string) => setOpens((current) => ({ ...current, [tab]: (current[tab as EmailSettingsTab] ?? 0) + 1 })), []);

    const tabs: Array<{ id: EmailSettingsTab; label: string; shown: boolean; content: React.ReactNode }> = [
        { id: "setup", label: "Setup", shown: true, content: <EmailSetupPanel /> },
        { id: "domains", label: "Domains", shown: !!domainsOn, content: <EmailDomainsPanel activation={opens.domains ?? 0} /> },
        { id: "senders", label: "Senders", shown: !!domainsOn, content: <EmailSendersPanel activation={opens.senders ?? 0} /> },
        { id: "routing", label: "Routing", shown: !!domainsOn, content: <EmailRoutingPanel activation={opens.routing ?? 0} /> },
        { id: "approvals", label: "Approvals", shown: true, content: (
            <div className="min-w-0">
                <Section title="Templates" layout="split" description="For every email, SMS and WhatsApp template. Each template's review status is shown where the template is edited.">
                    <TemplateApprovalSetting />
                </Section>
                {campaignsOn ? (
                    <Section title="Email campaigns" layout="stacked" description="Rules that send some email campaigns for review before they can be scheduled or sent. Anyone can still ask for a review when submitting."
                        actions={<Link href="/dashboard/approvals?type=CAMPAIGN" className="text-sm underline underline-offset-2">Waiting for approval</Link>}>
                        <ApprovalPoliciesManager />
                    </Section>
                ) : null}
            </div>
        ) },
        { id: "preferences", label: "Preferences", shown: true, content: <EmailPreferencesPanel /> },
        { id: "suppressions", label: "Suppression list", shown: true, content: <SuppressionListPanel /> },
        { id: "credits", label: "Credits", shown: emailOn, content: <EmailCreditsPanel /> },
        { id: "alerts", label: "Alerts", shown: emailOn, content: <EmailAlertsPanel /> },
        { id: "own-server", label: "Own mail server", shown: true, content: (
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
            {/* The tabs behind the Email domains switch are known a moment after the page opens. */}
            {domainsOn === null ? <FormSkeleton rows={3} /> : <SettingsSections label="Email settings" onValueChange={tabOpened} sections={tabs.filter((tab) => tab.shown)} />}
        </div>
    );
}
