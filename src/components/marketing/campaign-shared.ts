import { Mail, MessageSquareText, Send } from "lucide-react";

// Shared by the message campaign pages and the Journeys & costs page.
export type Channel = "EMAIL" | "WHATSAPP" | "SMS";
export type AudienceType = "LEAD_LIST" | "SAVED_VIEW" | "MANUAL";

export type Campaign = {
    id: string;
    name: string;
    description?: string | null;
    channel: Channel;
    campaignType: "BROADCAST" | "DRIP";
    status: string;
    audienceType: AudienceType;
    audienceConfig: Record<string, any>;
    subject?: string | null;
    body: string;
    templateId?: string | null;
    providerConfigId?: string | null;
    senderIdentityId?: string | null;
    throttlePerMinute?: number;
    quietHours?: Record<string, any>;
    updatedAt?: string;
    stats?: Record<string, number>;
    launchState?: { startedAt?: string; done?: boolean; keptPausedAfterSuspension?: boolean; suspendedDays?: number | null } | null;
};

export const CHANNELS: { value: Channel; label: string; icon: typeof Mail }[] = [
    { value: "EMAIL", label: "Email", icon: Mail },
    { value: "WHATSAPP", label: "WhatsApp", icon: MessageSquareText },
    { value: "SMS", label: "SMS", icon: Send },
];

export const emptyCampaign = {
    name: "",
    description: "",
    channel: "EMAIL" as Channel,
    campaignType: "BROADCAST" as const,
    audienceType: "LEAD_LIST" as AudienceType,
    audienceConfig: {},
    subject: "",
    body: "Hi {{name}},\n\nHere is an update from our admissions team.",
    throttlePerMinute: 60,
    quietHours: { enabled: true, start: "21:00", end: "09:00" },
};
