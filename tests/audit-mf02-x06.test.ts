import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SETTINGS_PAGES, orderedSettingsPages, settingsSections } from "@/lib/settings-pages";

// Piece 3 UI audit owner answers (21 Dec 2026):
// MF-02: Communications email campaigns don't use the frequency limits; the page says exactly what it limits.
// X-06: Settings › Messaging & AI is grouped under sub-headings on the Settings home (same pages and addresses).

const read = (path: string) => readFileSync(path, "utf8");

describe("MF-02 frequency limits wording", () => {
  it("names what is limited and says Communications email campaigns aren't", () => {
    const page = read("src/app/dashboard/settings/messaging/frequency-limits/page.tsx");
    expect(page).toContain("Limits apply to Marketing campaigns (email, WhatsApp, SMS), journeys and automations");
    expect(page).toContain("Email campaigns in Communications aren't counted or limited here");
    expect(page).toContain("Email campaigns in Communications still send.");
    expect(page).not.toContain("Campaign and journey messages over a limit");
    const entry = SETTINGS_PAGES.find((page) => page.title === "Frequency limits")!;
    expect(entry.description).toContain("Communications email campaigns aren't limited here");
  });

  it("matches the code: only Marketing campaign and automation sends are checked", () => {
    const source = read("src/lib/server/communications.ts");
    expect(source).toContain(`(input.sourceType === "MARKETING_CAMPAIGN" || input.sourceType === "AUTOMATION")`);
    expect(read("src/lib/server/communication-campaign-execution.ts")).not.toMatch(/MarketingFatigueSettings|checkFatigueCap/);
  });
});

describe("X-06 Messaging & AI sub-headings", () => {
  const messaging = SETTINGS_PAGES.filter((page) => page.group === "messaging");

  it("every Messaging & AI entry has a sub-heading, in the agreed order", () => {
    expect(messaging.every((page) => page.subgroup)).toBe(true);
    const sections = settingsSections("messaging", messaging);
    expect(sections.map((section) => section.title)).toEqual(["Email setup", "Sending rules", "Credits & alerts", "Channel providers", "AI"]);
    expect(sections[0].pages.map((page) => page.title)).toEqual(["Email setup", "Email domains", "Email senders", "Email templates", "Message snippets"]);
    expect(sections[1].pages.map((page) => page.title)).toEqual(["Frequency limits", "Email routing", "Email campaign approvals", "Email preferences"]);
  });

  it("keeps the pages and addresses; other groups have no sub-headings", () => {
    expect(orderedSettingsPages("messaging", messaging)).toHaveLength(messaging.length);
    const workspace = SETTINGS_PAGES.filter((page) => page.group === "workspace");
    expect(settingsSections("workspace", workspace)).toEqual([{ title: null, pages: workspace }]);
  });

  it("the Settings home shows the sub-headings and the menu follows their order", () => {
    expect(read("src/app/dashboard/settings/page.tsx")).toContain("settingsSections(group.key, items).map((section)");
    expect(read("src/app/dashboard/settings/components/sidebar-nav.tsx").match(/orderedSettingsPages\(group\.key/g)?.length).toBe(2);
  });
});
