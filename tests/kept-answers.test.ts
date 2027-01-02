import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error Next ships it without types.
import { pathToRegexp } from "next/dist/compiled/path-to-regexp";
import { CACHE_RULES } from "@/lib/kept-answers";

const [api, ...pages] = CACHE_RULES;
const matches = (source: string, address: string) => pathToRegexp(source, [], { strict: true, sensitive: false }).test(address);

describe("what a browser may keep", () => {
  it("nothing of an ordinary answer", () => {
    for (const address of ["/api/leads", "/api/leads/abc/page", "/api/auth/me", "/api/client-config-more", "/api/portals/p1", "/api/portal/me", "/api/notifications", "/api/notifications/sse-more", "/api/v1/leads", "/api/communications/whatsapp/chats/abc"]) expect(matches(api.source, address), address).toBe(true);
    expect(api.headers).toEqual([{ key: "Cache-Control", value: "private, no-store" }]);
  });

  it("a route that says how long its answer may be kept isn't under the rule", () => {
    const root = path.resolve("src/app/api");
    const routes = (fs.readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith("route.ts"));
    // Its own header, or one of the helpers that set one.
    const own = routes.filter((file) => {
      const code = fs.readFileSync(path.join(root, file), "utf8");
      const values = [...code.matchAll(/"?Cache-Control"?\s*[:,]\s*"([^"]+)"/gi)].map((found) => found[1]);
      return values.some((value) => !value.includes("no-store")) || /\b(?:assetResponse|fileResponse|siteAsset|siteFavicon|siteRobots|siteSitemap)\b/.test(code);
    });
    expect(own.length).toBeGreaterThan(9);
    for (const file of own) {
      const address = `/api/${path.dirname(file).replace(/\[[^\]]+\]/g, "abc123")}`;
      expect(matches(api.source, address), `${address} sets its own Cache-Control: add it to KEPT_ANSWERS`).toBe(false);
    }
  });

  it("the CRM's pages are asked again each time", () => {
    for (const address of ["/dashboard", "/dashboard/leads/abc", "/platform-admin", "/platform-admin/tenants"]) expect(pages.some((rule) => matches(rule.source, address)), address).toBe(true);
    for (const address of ["/login", "/f/form", "/_next/static/chunks/a.js"]) expect(CACHE_RULES.some((rule) => matches(rule.source, address)), address).toBe(false);
  });
});
