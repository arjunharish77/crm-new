import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => {})) }));

import { WebhooksSection } from "@/app/dashboard/settings/integrations/section-webhooks";
import { ConnectionHealthSection, connectorFixLink } from "@/app/dashboard/settings/integrations/section-health";
import { LeadCaptureSection } from "@/app/dashboard/settings/integrations/section-lead-capture";
import { connectorFixSection, connectorHealthStatus, inboundEventStatus, webhookEventLabel } from "@/app/dashboard/settings/integrations/integrations-shared";
import type { IntegrationsSettings } from "@/app/dashboard/settings/integrations/use-integrations-settings";

// UI audit 2026-12-16 (PIECE-3, Integrations follow-up): IN-06, IN-07, IN-08, IN-10, IN-11, IN-12.
const noop = () => {};
const settings = (patch: Record<string, unknown>) => ({
    webhooks: [], setWebhooks: noop, loading: false, setIsAddingWebhook: noop, togglingWebhookId: null, testingWebhookId: null,
    handleDeleteWebhook: noop, handleToggleWebhookActive: noop, handleTestWebhook: noop, openWebhookDeliveries: noop,
    sectionState: { health: "ready", inbound: "ready" }, connectorHealth: [], connectorHealthCheckedAt: null, loadingHealth: false,
    fetchConnectorHealth: noop, dataPlatformEnabled: true, telephonyEnabled: true,
    inboundEvents: [], testPayload: "{}", setTestPayload: noop, testingInbound: false, testResult: null,
    fetchInboundWebhookData: noop, handleSendTestPayload: noop, handleRetryInboundEvent: noop, copyToClipboard: noop, inboundSettings: null,
    ...patch,
}) as unknown as IntegrationsSettings;
const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element);
const source = (file: string) => readFileSync(join(process.cwd(), "src/app/dashboard/settings/integrations", file), "utf8");

describe("Webhooks tab", () => {
    const webhook = (id: string, isActive: boolean) => ({ id, name: `Zapier ${id}`, url: `https://hooks.example.com/${"x".repeat(80)}`, events: ["LEAD_CREATED", "CASE_SLA_WARNING"], isActive, rateLimitPerMinute: 60 });
    const out = render(createElement(WebhooksSection, { s: settings({ webhooks: [webhook("a", true), webhook("b", false)] }) }));

    it("IN-12: sentence-case heading and button", () => {
        expect(out).toContain("Webhook subscriptions");
        expect(out).toContain("Add webhook");
        expect(out).not.toContain("Webhook Subscriptions");
    });
    it("IN-06: the URL wraps", () => {
        expect(out).toMatch(/class="[^"]*break-all[^"]*">https:\/\/hooks\.example\.com/);
    });
    it("IN-07: the delete button is labelled with the webhook name", () => {
        expect(out).toContain('aria-label="Delete Zapier a"');
        expect(out).toContain('aria-label="Delete Zapier b"');
    });
    it("IN-08: Active or Paused in words", () => {
        expect(out).toContain(">Active<");
        expect(out).toContain(">Paused<");
    });
    it("IN-10: events in words, with the code as a tooltip", () => {
        expect(out).toContain('title="LEAD_CREATED"');
        expect(out).toContain(">Lead created<");
        expect(out).toContain(">Case SLA warning<");
        expect(out).not.toContain(">LEAD_CREATED<");
    });
});

describe("Connection health tab (IN-11)", () => {
    const checks = [
        { key: "database", label: "Database (Postgres)", status: "ok", latencyMs: 4 },
        { key: "channel_email", label: "SMTP / Email", status: "not_configured" },
        { key: "telephony", label: "Telephony", status: "degraded", detail: "Configured but not active" },
        { key: "redis", label: "Redis", status: "error", detail: "timeout" },
    ];
    it("uses a sentence-case heading and status words, not raw statuses", () => {
        const out = render(createElement(ConnectionHealthSection, { s: settings({ connectorHealth: checks }) }));
        expect(out).toContain("Connection health</h2>");
        expect(out).not.toContain("Connector Health");
        for (const word of ["Working", "Not set up", "Needs attention", "Not working"]) expect(out).toContain(`>${word}<`);
        expect(out).not.toContain("not configured");
    });
    it("links each connector a workspace sets up to its tab", () => {
        const out = render(createElement(ConnectionHealthSection, { s: settings({ connectorHealth: checks }) }));
        // A channel's provider has its own page since 24 Dec 2026 (the old screen only lists the three pages).
        expect(out).toContain('href="/dashboard/settings/messaging/email?section=own-server"');
        expect(out).not.toContain("section=messaging");
        expect(out).toContain('href="/dashboard/settings/integrations?section=phone-system"');
        expect(out).not.toContain("section=health");
    });
    it("no link for a working connector, one Unnatify runs, or a tab the workspace can't open", () => {
        const visible = { dataPlatformEnabled: true, telephonyEnabled: true };
        expect(connectorFixLink({ key: "channel_sms", status: "ok" }, visible)).toBeNull();
        expect(connectorFixLink({ key: "redis", status: "error" }, visible)).toBeNull();
        expect(connectorFixLink({ key: "telephony", status: "not_configured" }, { ...visible, telephonyEnabled: false })).toBeNull();
        expect(connectorFixLink({ key: "webhooks", status: "not_configured" }, { ...visible, dataPlatformEnabled: false })).toBeNull();
        expect(connectorFixLink({ key: "webhooks", status: "not_configured" }, visible)?.href).toBe("/dashboard/settings/integrations?section=webhooks");
        expect(connectorFixSection("channel_whatsapp")).toBe("messaging");
    });
    it("loading and error use the shared skeleton and inline error", () => {
        expect(render(createElement(ConnectionHealthSection, { s: settings({ sectionState: { health: "loading" } }) }))).toContain("Loading connection health");
        const error = render(createElement(ConnectionHealthSection, { s: settings({ sectionState: { health: "error" } }) }));
        expect(error).toContain("Connection health couldn&#x27;t be loaded");
        expect(error).toContain("Try again");
    });
    it("unknown statuses still read as words", () => {
        expect(connectorHealthStatus("ok")).toEqual({ label: "Working", tone: "success" });
        expect(connectorHealthStatus("SOMETHING_NEW")).toEqual({ label: "Something new", tone: "neutral" });
    });
});

describe("Lead capture tab (IN-10)", () => {
    it("shows inbound statuses in words and sentence-case titles", () => {
        const events = [
            { id: "e1", status: "ACCEPTED", leadId: "l1", errorMessage: null, createdAt: "2026-12-16T10:00:00Z" },
            { id: "e2", status: "FAILED", leadId: null, errorMessage: "boom", createdAt: "2026-12-16T10:01:00Z" },
        ];
        const out = render(createElement(LeadCaptureSection, { s: settings({ inboundEvents: events, leadCaptureUrl: "https://crm.example.com/api/integrations/inbound/leads/t1" }) }));
        expect(out).toContain("https://crm.example.com/api/integrations/inbound/leads/t1");
        expect(out).not.toContain("YOUR_TENANT_ID");
        expect(out).toContain(">Accepted<");
        expect(out).toContain(">Failed<");
        expect(out).not.toContain(">ACCEPTED<");
        for (const title of ["Lead capture webhook", "Test payload console", "Recent events", "Send test payload"]) expect(out).toContain(title);
        expect(out).toContain(">Retry<");
    });
    it("maps every inbound status, and unknown ones to words", () => {
        expect(inboundEventStatus("DUPLICATE")).toEqual({ label: "Duplicate", tone: "neutral" });
        expect(inboundEventStatus("REJECTED").tone).toBe("warning");
        expect(inboundEventStatus("PROCESSED")).toEqual({ label: "Processed", tone: "neutral" });
        expect(webhookEventLabel("COMMUNICATION_SENT")).toBe("Communication sent");
    });
});

describe("Integrations page dialogs (IN-12)", () => {
    const page = source("page.tsx");
    it("uses sentence case and an em dash in the dialog titles", () => {
        expect(page).toContain('title="Add webhook subscription"');
        expect(page).toContain("Deliveries — ");
        expect(page).not.toMatch(/Add Webhook|Create Webhook|Deliveries --|Webhook Name|Rate Limit|Run Import/);
    });
    it("shows delivery statuses and events in words", () => {
        expect(page).toContain('<StatusBadge kind="delivery" value={delivery.status} />');
        expect(page).toContain("webhookEventLabel(delivery.eventType)");
    });
});
