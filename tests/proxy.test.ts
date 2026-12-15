import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

beforeEach(() => vi.stubEnv("APP_URL", "https://app.example.com"));
afterEach(() => vi.unstubAllEnvs());

function request(path: string, opts: { method?: string; fetchSite?: string; cookie?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.fetchSite) headers["sec-fetch-site"] = opts.fetchSite;
  if (opts.cookie) headers.cookie = opts.cookie;
  return new NextRequest(new URL(path, "https://app.example.com"), { method: opts.method ?? "GET", headers });
}

describe("proxy (CSRF defense-in-depth)", () => {
  it("passes through GET requests regardless of Sec-Fetch-Site", async () => {
    const res = (await proxy(request("/api/leads", { method: "GET", fetchSite: "cross-site" })));
    expect(res.status).toBe(200);
  });

  // Signed in, so the page's sign-in redirect (tests/proxy-and-return-path.test.ts) doesn't apply.
  it("does not apply the cross-site check to non-API paths", async () => {
    const res = (await proxy(request("/dashboard/leads", { method: "POST", fetchSite: "cross-site", cookie: "token=abc" })));
    expect(res.status).toBe(200);
  });

  it("blocks a cross-site mutating request to a normal API route", async () => {
    const res = (await proxy(request("/api/leads", { method: "POST", fetchSite: "cross-site" })));
    expect(res.status).toBe(403);
  });

  it("allows a mutating request with no Sec-Fetch-Site header (non-browser clients)", async () => {
    const res = (await proxy(request("/api/leads", { method: "POST" })));
    expect(res.status).toBe(200);
  });

  it("allows a same-origin mutating request", async () => {
    const res = (await proxy(request("/api/leads", { method: "POST", fetchSite: "same-origin" })));
    expect(res.status).toBe(200);
  });

  it.each([
    "/api/communications/webhooks/email",
    "/api/scim/v2/Users",
    "/api/public/forms/abc/submit",
    "/api/v1/leads",
    "/api/integrations/telephony/webhook",
    "/api/integrations/telephony/routing/u/setting/token",
  ])("exempts %s from the cross-site block (genuinely cross-site by design)", async (path) => {
    const res = (await proxy(request(path, { method: "POST", fetchSite: "cross-site" })));
    expect(res.status).toBe(200);
  });

  it("does NOT exempt telephony webhook-secret management (distinct from the webhook receiver)", async () => {
    const res = (await proxy(request("/api/integrations/telephony/webhook-secret", { method: "POST", fetchSite: "cross-site" })));
    expect(res.status).toBe(403);
  });

  it("does NOT exempt other telephony routes that merely start with routing", async () => {
    const res = (await proxy(request("/api/integrations/telephony/routing", { method: "POST", fetchSite: "cross-site" })));
    expect(res.status).toBe(403);
  });
});
