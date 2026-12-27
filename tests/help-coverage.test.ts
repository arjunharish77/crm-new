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

// Screens that need no page of their own, and why.
const WITHOUT_HELP: Record<string, string> = {};

describe("help for every screen", () => {
  const explained = new Set(helpArticles().flatMap((article) => article.screens));
  const known = new Set(screens());

  it("explains every dashboard screen", () => {
    expect([...known].filter((screen) => !explained.has(screen) && !WITHOUT_HELP[screen]).sort()).toEqual([]);
  });

  it("explains every settings page", () => {
    expect(SETTINGS_PAGES.map((page) => page.href.split("?")[0]!).filter((href) => !explained.has(href) && !WITHOUT_HELP[href])).toEqual([]);
  });

  it("names only screens that exist", () => {
    const exists = (screen: string) => known.has(screen) || existsSync(path.join(process.cwd(), "src/app", screen, "page.tsx"));
    expect([...explained].filter((screen) => !exists(screen))).toEqual([]);
  });
});
