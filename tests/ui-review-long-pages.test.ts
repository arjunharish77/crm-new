import { createElement } from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useParams: () => ({}), usePathname: () => "/dashboard", useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));
vi.mock("@/hooks/use-lead-status-options", () => ({ useLeadStatusOptions: () => [] }));
vi.mock("@/components/common/dialogs-provider", () => ({ useConfirm: () => vi.fn(async () => true), useAskText: () => vi.fn(async () => null) }));
vi.mock("@/components/common/record-picker", () => ({ RecordPicker: (props: { id?: string }) => createElement("input", { id: props.id }) }));

import { DEFAULT_VOICE_BOT_CONFIG, STANDARD_CALLER_DETAILS, VOICE_BOT_AI_OPTIONS, VOICE_BOT_STT_OPTIONS, type VoiceBotConfig } from "@/lib/voice-bot-config";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BasicsPanel } from "@/components/voice-bots/builder/basics-panel";
import { ConversationPanel } from "@/components/voice-bots/builder/conversation-panel";
import { CallingPanel } from "@/components/voice-bots/builder/calling-panel";
import { CampaignComposer } from "@/components/communications/campaigns/campaign-composer";
import type { ProviderSettings } from "@/components/voice-bots/types";

// UI review 23 Dec 2026, L11 and L14: a voice bot's Basics, Conversation and Calling tabs and the email
// campaign form were about two screens each, a column of text on the left and one box per line on the
// right. They now use the full width with sections and short fields side by side. These tests hold the
// arrangement and that nothing was lost on the way: every setting, label and radio group is still there.

const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(TooltipProvider, null, element));
const read = (path: string) => readFileSync(path, "utf8");
const count = (text: string, part: string) => text.split(part).length - 1;
// The old arrangement: the shared Section with its title and help in a 240 px column on the left.
const SPLIT = "md:grid-cols-[minmax(0,240px)_minmax(0,1fr)]";

const config = DEFAULT_VOICE_BOT_CONFIG as VoiceBotConfig;
const update = () => undefined;
const catalog = { callerDetails: STANDARD_CALLER_DETAILS.map((item) => ({ ...item })), mappingTargets: [] };
const providers: ProviderSettings = {
    groq: { configured: false, keyHint: null }, claude: { configured: false, keyHint: null, monthlyCapUsd: 20, spentThisMonthUsd: 0, month: "2026-12", alertLevels: [] },
    google: { configured: false, keyHint: null }, azure: { configured: false, keyHint: null, region: "" }, sarvam: { configured: false, keyHint: null }, updatedAt: null,
};

describe("L11: a voice bot's tabs are close to one screen", () => {
    it("the page uses the wide width and no longer caps the tab at 60% of it", () => {
        const page = read("src/app/dashboard/voice-bots/[id]/page.tsx");
        expect(page).toContain("<div className={PAGE_WIDE}>");
        expect(page).not.toContain("max-w-5xl");
        expect(page).not.toContain("pb-20");
        for (const file of ["basics-panel", "conversation-panel", "calling-panel", "knowledge-panel"]) {
            expect(read(`src/components/voice-bots/builder/${file}.tsx`), file).not.toContain('layout="split"');
        }
    });

    it("Basics: sections sit side by side, the AI and speech choices are compact rows and still radio groups", () => {
        const html = render(createElement(BasicsPanel, { name: "Admissions bot", onNameChange: update, nameError: null, config, update, providers, catalog, opportunityTypes: [] }));
        expect(html).not.toContain(SPLIT);
        expect(html).toContain("@4xl:grid-cols-12");
        for (const id of ["basics-name", "basics-ai", "basics-hearing", "basics-languages", "basics-details", "basics-opportunity", "basics-recording"]) expect(html, id).toContain(`id="${id}"`);
        for (const id of ["bot-name", "bot-description", "bot-start-language", "voice-hi-provider", "voice-hi-voice", "voice-en-provider", "voice-en-voice", "bot-opportunity-mode", "bot-keep-audio"]) expect(html, id).toContain(`id="${id}"`);
        expect(html).toContain('aria-label="AI for the conversation"');
        expect(html).toContain('aria-label="Speech-to-text for callers"');
        expect(count(html, 'role="radiogroup"')).toBe(2);
        expect(count(html, 'role="radio"')).toBe(VOICE_BOT_AI_OPTIONS.length + VOICE_BOT_STT_OPTIONS.length);
        // Each choice keeps its name, its note and price, and what is missing for it.
        for (const option of [...VOICE_BOT_AI_OPTIONS, ...VOICE_BOT_STT_OPTIONS]) {
            expect(html, option.value).toContain(option.label);
            expect(html, option.value).toContain(option.description.replace(/'/g, "&#x27;"));
        }
        expect(html).toContain("Add a Groq key in Providers.");
        expect(html).toContain("Add a Claude key in Providers.");
        expect(html).toContain("Add a Sarvam key in Providers.");
        // One row per voice, each control named for screen readers.
        expect(html).toContain('for="voice-hi-provider"');
        expect(html).toContain("Hindi voice provider");
        expect(html).toContain('aria-label="Play a Hindi sample"');
        // Every caller detail is offered, and the list scrolls inside itself instead of making the page long.
        for (const item of STANDARD_CALLER_DETAILS) expect(html, item.key).toContain(`id="detail-${item.key}"`);
        expect(html).toContain("max-h-60");
        // No internal references on screen.
        expect(html).not.toMatch(/\(decision \d+\)/);
    });

    it("Conversation: every text box, the preview, the steps, transfer and ending are still there", () => {
        const html = render(createElement(ConversationPanel, { config: { ...config, transfer: { ...config.transfer, enabled: true } }, update, catalog, fields: [], teams: [], providers, showErrors: true }));
        expect(html).not.toContain(SPLIT);
        for (const id of ["bot-opening", "bot-persona", "bot-goal", "bot-rules", "bot-transfer", "bot-transfer-rule", "bot-transfer-team", "bot-transfer-ring", "bot-end-rule", "bot-closing", "bot-preview-lead"]) expect(html, id).toContain(`id="${id}"`);
        expect(html).toContain("Redraft with Claude");
        expect(count(html, "Insert detail")).toBe(7);
        expect(count(html, "Add step")).toBe(2);
        expect(html).toContain("Before the AI part");
        expect(html).toContain("After the AI part");
        // Persona, goal and rules share one row on a wide tab; the text boxes stop growing at about twelve lines.
        expect(html).toContain("@4xl:grid-cols-3");
        expect(html).toContain("max-h-64");
        // Validation messages are unchanged.
        if (!config.openingLine.trim()) expect(html).toContain("Write the opening line.");
        if (!config.goal.trim()) expect(html).toContain("Describe the goal.");
        expect(html).not.toMatch(/\(decision \d+\)/);
    });

    it("Calling: hours, enquiries, number, retries and limits are still there", () => {
        const html = render(createElement(CallingPanel, { config: { ...config, retries: { attempts: 3, gapsMinutes: [120, 1440] }, enquiryCalls: { ...config.enquiryCalls, enabled: true } }, update, numbers: [], timeError: "The start must be before the end." }));
        expect(html).not.toContain(SPLIT);
        for (const id of ["calling-start", "calling-end", "calling-holidays", "calling-enquiries-on", "calling-outbound", "calling-attempts", "calling-gap-0", "calling-gap-1", "calling-machine", "calling-daily", "calling-max-minutes", "calling-silence"]) expect(html, id).toContain(`id="${id}"`);
        expect(count(html, "aria-pressed=")).toBe(7);
        expect(html).toContain("The start must be before the end.");
        expect(html).toContain("Another lead source");
        expect(html).toContain('href="/dashboard/voice-bots?tab=holidays"');
        expect(html).not.toMatch(/\(decision \d+\)/);
    });
});

describe("L14: the email campaign form is about one and a quarter screens", () => {
    it("short fields sit side by side, optional parts are one line, and the checklist follows the scroll", () => {
        const html = render(createElement(CampaignComposer, { campaign: null }));
        expect(html).not.toContain(SPLIT);
        // Name and subject, then template version and sender, share one two-column grid, in that order.
        const grid = html.indexOf("@2xl:grid-cols-2");
        const ids = ["campaign-name", "campaign-subject", "campaign-template", "campaign-sender", "campaign-body", "campaign-description"].map((id) => html.indexOf(`id="${id}"`));
        expect(grid).toBeGreaterThan(-1);
        expect(ids.every((at) => at > grid)).toBe(true);
        expect([...ids].sort((a, b) => a - b)).toEqual(ids);
        // The email text and the notes share a row; the notes box is two rows.
        expect(html).toContain("@2xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]");
        expect(html).toMatch(/<textarea[^>]*id="campaign-description"[^>]*rows="2"|<textarea[^>]*rows="2"[^>]*id="campaign-description"/);
        // The checklist: one element, a line above the form on narrower screens, a column that stays in
        // view below the app header on wide ones.
        expect(count(html, 'aria-label="Ready to submit"')).toBe(1);
        expect(html).toMatch(/<aside aria-label="Ready to submit" class="[^"]*xl:sticky[^"]*xl:top-\[calc\(var\(--app-header-offset\)\+1rem\)\]/);
        for (const href of ["#composer-content", "#composer-audience", "#composer-schedule", "#composer-cost"]) {
            expect(html, href).toContain(`href="${href}"`);
            expect(html, href).toContain(`id="${href.slice(1)}"`);
        }
        // Collapsed optional parts say what is set, and "Show" names its part.
        expect(html).toContain('aria-label="Show Tracking"');
        expect(html).toContain('aria-label="Show A/B test"');
        expect(html).toContain("Opens and clicks are tracked, no UTM tags.");
        // Section titles are not repeated by the groups inside them.
        expect(html).toContain('<legend class="sr-only">Audience</legend>');
        expect(html).toContain('<legend class="sr-only">Schedule</legend>');
        expect(html).toContain("Who receives it<span aria-hidden=\"true\" class=\"text-destructive\"> *</span>");
        expect(html).toContain("Only records in this CRM.");
    });

    it("an open campaign shows the caps side by side and every optional field", () => {
        const html = render(createElement(CampaignComposer, { campaign: {
            id: "c1", name: "Open day", description: null, status: "DRAFT", lockVersion: 1, subject: "Visit us", body: "", templateId: null, senderIdentityId: null,
            audience: { type: "LEAD_LIST", leadListId: "l1" }, audiencePolicy: "SNAPSHOT", maxRecipients: 500, budgetCredits: 900, scheduledAt: "2027-01-05T04:30:00Z", scheduleTimezone: "Asia/Kolkata",
            recurrence: null, missedRunPolicy: null, quietHours: { enabled: true, start: "21:00", end: "09:00" }, trackingMode: "ON", utmDefaults: { utm_source: "newsletter" }, currentVersionId: null,
            approvedVersionId: null, approvalBasis: null, approvedBy: null, approvedAt: null, submittedBy: null, submittedAt: null, statusReason: null, nextOccurrenceAt: null,
            purposeKey: null, abTest: null, createdBy: "u1", createdAt: "2026-12-14T04:00:00Z", updatedAt: "2026-12-14T05:00:00Z", rights: { manage: true, approve: true },
        } }));
        expect(html).toMatch(/class="grid items-start gap-3 @2xl:grid-cols-2" id="campaign-caps"/);
        for (const id of ["campaign-max-recipients", "campaign-budget", "campaign-tracking", "campaign-utm", "campaign-utm_source", "campaign-utm_content", "campaign-timezone", "campaign-schedule-date", "campaign-schedule-time", "campaign-late-send", "campaign-quiet-hours", "campaign-audience-list"]) expect(html, id).toContain(`id="${id}"`);
        expect(html).toContain('aria-label="Hide Tracking"');
        expect(html).toContain('aria-controls="composer-tracking-body"');
    });
});
