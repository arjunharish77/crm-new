import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  NO_COMMUNICATIONS_ACCESS, actionUsable, communicationsAccess, communicationsSectionFor, visibleCommunicationsSections,
  type CommunicationsEntitlements,
} from "@/lib/communications-navigation";
import { LEGACY_REDIRECTS } from "@/lib/legacy-routes";
import { SETTINGS_PAGES } from "@/lib/settings-pages";

// P3 WP-3O (P3-Q17): the Communications section. Each item follows the feature keys and the person's
// Communications actions from /api/communications/entitlements (the rules the APIs enforce); temporary
// sending refusals (pause, reputation) keep pages reachable; the main navigation renders the group only
// with what the person may open; moved pages redirect and Settings still lists them.

const session = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  access: null as Record<string, boolean> | null,
  pathname: "/dashboard",
}));
vi.mock("next/navigation", () => ({ usePathname: () => session.pathname, useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: session.user }) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));
vi.mock("@/lib/personalization-cache", () => ({ useCachedPersonalization: () => null }));
vi.mock("@/hooks/use-module-access", () => ({ useModuleAccess: () => () => true }));
vi.mock("@/components/brand/workspace-brand", () => ({ WorkspaceBrand: () => null }));
vi.mock("@/hooks/use-communications-access", async () => {
  const nav = await import("@/lib/communications-navigation");
  return { useCommunicationsAccess: () => ({ access: session.access ?? nav.NO_COMMUNICATIONS_ACCESS, entitlements: null, loaded: true }) };
});

import { NavigationDrawer } from "@/components/layout/NavigationDrawer";

const allowed = { allowed: true };
const refused = (code: string) => ({ allowed: false, code });
const entitlements = (actions: Record<string, { allowed: boolean; code?: string }>, features: Record<string, string> = { COMMUNICATIONS_EMAIL: "ON", COMMUNICATIONS_EMAIL_DOMAINS: "ON", COMMUNICATIONS_EMAIL_CAMPAIGNS: "ON" }): CommunicationsEntitlements => ({
  paused: false,
  features: Object.entries(features).map(([key, state]) => ({ key, state })),
  actions,
});

describe("communicationsAccess (pure)", () => {
  // 24 Dec 2026: an admin's senders and domains are tabs of Settings › Messaging & AI › Email, which "Email setup" opens.
  it("a workspace admin with every feature on sees Campaigns, Email templates, Email reports and Email setup", () => {
    const access = communicationsAccess(entitlements({
      "communication.campaign.manage": allowed, "communication.campaign.approve": allowed, "communication.template.manage": allowed,
      "communication.sender.manage": allowed, "communication.send": allowed, "communication.domain.manage": allowed, "communication.report.export": allowed,
    }), { isTenantAdmin: true, marketingEnabled: true });
    expect(visibleCommunicationsSections(access).map((section) => section.key)).toEqual(["campaigns", "templates", "reports", "setup"]);
    expect(visibleCommunicationsSections(access).find((section) => section.key === "setup")?.href).toBe("/dashboard/settings/messaging/email");
    expect(access.domains).toBe(true); // still known, for the pages that ask
  });

  it("an approver who isn't an admin sees campaigns and reports only; a missing right or switched-off feature hides", () => {
    const access = communicationsAccess(entitlements({
      "communication.campaign.manage": refused("FORBIDDEN"), "communication.campaign.approve": allowed, "communication.template.manage": refused("FORBIDDEN"),
      "communication.sender.manage": refused("FORBIDDEN"), "communication.send": refused("FORBIDDEN"), "communication.domain.manage": refused("FORBIDDEN"),
      "communication.report.export": refused("FEATURE_DISABLED"),
    }), { isTenantAdmin: false, marketingEnabled: true });
    expect(visibleCommunicationsSections(access).map((section) => section.key)).toEqual(["campaigns", "reports"]);
    expect(access.campaignManage).toBe(false);
    expect(access.campaignApprove).toBe(true);
  });

  it("paused or restricted sending keeps pages reachable; Marketing off hides campaigns; nothing loaded shows nothing", () => {
    expect(actionUsable(entitlements({ x: refused("COMMUNICATIONS_PAUSED") }), "x")).toBe(true);
    expect(actionUsable(entitlements({ x: refused("REPUTATION_RESTRICTED") }), "x")).toBe(true);
    expect(actionUsable(entitlements({ x: refused("TRIAL_EXPIRED") }), "x")).toBe(false);
    expect(actionUsable(entitlements({}), "missing")).toBe(false);
    const noMarketing = communicationsAccess(entitlements({ "communication.campaign.manage": allowed }), { isTenantAdmin: true, marketingEnabled: false });
    expect(noMarketing.campaigns).toBe(false);
    expect(communicationsAccess(null, { isTenantAdmin: true, marketingEnabled: true })).toEqual(NO_COMMUNICATIONS_ACCESS);
  });

  it("senders need the domains feature and are in the menu for people who aren't admins; setup is an admin page once an email feature is on", () => {
    const off = entitlements({ "communication.sender.manage": allowed }, { COMMUNICATIONS_EMAIL: "OFF", COMMUNICATIONS_EMAIL_DOMAINS: "OFF" });
    expect(communicationsAccess(off, { isTenantAdmin: true, marketingEnabled: true })).toMatchObject({ senders: false, setup: false });
    const on = entitlements({ "communication.send": allowed }, { COMMUNICATIONS_EMAIL: "TRIAL", COMMUNICATIONS_EMAIL_DOMAINS: "ON" });
    expect(communicationsAccess(on, { isTenantAdmin: false, marketingEnabled: true })).toMatchObject({ senders: true, setup: false });
    expect(communicationsAccess(on, { isTenantAdmin: true, marketingEnabled: true })).toMatchObject({ senders: false, setup: true });
  });

  it("finds the section of a path", () => {
    expect(communicationsSectionFor("/dashboard/communications/campaigns/abc/edit")?.key).toBe("campaigns");
    expect(communicationsSectionFor("/dashboard/settings/messaging/email")?.key).toBe("setup");
    expect(communicationsSectionFor("/dashboard/communications/senders")?.key).toBe("senders");
    expect(communicationsSectionFor("/dashboard/marketing")).toBeNull();
  });
});

describe("main navigation (permission gating)", () => {
  beforeEach(() => {
    session.user = { id: "u1", tenantId: "t1", isTenantAdmin: false, role: { permissions: {} }, features: {}, moduleEntitlements: {} };
    session.access = null;
    session.pathname = "/dashboard";
  });
  const render = () => renderToStaticMarkup(createElement(NavigationDrawer, { open: true, isMobile: false, toggleDrawer: () => undefined }));

  it("without Communications access there is no Communications group", () => {
    session.pathname = "/dashboard/marketing";
    const html = render();
    expect(html).not.toContain(">Communications<");
    expect(html).not.toContain("/dashboard/communications/");
    // A role with no journeys or marketing rights isn't offered a page it can't use (UI review B5).
    expect(html).not.toContain('href="/dashboard/marketing"');
  });

  it("shows only the sections the person may open, under Communications", () => {
    session.access = { ...NO_COMMUNICATIONS_ACCESS, campaigns: true, reports: true, campaignApprove: true };
    session.pathname = "/dashboard/communications/campaigns";
    const html = render();
    expect(html).toContain(">Communications<");
    expect(html).toContain('href="/dashboard/communications/campaigns"');
    expect(html).toContain('href="/dashboard/communications/reports"');
    expect(html).not.toContain('href="/dashboard/communications/templates"');
    expect(html).not.toContain('href="/dashboard/communications/domains"');
    expect(html).toMatch(/aria-current="page"[^>]*href="\/dashboard\/communications\/campaigns"/);
  });

  it("partners never see it", () => {
    session.user = { id: "p1", tenantId: "t1", role: { permissions: { isPartnerRole: true } }, features: {} };
    session.access = { ...NO_COMMUNICATIONS_ACCESS, campaigns: true };
    expect(render()).not.toContain("/dashboard/communications/");
  });
});

describe("moved pages", () => {
  it("old template addresses redirect to Communications, the other email pages to their tab of Settings › Email, and the group URL opens Campaigns", () => {
    const map = Object.fromEntries(LEGACY_REDIRECTS.filter((entry) => !entry.has).map((entry) => [entry.source, entry.destination]));
    expect(map["/dashboard/settings/messaging/email-templates"]).toBe("/dashboard/communications/templates");
    expect(map["/dashboard/settings/messaging/email-templates/:id"]).toBe("/dashboard/communications/templates/:id");
    expect(map["/dashboard/settings/messaging/email-senders"]).toBe("/dashboard/settings/messaging/email?section=senders");
    expect(map["/dashboard/settings/messaging/email-domains"]).toBe("/dashboard/settings/messaging/email?section=domains");
    expect(map["/dashboard/settings/messaging/email-setup"]).toBe("/dashboard/settings/messaging/email");
    expect(map["/dashboard/communications"]).toBe("/dashboard/communications/campaigns");
  });

  it("Settings lists one Email page, found by the old names; Email templates stays findable", () => {
    const byTitle = Object.fromEntries(SETTINGS_PAGES.map((page) => [page.title, page]));
    expect(byTitle["Email templates"].href).toBe("/dashboard/communications/templates");
    expect(byTitle["Email"].href).toBe("/dashboard/settings/messaging/email");
    expect(byTitle["Email"].group).toBe("messaging");
    for (const old of ["email setup", "email domains", "email senders", "email routing", "email campaign approvals", "email preferences", "email alerts", "email credits"]) expect(byTitle["Email"].keywords, old).toContain(old);
    for (const title of ["Email setup", "Email senders", "Email domains", "Email campaign approvals", "Email preferences", "Email alerts", "Email credits", "Email routing"]) expect(byTitle[title], title).toBeUndefined();
  });
});
