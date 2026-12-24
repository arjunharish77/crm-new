import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => {})) }));

import { ExternalPushSection } from "@/app/dashboard/settings/integrations/section-external-push";
import { WebhooksSection } from "@/app/dashboard/settings/integrations/section-webhooks";
import { ComplianceQueuesTab } from "@/app/dashboard/settings/integrations/phone-system/compliance-queues-tab";
import { callLength } from "@/app/dashboard/settings/integrations/phone-system/recent-calls";
import { draftFromServer } from "@/app/dashboard/settings/integrations/phone-system/telephony-draft";
import type { PhoneSystemTabProps } from "@/app/dashboard/settings/integrations/phone-system/tab-props";
import type { IntegrationsSettings } from "@/app/dashboard/settings/integrations/use-integrations-settings";
import { formatMinutes } from "@/app/dashboard/settings/service/desk/deadlines-macros-tabs";

// Settings standard (24 Dec 2026): a list is a plain table with its Add button at the top right, and
// adding or editing happens in a window, never in a form under or beside the list. These checks cover
// the settings pages of Calling, Service desk and Integrations.
const noop = () => {};
const read = (file: string) => readFileSync(join(process.cwd(), "src/app/dashboard/settings", file), "utf8");
const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element);

describe("Integrations › External push", () => {
    const draft = { name: "", targetSystem: "", endpointUrl: "", httpMethod: "POST", authType: "NONE", isActive: true, config: { payloadTemplate: "{}", phoneFormat: "E164" }, secretConfig: {} };
    const settings = (externalIntegrations: unknown[]) => ({
        sectionState: { external: "ready" }, externalIntegrations, externalIntegrationDraft: draft, setExternalIntegrationDraft: noop, editingExternalIntegrationId: null,
        savingExternalIntegration: false, fetchExternal: noop, startEditingExternalIntegration: noop, startNewExternalIntegration: noop, handleSaveExternalIntegration: async () => true, handleDeleteExternalIntegration: noop,
    }) as unknown as IntegrationsSettings;
    it("lists the integrations in a table with the Add button, and keeps the form for the window", () => {
        const out = render(createElement(ExternalPushSection, { s: settings([{ id: "i-1", name: "LeadSquared", targetSystem: "LSQ", endpointUrl: "https://api.example.com/push?key=********", httpMethod: "POST", authType: "NONE", isActive: true, config: {} }]) }));
        expect(out).toContain("<table");
        expect(out).toContain(">LeadSquared<");
        expect(out).toContain("POST https://api.example.com/push?key=********");
        expect(out).toContain("Add integration");
        expect(out).toContain('aria-label="Edit LeadSquared"');
        expect(out).toContain('aria-label="Delete LeadSquared"');
        // The form is in the window, which is closed until Add or Edit is pressed.
        expect(out).not.toContain("Payload template");
        expect(out).not.toContain("Integration name");
    });
    it("offers the Add button in the empty message too", () => {
        const out = render(createElement(ExternalPushSection, { s: settings([]) }));
        expect(out).toContain("No external integrations yet");
        expect(out.match(/Add integration/g)?.length).toBe(2);
        expect(out).not.toContain("<table");
    });
    it("saving answers true or false, so the window can close only when it worked", () => {
        const hook = read("integrations/use-integrations-settings.tsx");
        expect(hook).toContain("const handleSaveExternalIntegration = async (): Promise<boolean> =>");
        expect(hook).toContain("const handleAddDoNotCallNumber = async (): Promise<boolean> =>");
        expect(read("integrations/section-external-push.tsx")).toContain("if (await handleSaveExternalIntegration()) setOpen(false);");
    });
});

describe("Integrations › Webhooks", () => {
    const settings = (webhooks: unknown[]) => ({
        webhooks, setWebhooks: noop, loading: false, setIsAddingWebhook: noop, togglingWebhookId: null, testingWebhookId: null,
        handleDeleteWebhook: noop, handleToggleWebhookActive: noop, handleTestWebhook: noop, openWebhookDeliveries: noop,
    }) as unknown as IntegrationsSettings;
    it("is one table row per webhook, with the samples behind a button", () => {
        const out = render(createElement(WebhooksSection, { s: settings([{ id: "a", name: "Zapier", url: "https://hooks.example.com/a", events: ["LEAD_CREATED"], isActive: true, rateLimitPerMinute: 60 }]) }));
        expect(out).toContain("<table");
        expect(out).toContain("Sample payloads");
        expect(out).toContain('aria-label="Delete Zapier"');
        // Nothing opens in place any more: the samples and the token help are in the window.
        expect(out).not.toContain("<details");
        expect(out).not.toContain("YOUR_WEBHOOK_SECRET");
    });
});

describe("Phone system", () => {
    const tabProps = (doNotCallList: unknown[]): PhoneSystemTabProps => {
        const draft = draftFromServer({ config: { provider: "plivo" } });
        return {
            draft, onChange: noop, providerKind: "plivo", savedDraft: draft, hasUnsavedChanges: false, tenantId: "t",
            settings: { teams: [{ id: "t1", name: "Sales" }], doNotCallList, newDoNotCallNumber: "", setNewDoNotCallNumber: noop, handleAddDoNotCallNumber: async () => true, handleRemoveDoNotCallNumber: noop } as never,
        };
    };
    it("shows the do-not-call list as a table and adds a number in a window", () => {
        const out = render(createElement(ComplianceQueuesTab, tabProps([{ id: "d1", address: "+919876543210", reason: null, createdAt: "2026-12-01T10:00:00.000Z" }])));
        expect(out).toContain("<table");
        expect(out).toContain("Added by hand");
        expect(out).toContain('aria-label="Remove +919876543210 from the do-not-call list"');
        expect(out).toContain("Add number");
        // The phone number box is in the window, not on the page.
        expect(out).not.toMatch(/<input[^>]*type="tel"/);
    });
    it("has Provider as the first tab, the call log as the last, and its Save in the page header", () => {
        const section = read("integrations/section-phone-system.tsx");
        expect(section.indexOf('id: "provider", label: "Provider"')).toBeGreaterThan(-1);
        expect(section.indexOf('id: "calls", label: "Recent call logs"')).toBeGreaterThan(section.indexOf("...tabs.map("));
        expect(section.indexOf("...tabs.map(")).toBeGreaterThan(section.indexOf('id: "provider"'));
        expect(read("integrations/page.tsx")).toContain('actions={aloneId === "phone-system" ? <PhoneSystemSaveButton s={s} /> : undefined}');
    });
    it("writes a call's length in minutes and seconds", () => {
        expect(callLength(852)).toBe("14m 12s");
        expect(callLength(45)).toBe("45s");
        expect(callLength(0)).toBe("—");
        expect(callLength(null)).toBe("—");
    });
});

describe("Service desk", () => {
    it("reads a deadline in the largest unit", () => {
        expect(formatMinutes(45)).toBe("45 min");
        expect(formatMinutes(60)).toBe("1 h");
        expect(formatMinutes(90)).toBe("1 h 30 min");
        expect(formatMinutes(1440)).toBe("1 day");
        expect(formatMinutes(2880)).toBe("2 days");
        expect(formatMinutes(0)).toBe("—");
    });
    it("has no add box under a list: every tab adds and edits through the shared window", () => {
        const files = ["list-tabs.tsx", "queues-tab.tsx", "deadlines-macros-tabs.tsx", "knowledge-base-tab.tsx"].map((file) => read(`service/desk/${file}`));
        for (const source of files) {
            expect(source).toContain("<DeskDialog");
            expect(source).toContain("<DeskTable");
            expect(source).not.toMatch(/placeholder="New [a-z ]+ name"/);
        }
        const page = read("service/desk/page.tsx");
        for (const id of ["types", "statuses", "priorities", "queues", "sla", "macros", "kb", "inbound"]) expect(page).toContain(`id: "${id}"`);
    });
    it("keeps what is sent the same: a status closes the case by its stage, an article edit is a new version", () => {
        const lists = read("service/desk/list-tabs.tsx");
        expect(lists).toContain('const closesCase = (category: string) => category === "RESOLVED" || category === "CLOSED";');
        const kb = read("service/desk/knowledge-base-tab.tsx");
        expect(kb).toContain('apiFetch("/knowledge-base/articles", { method: "POST"');
        expect(kb).not.toContain("/knowledge-base/articles/${article.id}`, { method: \"PATCH\"");
    });
});

describe("Calling and Marketplace pages", () => {
    it("use the settings tabs, with one topic on screen at a time", () => {
        for (const file of ["calling/outcomes/page.tsx", "integrations/marketplace/page.tsx"]) {
            const source = read(file);
            expect(source, file).toContain("<SettingsSections");
            expect(source, file).not.toContain("<TabsList");
        }
    });
    it("Marketplace: a row's actions are a menu, not a strip that opens under the row", () => {
        const source = read("integrations/marketplace/page.tsx");
        expect(source).toContain("aria-label={`More actions for ${app.name}`}");
        expect(source).not.toContain("<summary className=\"cursor-pointer rounded-md py-2 text-sm font-medium");
        expect(source).not.toContain('maxWidth="lg"');
    });
});
