import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Settings › Messaging & AI: each page draws its header and its first state without a request having
// answered, for an admin with the email and WhatsApp modules on and for one with them off.

const session = vi.hoisted(() => ({ user: null as Record<string, unknown> | null }));
vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard/settings/messaging/email", useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: session.user }) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));

import { DialogsProvider } from "@/components/common/dialogs-provider";
import EmailSettingsPage from "@/app/dashboard/settings/messaging/email/page";
import WhatsAppSettingsPage from "@/app/dashboard/settings/messaging/whatsapp/page";
import SmsSettingsPage from "@/app/dashboard/settings/messaging/sms/page";
import SendingLimitsPage from "@/app/dashboard/settings/messaging/sending-limits/page";
import MessageSnippetsPage from "@/app/dashboard/settings/messaging/snippets/page";
import EmailSendersPage from "@/app/dashboard/communications/senders/page";
import { MessagingSection, ChannelProviders, ChannelTemplates, type ChannelMessaging } from "@/app/dashboard/settings/integrations/section-messaging";
import { TemplateApprovalSetting } from "@/app/dashboard/settings/integrations/template-approval-card";

const render = (component: Parameters<typeof createElement>[0]) => renderToStaticMarkup(createElement(DialogsProvider, null, createElement(component as never)));
const admin = (moduleEntitlements: Record<string, string> = {}) => ({ id: "a1", tenantId: "t1", isTenantAdmin: true, role: { permissions: {} }, features: {}, moduleEntitlements });

beforeEach(() => { session.user = admin(); });

describe("first paint", () => {
  it("Email: one title and all ten tabs, before the Email domains answer is known and whatever is switched off", () => {
    session.user = admin({ COMMUNICATIONS_EMAIL: "DISABLED", COMMUNICATIONS_EMAIL_CAMPAIGNS: "DISABLED" });
    const html = render(EmailSettingsPage);
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toContain(">Email</h1>");
    expect([...html.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((match) => match[1])).toEqual(["Setup", "Domains", "Senders", "Routing", "Approvals", "Preferences", "Suppression list", "Credits", "Alerts", "Own mail server"]);
  });

  // Owner, 25 Dec 2026: with chat off the page lost three tabs without a word, and read as if they were gone.
  it("WhatsApp: the same six tabs with chat on or off; off, it says what is missing and where to ask for it", () => {
    const on = render(WhatsAppSettingsPage);
    expect([...on.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((match) => match[1])).toEqual(["Accounts and numbers", "Templates", "Chat rules", "Connection log", "Blocked numbers", "Campaign provider"]);
    session.user = admin({ COMMUNICATIONS_WHATSAPP: "DISABLED" });
    const off = render(WhatsAppSettingsPage);
    expect([...off.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((match) => match[1])).toEqual(["Accounts and numbers", "Templates", "Chat rules", "Connection log", "Blocked numbers", "Campaign provider"]);
    expect(off).toContain("Connect your WhatsApp Business account");
    expect(off).toContain("ask Unnatify support to turn it on");
    expect(off).not.toContain("Switch it on");
    session.user = { ...admin({ COMMUNICATIONS_WHATSAPP: "DISABLED" }), isPlatformAdmin: true };
    expect(render(WhatsAppSettingsPage)).toContain("?section=modules");
    expect(off).not.toContain("Connect an account");
  });

  it("SMS has Provider, Templates and Blocked numbers; Sending limits and Snippets keep one title each", () => {
    const sms = render(SmsSettingsPage);
    expect([...sms.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((match) => match[1])).toEqual(["Provider", "Templates", "Blocked numbers"]);
    expect(render(SendingLimitsPage)).toContain(">Sending limits</h1>");
    expect(render(MessageSnippetsPage)).toContain(">Snippets</h1>");
    session.user = admin({ MARKETING: "DISABLED" });
    expect(render(SendingLimitsPage)).toContain("Turn on the Marketing module");
  });

  it("Email senders: someone who isn't an admin gets their own senders, an admin is sent on", () => {
    session.user = { id: "u1", tenantId: "t1", role: { permissions: {} } };
    expect(render(EmailSendersPage)).toContain(">Email senders</h1>");
    session.user = admin();
    expect(render(EmailSendersPage)).toContain("Opening the Senders tab");
  });
});

describe("providers and templates of one channel", () => {
  const m = (over: Partial<ChannelMessaging> = {}): ChannelMessaging => ({
    providers: [], setProviders: () => undefined, templates: [], setTemplates: () => undefined, outbox: [], state: "ready", load: async () => undefined, shownWebhook: null, setShownWebhook: () => undefined, ...over,
  } as ChannelMessaging);
  const node = (component: unknown, props: Record<string, unknown>) => renderToStaticMarkup(createElement(DialogsProvider, null, createElement(component as never, props as never)));

  it("lists only the channel's own providers as plain rows, with the add button in the empty state or at the top", () => {
    const providers = [
      { id: "p1", name: "Gupshup", channel: "SMS", providerType: "GENERIC_HTTP", isActive: true, defaultFromAddress: "UNNATI" },
      { id: "p2", name: "Office mail", channel: "EMAIL", providerType: "SMTP", isActive: false },
    ];
    const sms = node(ChannelProviders, { channel: "SMS", m: m({ providers: providers as never }), description: "x" });
    expect(sms).toContain("Gupshup");
    expect(sms).not.toContain("Office mail");
    expect(sms).toContain("Provider&#x27;s web API");
    expect(sms).toContain(">Add a provider<");
    expect(sms).toContain(">Recent deliveries<");
    expect(sms).not.toMatch(/GENERIC_HTTP|connector/i);
    const empty = node(ChannelProviders, { channel: "WHATSAPP", m: m(), description: "x" });
    expect(empty).toContain("No provider yet");
    expect(empty.match(/>Add a provider</g)).toHaveLength(1);
  });

  it("lists plain-text templates only, and points to the one approval switch", () => {
    const templates = [
      { id: "t1", name: "Welcome", channel: "EMAIL", category: "NURTURE", body: "Hi", isActive: true, approvalStatus: "DRAFT", version: 2, editorType: "plain" },
      { id: "t2", name: "Newsletter", channel: "EMAIL", category: "NURTURE", body: "", isActive: true, approvalStatus: "APPROVED", editorType: "blocks" },
      { id: "t3", name: "Reminder", channel: "SMS", category: "NURTURE", body: "Hi", isActive: true },
    ];
    const email = node(ChannelTemplates, { channel: "EMAIL", m: m({ templates: templates as never }), description: "x" });
    expect(email).toContain("Welcome");
    expect(email).toContain("Version 2");
    expect(email).not.toContain("Newsletter");
    expect(email).not.toContain("Reminder");
    expect(email).toContain(">Request approval<");
    expect(email).toContain('href="/dashboard/settings/messaging/email?section=approvals"');
  });

  it("the approval switch is one labelled control; the old Integrations address lists the three new places", () => {
    const setting = render(TemplateApprovalSetting);
    expect(setting.match(/role="switch"/g)).toHaveLength(1);
    expect(setting).toContain("Send only approved templates");
    const moved = render(MessagingSection);
    expect(moved).toContain('href="/dashboard/settings/messaging/email?section=own-server"');
    expect(moved).toContain('href="/dashboard/settings/messaging/whatsapp?section=campaigns"');
    expect(moved).toContain('href="/dashboard/settings/messaging/sms"');
  });
});
