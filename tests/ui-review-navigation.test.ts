import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// UI review 23 Dec 2026, N1–N7, B5, B10 and P14: one name and one rule per page, nothing offered that the
// person can't use, one Campaigns entry, three search results per type, "Skip to content".

const session = vi.hoisted(() => ({
  user: null as Record<string, any> | null,
  access: null as Record<string, boolean> | null,
  modules: {} as Record<string, boolean>,
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard", useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: session.user }) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));
vi.mock("@/lib/personalization-cache", () => ({ useCachedPersonalization: () => null }));
vi.mock("@/components/auth/feature-gate", () => ({ useModuleEnabled: (key: string) => session.modules[key] === true, useFeature: () => true }));
vi.mock("@/components/brand/workspace-brand", () => ({ WorkspaceBrand: () => null }));
vi.mock("@/hooks/use-communications-access", async () => {
  const nav = await import("@/lib/communications-navigation");
  return { useCommunicationsAccess: () => ({ access: session.access ?? nav.NO_COMMUNICATIONS_ACCESS, entitlements: null, loaded: true }) };
});

import { useNavigationItems } from "@/components/layout/use-navigation-items";
import { PLATFORM_NAV_GROUPS } from "@/components/layout/platform-nav";
import { SkipLink, PAGE_CONTENT_ID } from "@/components/layout/skip-link";
import { RESULTS_PER_TYPE, resultsForType } from "@/components/search/global-search";
import { NO_COMMUNICATIONS_ACCESS } from "@/lib/communications-navigation";
import { activeNavigationHref, campaignAreaAccess, canSeeApprovals, marketingAreaTitle, newCampaignOptions } from "@/lib/navigation-access";
import { canUseApprovalInbox } from "@/lib/server/approval-inbox";
import { SETTINGS_PAGES, settingsBreadcrumb, settingsPageLivesElsewhere, settingsPageMatches } from "@/lib/settings-pages";

const counsellor = { id: "u1", tenantId: "t1", role: { permissions: { modules: { leads: "full", tasks: "full" } } } };
const approver = { id: "u2", tenantId: "t1", role: { permissions: { emailCampaignsApprove: true } } };
const admin = { id: "a1", tenantId: "t1", isTenantAdmin: true, role: { permissions: {} } };
const partner = { id: "p1", tenantId: "t1", isPartner: true, role: { permissions: { isPartnerRole: true } } };
// The list the menu and the search both read (a collapsed menu group renders no links, so read the list itself).
function menu() {
  let result: ReturnType<typeof useNavigationItems> | null = null;
  const Probe = () => { result = useNavigationItems(); return null; };
  renderToStaticMarkup(createElement(Probe));
  const { items, settings } = result!;
  return [...items, ...(settings ? [settings] : [])].map((item) => ({ name: item.name, href: item.href }));
}

beforeEach(() => {
  session.user = counsellor;
  session.access = null;
  session.modules = { MARKETING: true, JOURNEY_ORCHESTRATION: true };
});

describe("the menu shows only what the role can use (B5)", () => {
  it("Email setup is in Settings: the search finds it, the menu doesn't list it", () => {
    session.user = admin;
    session.access = { ...NO_COMMUNICATIONS_ACCESS, campaigns: true, templates: true, setup: true } as Record<string, boolean>;
    let result: ReturnType<typeof useNavigationItems> | null = null;
    const Probe = () => { result = useNavigationItems(); return null; };
    renderToStaticMarkup(createElement(Probe));
    const found = result!.items.filter((item) => item.name === "Email setup");
    expect(found).toHaveLength(1);
    expect(result!.groups.flatMap((group) => group.items).map((item) => item.href)).not.toContain(found[0]!.href);
  });

  it("a counsellor has no Approvals, Campaigns, Journeys or Settings", () => {
    const hrefs = menu().map((item) => item.href);
    for (const href of ["/dashboard/approvals", "/dashboard/communications/campaigns", "/dashboard/marketing", "/dashboard/settings", "/dashboard/imports"]) expect(hrefs, href).not.toContain(href);
    expect(hrefs).toContain("/dashboard/tasks");
  });

  it("an admin with Marketing on has one Campaigns entry, under Communications", () => {
    session.user = admin;
    const items = menu();
    expect(items.filter((item) => /campaign/i.test(item.name) || /campaigns/.test(item.href))).toEqual([{ name: "Campaigns", href: "/dashboard/communications/campaigns" }]);
    expect(items).toContainEqual({ name: "Approvals", href: "/dashboard/approvals" });
    expect(items).toContainEqual({ name: "Journeys & costs", href: "/dashboard/marketing" });
  });

  it("with Marketing off there is no Campaigns entry", () => {
    session.user = admin;
    session.modules = {};
    expect(menu().map((item) => item.name)).not.toContain("Campaigns");
  });

  it("the Approvals rule is the server's, for people inside the workspace", () => {
    for (const user of [counsellor, approver, admin, { ...counsellor, isPlatformAdmin: true }]) expect(canSeeApprovals(user)).toBe(canUseApprovalInbox(user as never));
    expect([counsellor, approver, admin].map(canSeeApprovals)).toEqual([false, true, true]);
    expect(canSeeApprovals(partner)).toBe(false);
    // A manager decides on the points of the people below them, while Gamification is on (27 Dec 2026).
    const manager = { ...counsellor, hasReports: true };
    for (const [user, sees] of [[manager, true], [{ ...manager, features: { gamificationEnabled: true } }, true], [{ ...manager, features: { gamificationEnabled: false } }, false]] as const) {
      expect([canSeeApprovals(user), canUseApprovalInbox(user as never)]).toEqual([sees, sees]);
    }
    expect(canSeeApprovals({ ...partner, hasReports: true })).toBe(false);
    expect(canSeeApprovals(null)).toBe(false);
  });

  it("Internal tickets is there only with the module on and a role that has it, never for a partner", () => {
    const listed = () => menu().some((item) => item.name === "Internal tickets" && item.href === "/dashboard/internal-tickets");
    const withLevel = (level: string) => ({ ...counsellor, role: { permissions: { modules: { ...counsellor.role.permissions.modules, internalTickets: level } } } });
    session.user = admin;
    expect(listed()).toBe(false);
    session.modules = { INTERNAL_TICKETS: true };
    expect(listed()).toBe(true);
    for (const [level, there] of [["none", false], ["read", true], ["write", true], ["full", true]] as const) {
      session.user = withLevel(level);
      expect(listed(), level).toBe(there);
    }
    session.user = partner;
    expect(listed()).toBe(false);
  });

  it("uses one name each: Lists and Views, never Lead Lists or Smart Views (N2)", () => {
    session.user = admin;
    const names = menu().map((item) => item.name);
    expect(names).toEqual(expect.arrayContaining(["Lists", "Views"]));
    expect(names.join("|")).not.toMatch(/Smart Views|Lead Lists/);
  });
});

describe("campaigns: who sees what, and where a new one starts (Q3)", () => {
  const email = { campaigns: true, campaignManage: true };
  const none = { campaigns: false, campaignManage: false };

  it("asks for the channel: email opens the newer flow, WhatsApp and SMS the older one", () => {
    const options = newCampaignOptions(campaignAreaAccess(admin, { marketingEnabled: true, email }));
    expect(options.map((option) => [option.channel, option.href.split("?")[0]])).toEqual([
      ["EMAIL", "/dashboard/communications/campaigns/new"],
      ["WHATSAPP", "/dashboard/marketing/campaigns/new"],
      ["SMS", "/dashboard/marketing/campaigns/new"],
    ]);
  });

  it("offers only what the person can create", () => {
    const channels = (user: any, input: any) => newCampaignOptions(campaignAreaAccess(user, input)).map((option) => option.channel);
    expect(channels(counsellor, { marketingEnabled: true, email })).toEqual(["EMAIL"]);
    expect(channels(approver, { marketingEnabled: true, email: { campaigns: true, campaignManage: false } })).toEqual([]);
    expect(channels(admin, { marketingEnabled: false, email: none })).toEqual([]);
    expect(channels(partner, { marketingEnabled: true, email })).toEqual([]);
    // Without the newer email campaigns, email is still created in the older flow.
    expect(newCampaignOptions(campaignAreaAccess(admin, { marketingEnabled: true, email: none }))[0].href).toBe("/dashboard/marketing/campaigns/new?channel=EMAIL");
  });

  it("the journeys page is named for what the person gets, and message campaigns belong to Campaigns", () => {
    expect(marketingAreaTitle({ journeys: true, messages: false })).toBe("Journeys");
    expect(marketingAreaTitle({ journeys: false, messages: false })).toBeNull();
    const hrefs = ["/dashboard", "/dashboard/marketing", "/dashboard/communications/campaigns"];
    expect(activeNavigationHref("/dashboard/marketing/campaigns/c1", hrefs)).toBe("/dashboard/communications/campaigns");
    expect(activeNavigationHref("/dashboard/marketing", hrefs)).toBe("/dashboard/marketing");
  });
});

describe("search (P14)", () => {
  it("shows three of a type, then See all with the same search", () => {
    const rows = Array.from({ length: 8 }, (_, id) => ({ id }));
    const leads = resultsForType("leads", rows, " asha ");
    expect(leads.rows).toHaveLength(RESULTS_PER_TYPE);
    expect(leads.seeAll?.href).toBe("/dashboard/leads?q=asha");
    expect(resultsForType("leads", rows.slice(0, 3), "asha").seeAll).toBeNull();
  });
});

describe("settings menu (N3, N4, N6)", () => {
  it("never says the same word twice in the breadcrumb", () => {
    for (const page of SETTINGS_PAGES) {
      const parts = settingsBreadcrumb(page);
      expect(new Set(parts).size, page.title).toBe(parts.length);
    }
  });

  it("a page that lives in the main menu is linked, not listed twice, once it is there", () => {
    const voiceBots = SETTINGS_PAGES.find((page) => page.href === "/dashboard/voice-bots")!;
    expect(settingsPageLivesElsewhere(voiceBots, ["/dashboard/voice-bots"])).toBe(true);
    expect(settingsPageLivesElsewhere(voiceBots, [])).toBe(false);
    // Email templates are content: their home is Communications whether or not it is in this person's menu yet.
    const templates = SETTINGS_PAGES.find((page) => page.href === "/dashboard/communications/templates")!;
    expect(settingsPageLivesElsewhere(templates, [])).toBe(true);
    const general = SETTINGS_PAGES.find((page) => page.href.startsWith("/dashboard/settings/"))!;
    expect(settingsPageLivesElsewhere(general, [general.href])).toBe(false);
  });

  it("lists API keys and SCIM, and Email routing is found on the Email page", () => {
    const text = SETTINGS_PAGES.map((page) => page.title).join("|");
    expect(text).toMatch(/API keys/);
    expect(text).toMatch(/SCIM/);
    expect(SETTINGS_PAGES.filter((page) => settingsPageMatches(page, "email routing")).map((page) => page.title)).toEqual(["Email"]);
  });
});

describe("Super Admin menu (N5)", () => {
  it("groups Workspaces, Email, Health and Security, and reaches every page", () => {
    expect(PLATFORM_NAV_GROUPS.map((group) => group.title)).toEqual([null, "Workspaces", "Email", "Health", "Security"]);
    const hrefs = PLATFORM_NAV_GROUPS.flatMap((group) => group.items.map((item) => item.href));
    expect(new Set(hrefs).size).toBe(hrefs.length);
    const pages: string[] = [];
    const walk = (dir: string, href: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { if (!name.startsWith("[")) walk(path, `${href}/${name}`); }
        else if (name === "page.tsx") pages.push(href);
      }
    };
    walk("src/app/platform-admin", "/platform-admin");
    const labels = PLATFORM_NAV_GROUPS.flatMap((group) => group.items.map((item) => item.label));
    expect(labels).toEqual(expect.arrayContaining(["Workspaces", "Approvals", "Audit log"]));
    for (const page of pages) expect(hrefs.some((href) => page === href), page).toBe(true);
  });
});

describe("skip link (N7)", () => {
  it("points at the page content", () => {
    expect(renderToStaticMarkup(createElement(SkipLink))).toContain(`href="#${PAGE_CONTENT_ID}"`);
  });
});
