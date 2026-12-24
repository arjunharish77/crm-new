import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SETTINGS_PAGES, orderedSettingsPages, settingsPageLivesElsewhere, settingsSections } from "@/lib/settings-pages";

// Piece 3 UI audit owner answers (21 Dec 2026):
// MF-02: Communications email campaigns don't use the frequency limits; the page says exactly what it limits.
// X-06: Settings › Messaging & AI was grouped under sub-headings. Superseded on 24 Dec 2026 (owner: the group was
// cluttered and named email and WhatsApp several times): six entries, one page per channel with tabs, no sub-headings.

const read = (path: string) => readFileSync(path, "utf8");

describe("MF-02 frequency limits wording", () => {
  it("names what is limited and says Communications email campaigns aren't", () => {
    const page = read("src/app/dashboard/settings/messaging/sending-limits/page.tsx");
    expect(page).toContain("Limits apply to Marketing campaigns (email, WhatsApp, SMS), journeys and automations");
    expect(page).toContain("Email campaigns in Communications aren't counted or limited here");
    expect(page).toContain("Email campaigns in Communications still send.");
    expect(page).not.toContain("Campaign and journey messages over a limit");
    const entry = SETTINGS_PAGES.find((page) => page.title === "Sending limits")!;
    expect(entry.keywords).toContain("frequency limits"); // the old name still finds it
    expect(entry.description).toContain("Communications email campaigns aren't limited here");
  });

  it("matches the code: only Marketing campaign and automation sends are checked", () => {
    const source = read("src/lib/server/communications.ts");
    expect(source).toContain(`(input.sourceType === "MARKETING_CAMPAIGN" || input.sourceType === "AUTOMATION")`);
    expect(read("src/lib/server/communication-campaign-execution.ts")).not.toMatch(/MarketingFatigueSettings|checkFatigueCap/);
  });
});

describe("Messaging & AI: six entries, no sub-headings (24 Dec 2026, replaces X-06)", () => {
  const messaging = SETTINGS_PAGES.filter((page) => page.group === "messaging");

  it("the menu lists six pages in order; Email templates is linked from its home in Communications", () => {
    const menu = orderedSettingsPages("messaging", messaging.filter((page) => !settingsPageLivesElsewhere(page, [])));
    expect(menu.map((page) => page.title)).toEqual(["Email", "WhatsApp", "SMS", "Sending limits", "Snippets", "AI assistant"]);
    expect(messaging.filter((page) => settingsPageLivesElsewhere(page, [])).map((page) => page.title)).toEqual(["Email templates"]);
  });

  it("has no sub-headings, like every other group", () => {
    expect(messaging.some((page) => page.subgroup)).toBe(false);
    expect(settingsSections("messaging", messaging)).toEqual([{ title: null, pages: messaging }]);
    const workspace = SETTINGS_PAGES.filter((page) => page.group === "workspace");
    expect(settingsSections("workspace", workspace)).toEqual([{ title: null, pages: workspace }]);
  });
});
