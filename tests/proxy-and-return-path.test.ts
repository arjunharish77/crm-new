import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy, config } from "@/proxy";
import { safeReturnPath } from "@/lib/safe-return-path";

const ORIGIN = "https://crm.example.com";
beforeEach(() => vi.stubEnv("APP_URL", ORIGIN));
afterEach(() => vi.unstubAllEnvs());

function request(path: string, init: { method?: string; cookie?: string; fetchSite?: string } = {}) {
  const headers = new Headers();
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.fetchSite) headers.set("sec-fetch-site", init.fetchSite);
  return new NextRequest(new URL(path, ORIGIN), { method: init.method ?? "GET", headers });
}

// UI/UX plan B16: one proxy (src/proxy.ts) now does both jobs; the root proxy.ts never ran.
describe("proxy", () => {
  it("sends a signed-out visitor to /login with a link back to the page", async () => {
    const response = (await proxy(request("/dashboard/reports?report=rep_performance")));
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("from")).toBe("/dashboard/reports?report=rep_performance");
  });

  it("covers platform admin pages and lets signed-in requests through", async () => {
    expect((await proxy(request("/platform-admin/tenants"))).status).toBe(307);
    expect((await proxy(request("/dashboard", { cookie: "token=abc" }))).headers.get("location")).toBeNull();
  });

  it("redirects /register to /login", async () => {
    expect(new URL((await proxy(request("/register"))).headers.get("location")!).pathname).toBe("/login");
  });

  it("still blocks cross-site and same-site writes to the API and allows same-origin ones", async () => {
    const blocked = (await proxy(request("/api/leads", { method: "POST", fetchSite: "cross-site", cookie: "token=abc" })));
    expect(blocked.status).toBe(403);
    expect((await proxy(request("/api/leads", { method: "POST", fetchSite: "same-site", cookie: "token=abc" }))).status).toBe(403);
    expect((await proxy(request("/api/leads", { method: "POST", fetchSite: "same-origin" }))).status).toBe(200);
    expect((await proxy(request("/api/public/forms/x/submit", { method: "POST", fetchSite: "cross-site" }))).status).toBe(200);
  });

  it("never redirects API calls to the login page", async () => {
    expect((await proxy(request("/api/leads"))).headers.get("location")).toBeNull();
  });

  it("runs for the API and the signed-in areas", async () => {
    // Any path may be a page of a portal, so only the app's own built files go past it.
    const runs = (path: string) => config.matcher.some((pattern) => new RegExp(`^${pattern}$`).test(path));
    for (const path of ["/", "/login", "/api/leads", "/dashboard/leads", "/platform-admin/tenants", "/f/abc", "/programmes"]) expect(runs(path), path).toBe(true);
    for (const path of ["/_next/static/chunks/a.js", "/_next/image"]) expect(runs(path), path).toBe(false);
  });
});

describe("safeReturnPath", () => {
  it("keeps same-origin app paths with their query and hash", async () => {
    expect(safeReturnPath("/dashboard/tasks?id=1#notes", ORIGIN)).toBe("/dashboard/tasks?id=1#notes");
  });

  it.each([
    ["https://evil.example/phish"],
    ["//evil.example/phish"],
    ["/\\evil.example"],
    ["javascript:alert(1)"],
    ["dashboard"],
    ["/login?from=/dashboard"],
    ["/api/leads"],
    [""],
    [null],
  ])("refuses %s", (value) => {
    expect(safeReturnPath(value as string | null, ORIGIN)).toBeNull();
  });
});
