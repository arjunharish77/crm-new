import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { helpArticles } from "@/lib/help/content";
import { SETTINGS_PAGES } from "@/lib/settings-pages";

// Every screen of the CRM has a help page (owner, 27 Dec 2026). A new screen without one fails here:
// add its address to the `screens` line of the page that explains it.
const DASHBOARD = path.join(process.cwd(), "src/app/dashboard");

function screens(folder = DASHBOARD, address = "/dashboard"): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "page.tsx") return [address];
    if (!entry.isDirectory()) return [];
    return screens(path.join(folder, entry.name), entry.name.startsWith("(") ? address : `${address}/${entry.name}`);
  });
}

// Screens outside the dashboard, which people see without the CRM's menu. Super Admin screens have no help on
// purpose, and the help centre doesn't explain itself.
const OUTSIDE = screens(path.join(process.cwd(), "src/app"), "").map((screen) => screen || "/")
  .filter((screen) => !/^\/(dashboard|platform-admin|help)(\/|$)/.test(screen));

// Screens that need no page of their own, and why.
const WITHOUT_HELP: Record<string, string> = {
  "/": "Only sends people on to the sign-in page or the dashboard",
  "/bootstrap": "The first set-up of an empty server, for the operator",
  "/book/[slug]": "What a student sees when booking: one short form that explains itself; calls/my-booking-page is for staff",
  "/book/manage/[token]": "Moving or cancelling a booking from the link in the message: two buttons with their own words",
  "/f/[slug]": "A workspace's own form, with the words the workspace wrote",
  "/public-form/[id]": "The same form under its older address",
  "/case-survey/[id]": "One question after a solved case",
  "/unsubscribe/[outboxId]": "One button, for the person who got the email",
  "/reply-to/confirm": "One button, for the owner of a mailbox outside the CRM",
  "/portal-site/[[...path]]": "A workspace's own portal; service/portal-what-people-see tells staff what people see",
  "/portal-preview/[token]/[[...path]]": "The same portal before it is published",
  "/portal-upload/[token]": "A private page for one hour where the builder of a portal adds pictures; it says itself what to do",
};

describe("help for every screen", () => {
  const explained = new Set(helpArticles().flatMap((article) => article.screens));
  const known = new Set(screens());

  it("explains every dashboard screen", () => {
    expect([...known].filter((screen) => !explained.has(screen) && !WITHOUT_HELP[screen]).sort()).toEqual([]);
  });

  it("explains every settings page", () => {
    expect(SETTINGS_PAGES.map((page) => page.href.split("?")[0]!).filter((href) => !explained.has(href) && !WITHOUT_HELP[href])).toEqual([]);
  });

  it("explains every screen outside the dashboard, or says why not", () => {
    expect(OUTSIDE.filter((screen) => !explained.has(screen) && !WITHOUT_HELP[screen]).sort()).toEqual([]);
  });

  it("gives a reason only for screens that exist and have no page", () => {
    const all = new Set([...known, ...OUTSIDE]);
    expect(Object.keys(WITHOUT_HELP).filter((screen) => !all.has(screen) || explained.has(screen))).toEqual([]);
  });

  it("names only screens that exist", () => {
    const exists = (screen: string) => known.has(screen) || existsSync(path.join(process.cwd(), "src/app", screen, "page.tsx"));
    expect([...explained].filter((screen) => !exists(screen))).toEqual([]);
  });
});
