import type { SenderCategory } from "@/lib/communication-senders/constants";

// Shapes returned by /api/communications/email-senders (src/lib/server/comm-senders.ts).
export type SenderPrincipal = { type: "ROLE" | "TEAM" | "USER" | "AUTOMATION"; id: string };

export type SenderView = {
    id: string;
    kind: "SHARED" | "PERSONAL";
    status: "ACTIVE" | "DISABLED" | "ARCHIVED";
    name: string;
    address: string;
    domainId: string;
    displayDomain: string | null;
    categories: SenderCategory[];
    replyToAddress: string | null;
    owner: { id: string; name: string | null } | null;
    permissions: SenderPrincipal[];
    defaultFor: SenderCategory[];
    blockedReason: string | null;
};

export type ReplyToView = { id: string; address: string; state: "PENDING" | "CONFIRMED" | "EXPIRED"; expiresAt: string | null; lastRequestedAt: string | null; confirmedAt: string | null };

export type SendersAdminView = {
    settings: { personalSendersEnabled: boolean; personalSenderCategories: SenderCategory[] };
    domains: Array<{ id: string; domain: string; displayDomain: string; state: string; blockedReason: string | null }>;
    shared: SenderView[];
    personal: SenderView[];
    defaults: Record<SenderCategory, string | null>;
    replyTo: ReplyToView[];
    principals: { roles: Array<{ id: string; name: string }>; teams: Array<{ id: string; name: string }>; users: Array<{ id: string; name: string; email: string }> };
    limits: { shared: number; replyTo: number };
};

export type AvailableSendersView = {
    senders: Array<{ id: string; kind: "SHARED" | "PERSONAL"; name: string; address: string; replyTo: string | null; categories: SenderCategory[] }>;
    defaults: Record<SenderCategory, string | null>;
    personal: {
        enabled: boolean;
        categories: SenderCategory[];
        mine: { id: string; name: string; address: string; status: string; blockedReason: string | null } | null;
        signInEmail: string | null;
        emailDomainVerified: boolean;
        canCreate: boolean;
    };
};

/** Plain words for the blocked reasons the server returns. */
export const BLOCKED_TEXT: Record<string, string> = {
    SENDER_DISABLED: "Turned off",
    SENDER_ARCHIVED: "Archived",
    DOMAIN_MISSING: "Domain removed",
    DOMAIN_NOT_VERIFIED: "Domain not verified",
    DOMAIN_DRIFTED: "Domain needs attention",
    DKIM_NOT_READY: "DKIM not confirmed",
    MAIL_FROM_NOT_READY: "Bounce domain not confirmed",
    ASSOCIATION_MISSING: "Domain setup incomplete",
    SES_TENANT_NOT_READY: "Sending account not ready",
    SES_TENANT_PAUSED: "Sending paused by our email service",
    SENDER_ADDRESS_BELONGS_TO_USER: "Now a team member's sign-in email",
    PERSONAL_SENDERS_DISABLED: "Personal senders turned off",
    REPLY_TO_UNVERIFIED: "Reply-To not confirmed",
    SENDER_NOT_OWNER: "Not yours",
    PERSONAL_SENDER_ADDRESS_CHANGED: "Sign-in email changed",
    SENDER_NOT_PERMITTED: "Not allowed",
};
