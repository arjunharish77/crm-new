import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { apiFetch } from "@/lib/api";
import { isPublicPagePath } from "@/lib/safe-return-path";

// 16 Dec 2026: the inbound-call popup (mounted on every page) loaded lead statuses for signed-out
// visitors; the 401 sent them to /login, so invitation and password links and public forms were
// unusable. apiFetch must not leave a public page on a 401; signed-in pages still go to /login.

function stubBrowserAt(pathname: string) {
  const location = { pathname, search: "", origin: "https://app.test", href: `https://app.test${pathname}` };
  vi.stubGlobal("window", { location });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401, headers: { "content-type": "application/json" } })));
  return location;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("apiFetch 401 on public pages", () => {
  for (const path of ["/accept-invitation", "/reset-password", "/forgot-password", "/f/abc", "/public-form/abc", "/unsubscribe/123", "/case-survey/1", "/reply-to/confirm", "/login"]) {
    it(`stays on ${path}`, async () => {
      const location = stubBrowserAt(path);
      await expect(apiFetch("/lead-statuses")).rejects.toBeTruthy();
      expect(location.href).toBe(`https://app.test${path}`);
    });
  }

  it("still sends a signed-in page to /login with the way back", async () => {
    const location = stubBrowserAt("/dashboard/leads");
    await expect(apiFetch("/lead-statuses")).rejects.toBeTruthy();
    expect(location.href).toBe("/login?expired=true&from=%2Fdashboard%2Fleads");
  });
});

describe("isPublicPagePath", () => {
  it("matches whole path segments only", () => {
    expect(isPublicPagePath("/f")).toBe(true);
    expect(isPublicPagePath("/f/form-1")).toBe(true);
    expect(isPublicPagePath("/forms")).toBe(false);
    expect(isPublicPagePath("/t")).toBe(true);
    expect(isPublicPagePath("/tasks")).toBe(false);
    expect(isPublicPagePath("/dashboard")).toBe(false);
    expect(isPublicPagePath("/change-password")).toBe(false);
    expect(isPublicPagePath("/platform-admin")).toBe(false);
  });
});

describe("inbound-call popup", () => {
  it("loads lead statuses only for a signed-in user, and only once a call popup is showing", () => {
    const source = readFileSync("src/providers/inbound-call-popup-provider.tsx", "utf8");
    expect(source).toContain("useLeadStatuses({ enabled: !!user && queue.length > 0 })");
    expect(source).not.toMatch(/useLeadStatuses\(\)/);
  });
});
