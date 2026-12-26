import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY_REDIRECTS, type LegacyRedirect } from "@/lib/legacy-routes";
import { SETTINGS_PAGES, settingsBreadcrumb, settingsPageFor, settingsPageLivesElsewhere, settingsPageMatches } from "@/lib/settings-pages";
import { COMMUNICATIONS_SECTIONS, EMAIL_SETTINGS_HREF } from "@/lib/communications-navigation";
import { currentEmailSettingsHref, emailSettingsHref, EMAIL_SETTINGS_PATH } from "@/components/communications/email-settings-links";

// Settings › Messaging & AI (owner, 24 Dec 2026): the group was cluttered, opened past the end of the
// screen and named email and WhatsApp several times. It is six entries now, one page per channel with its
// parts as tabs (?section=), and every old address lands on the right tab.

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const EMAIL = "/dashboard/settings/messaging/email";

/** Where an old address goes: the first redirect whose source and query conditions match, as Next applies them. */
function follow(address: string): string | null {
  const [path, query = ""] = address.split("?");
  const params = new URLSearchParams(query);
  const hit = LEGACY_REDIRECTS.find((entry: LegacyRedirect) => entry.source === path && (entry.has ?? []).every((condition) => params.get(condition.key) === condition.value));
  return hit ? hit.destination : null;
}

describe("the Messaging & AI menu", () => {
  const messaging = SETTINGS_PAGES.filter((page) => page.group === "messaging");
  const menu = messaging.filter((page) => !settingsPageLivesElsewhere(page, []));

  it("has six entries, in this order, each a page of its own in Settings", () => {
    expect(menu.map((page) => [page.title, page.href])).toEqual([
      ["Email", EMAIL],
      ["WhatsApp", "/dashboard/settings/messaging/whatsapp"],
      ["SMS", "/dashboard/settings/messaging/sms"],
      ["Sending limits", "/dashboard/settings/messaging/sending-limits"],
      ["Snippets", "/dashboard/settings/messaging/snippets"],
      ["AI assistant", "/dashboard/settings/messaging/ai-assistant"],
    ]);
    for (const page of menu) expect(existsSync(join(process.cwd(), "src/app", page.href, "page.tsx")), page.href).toBe(true);
  });

  it("names each channel once", () => {
    for (const word of ["email", "whatsapp", "sms"]) expect(menu.filter((page) => page.title.toLowerCase().includes(word)).length, word).toBe(1);
    expect(SETTINGS_PAGES.some((page) => page.href.includes("integrations?section=messaging"))).toBe(false);
  });

  it("keeps the gates the pages had; WhatsApp is listed for every workspace because its campaign provider is", () => {
    const gate = (title: string) => menu.find((page) => page.title === title)?.gate;
    expect(gate("Email")).toBeUndefined();
    expect(gate("WhatsApp")).toBeUndefined();
    expect(gate("SMS")).toBeUndefined();
    expect(gate("Sending limits")).toEqual({ module: "MARKETING" });
    expect(gate("AI assistant")).toEqual({ module: "AI_COPILOT" });
    const whatsapp = read("src/app/dashboard/settings/messaging/whatsapp/page.tsx");
    expect(whatsapp).toContain('useModuleOn("COMMUNICATIONS_WHATSAPP")');
    // Accounts, Templates, Chat rules and the Connection log (W17) need chat; the campaign provider doesn't.
    expect(whatsapp.match(/content: chatOn \? /g)).toHaveLength(4);
    expect(whatsapp).toContain("useEffect(() => { if (chatOn) void load(); }, [chatOn, load]);");
  });

  it("the old names still find the pages, and the breadcrumb names the page", () => {
    for (const term of ["email domains", "email senders", "email routing", "email credits", "email alerts", "suppression", "smtp"]) expect(SETTINGS_PAGES.filter((page) => settingsPageMatches(page, term)).map((page) => page.title), term).toContain("Email");
    expect(SETTINGS_PAGES.filter((page) => settingsPageMatches(page, "frequency limits")).map((page) => page.title)).toEqual(["Sending limits"]);
    expect(SETTINGS_PAGES.filter((page) => settingsPageMatches(page, "message snippets")).map((page) => page.title)).toEqual(["Snippets"]);
    const email = settingsPageFor(EMAIL, "section=senders")!;
    expect(settingsBreadcrumb(email)).toEqual(["Messaging & AI", "Email"]);
  });

  it("Email templates are content: out of the menu, still found by search and linked from the Settings home", () => {
    const templates = messaging.find((page) => page.title === "Email templates")!;
    expect(menu).not.toContain(templates);
    expect(templates.homeHref).toBe("/dashboard/communications/templates");
    expect(settingsPageMatches(templates, "email builder")).toBe(true);
  });
});

describe("the Email page", () => {
  const page = read("src/app/dashboard/settings/messaging/email/page.tsx");

  it("has its parts as tabs, in the setup order, each behind the gate its page had", () => {
    const ids = [...page.matchAll(/\{ id: "([a-z-]+)", label: "([^"]+)", content: (\w*)/g)].map((match) => [match[1], match[2], match[3]]);
    expect(ids).toEqual([
      ["setup", "Setup", ""], ["domains", "Domains", "withDomains"], ["senders", "Senders", "withDomains"], ["routing", "Routing", "withDomains"],
      ["approvals", "Approvals", ""], ["preferences", "Preferences", ""], ["suppressions", "Suppression list", ""],
      ["credits", "Credits", "withEmail"], ["alerts", "Alerts", "withEmail"], ["own-server", "Own mail server", ""],
    ]);
    expect(page).toContain('domains.state === "on" ? content : <PartOff');
    expect(page).toContain("emailOn ? content : <PartOff");
    expect(page).toContain('useModuleTabShown("COMMUNICATIONS_EMAIL")');
    expect(page).toContain('useModuleTabShown("COMMUNICATIONS_EMAIL_CAMPAIGNS")');
    expect(page).toContain("{campaignsOn ? (");
    expect(page).toContain("<SettingsSections");
  });

  it("is one home: the main menu's Email setup opens it, and tab links are built in one place", () => {
    expect(EMAIL_SETTINGS_HREF).toBe(EMAIL);
    expect(EMAIL_SETTINGS_PATH).toBe(EMAIL);
    expect(COMMUNICATIONS_SECTIONS.find((section) => section.key === "setup")?.href).toBe(EMAIL);
    expect(COMMUNICATIONS_SECTIONS.map((section) => section.key)).toEqual(["campaigns", "templates", "senders", "reports", "setup"]);
    expect(emailSettingsHref()).toBe(EMAIL);
    expect(emailSettingsHref("suppressions")).toBe(`${EMAIL}?section=suppressions`);
    expect(currentEmailSettingsHref("/dashboard/communications/domains")).toBe(`${EMAIL}?section=domains`);
    expect(currentEmailSettingsHref("/dashboard/settings/messaging/email-credits")).toBe(`${EMAIL}?section=credits`);
    expect(currentEmailSettingsHref("/dashboard/leads")).toBe("/dashboard/leads");
  });

  it("no tab holds tabs of its own, and nothing is added with a form at the end of a list", () => {
    for (const file of [
      "src/components/communications/domains/email-domains-panel.tsx", "src/components/communications/senders/email-senders-panel.tsx",
      "src/components/communications/routing/email-routing-panel.tsx", "src/components/communications/preferences/email-preferences-panel.tsx",
      "src/components/communications/preferences/suppression-list-panel.tsx", "src/app/dashboard/settings/integrations/section-messaging.tsx",
    ]) {
      const source = read(file);
      expect(source, file).not.toContain("<SettingsSections");
      expect(source, file).not.toMatch(/<Tabs[\s>]/);
    }
    for (const file of ["domains/email-domains-panel.tsx", "senders/email-senders-panel.tsx", "routing/email-routing-panel.tsx", "preferences/suppression-list-panel.tsx"]) {
      expect(read(`src/components/communications/${file}`), file).toContain("<StandardDialog");
    }
    expect(read("src/components/communications/routing/email-routing-panel.tsx")).toContain('title="Test a message"');
  });
});

describe("old addresses", () => {
  it.each([
    ["/dashboard/settings/messaging", EMAIL],
    ["/dashboard/communications/setup", EMAIL],
    ["/dashboard/settings/messaging/email-setup", EMAIL],
    ["/dashboard/communications/domains", `${EMAIL}?section=domains`],
    ["/dashboard/settings/messaging/email-domains", `${EMAIL}?section=domains`],
    ["/dashboard/settings/messaging/email-senders", `${EMAIL}?section=senders`],
    ["/dashboard/settings/messaging/email-routing", `${EMAIL}?section=routing`],
    ["/dashboard/settings/messaging/email-routing?section=rules", `${EMAIL}?section=routing`],
    ["/dashboard/settings/messaging/email-routing?section=routing-test", `${EMAIL}?section=routing&open=test`],
    ["/dashboard/settings/messaging/email-credits", `${EMAIL}?section=credits`],
    ["/dashboard/settings/messaging/email-alerts", `${EMAIL}?section=alerts`],
    ["/dashboard/settings/messaging/email-approvals", `${EMAIL}?section=approvals`],
    ["/dashboard/settings/messaging/email-preferences", `${EMAIL}?section=preferences`],
    ["/dashboard/settings/messaging/email-preferences?section=postal-address", `${EMAIL}?section=preferences`],
    ["/dashboard/settings/messaging/email-preferences?section=page", `${EMAIL}?section=preferences`],
    ["/dashboard/settings/messaging/email-preferences?section=suppressions", `${EMAIL}?section=suppressions`],
    ["/dashboard/settings/messaging/frequency-limits", "/dashboard/settings/messaging/sending-limits"],
  ])("%s opens %s", (old, current) => {
    expect(follow(old)).toBe(current);
  });

  it("every tab a redirect names is a tab of the Email page", () => {
    const page = read("src/app/dashboard/settings/messaging/email/page.tsx");
    const tabs = LEGACY_REDIRECTS.map((entry) => entry.destination).filter((destination) => destination.startsWith(`${EMAIL}?`)).map((destination) => new URLSearchParams(destination.split("?")[1]).get("section"));
    for (const tab of tabs) expect(page, String(tab)).toContain(`{ id: "${tab}",`);
    expect(read("src/components/communications/routing/email-routing-panel.tsx")).toContain('get("open") === "test"');
  });

  it("Email senders stays a page for people who aren't admins, and sends admins to the Senders tab", () => {
    expect(follow("/dashboard/communications/senders")).toBeNull();
    const page = read("src/app/dashboard/communications/senders/page.tsx");
    expect(page).toContain('router.replace(emailSettingsHref("senders"))');
    expect(page).toContain("<EmailSendersPanel />");
  });

  it("the one screen for three channels (Integrations, ?section=messaging) lists where each channel is now", async () => {
    const { CHANNEL_PROVIDER_PAGES } = await import("@/app/dashboard/settings/integrations/section-messaging");
    expect(CHANNEL_PROVIDER_PAGES.map((page) => [page.channel, page.href])).toEqual([
      ["EMAIL", `${EMAIL}?section=own-server`],
      ["WHATSAPP", "/dashboard/settings/messaging/whatsapp?section=campaigns"],
      ["SMS", "/dashboard/settings/messaging/sms"],
    ]);
    expect(read("src/app/dashboard/settings/messaging/whatsapp/page.tsx")).toContain('{ id: "campaigns", label: "Campaign provider"');
  });
});
