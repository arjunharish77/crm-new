"use client";

import { PageHeader } from "@/components/layout/page-header";
import { BlockedNumbers } from "@/components/communications/blocked-numbers";
import { SettingsSections } from "@/components/layout/settings-sections";
import { ChannelProviders, ChannelTemplates, useChannelMessaging } from "../../integrations/section-messaging";

// Settings › Messaging & AI › SMS (owner, 24 Dec 2026): the provider a workspace connects to send SMS,
// and its plain-text templates. Both were part of Settings › Integrations › "Email, SMS & WhatsApp".
// No gate, like that screen.
export default function SmsSettingsPage() {
    const m = useChannelMessaging();
    return (
        <div className="min-w-0">
            <PageHeader title="SMS" description="The provider that sends your SMS, and the messages it sends." />
            <SettingsSections label="SMS settings" sections={[
                { id: "provider", label: "Provider", content: <ChannelProviders channel="SMS" m={m} description="Sends SMS campaigns, journey messages and automation messages through a provider you connect yourself." /> },
                { id: "templates", label: "Templates", content: <ChannelTemplates channel="SMS" m={m} title="Templates" description="Plain-text messages for campaigns, journeys and automations." /> },
                { id: "blocked", label: "Blocked numbers", content: <BlockedNumbers channel="SMS" /> },
            ]} />
        </div>
    );
}
