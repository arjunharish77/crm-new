// Where each channel's own provider and plain-text templates are set up since 24 Dec 2026 (one page per
// channel in Settings › Messaging & AI). Until then both were on one screen, Settings › Integrations ›
// "Email, SMS & WhatsApp" (…/integrations?section=messaging), which now only lists these pages.
// Links that used to point at that screen read the channel's page from here.

const MESSAGING = "/dashboard/settings/messaging";

export type MessagingChannel = "EMAIL" | "WHATSAPP" | "SMS";

export const CHANNEL_PAGES: Record<MessagingChannel, { name: string; provider: string; templates: string }> = {
    EMAIL: { name: "Email", provider: `${MESSAGING}/email?section=own-server`, templates: `${MESSAGING}/email?section=own-server` },
    WHATSAPP: { name: "WhatsApp", provider: `${MESSAGING}/whatsapp?section=campaigns`, templates: `${MESSAGING}/whatsapp?section=campaigns` },
    SMS: { name: "SMS", provider: `${MESSAGING}/sms?section=provider`, templates: `${MESSAGING}/sms?section=templates` },
};

/** The old screen: still the answer when the channel isn't known. */
export const MESSAGING_MOVED_HREF = "/dashboard/settings/integrations?section=messaging";

function channelOf(text: string | null | undefined): MessagingChannel | null {
    const word = String(text ?? "").trim().split(/[\s_]+/).pop()?.toUpperCase() ?? "";
    return word === "EMAIL" || word === "WHATSAPP" || word === "SMS" ? word : null;
}

/** A connection-health check's key ("channel_email", "channel_whatsapp", "channel_sms") to its provider page. */
export function channelProviderHref(checkKey: string): string {
    const channel = checkKey.startsWith("channel_") ? channelOf(checkKey) : null;
    return channel ? CHANNEL_PAGES[channel].provider : MESSAGING_MOVED_HREF;
}

/**
 * Where a message template waiting for approval is reviewed. The approval inbox names the channel as
 * the first word of the item's summary ("SMS message template awaiting approval").
 */
export function templateReviewHref(summary: string | null | undefined): string {
    const channel = channelOf(String(summary ?? "").trim().split(/\s+/)[0]);
    return channel ? CHANNEL_PAGES[channel].templates : MESSAGING_MOVED_HREF;
}
