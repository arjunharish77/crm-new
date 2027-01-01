import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

beforeEach(() => vi.stubEnv("APP_URL", "https://app.example.com"));
afterEach(() => vi.unstubAllEnvs());

function request(path: string, opts: { method?: string; fetchSite?: string; cookie?: string; origin?: string; host?: string; forwardedProto?: string; url?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.fetchSite !== undefined) headers["sec-fetch-site"] = opts.fetchSite;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.origin) headers.origin = opts.origin;
  if (opts.host) headers.host = opts.host;
  if (opts.forwardedProto) headers["x-forwarded-proto"] = opts.forwardedProto;
  return new NextRequest(new URL(path, opts.url ?? "https://app.example.com"), { method: opts.method ?? "GET", headers });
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

  it("allows a mutating request with no Sec-Fetch-Site header and no Origin (non-browser clients)", async () => {
    const res = (await proxy(request("/api/leads", { method: "POST" })));
    expect(res.status).toBe(200);
  });

  // AUTH-02 (audit of January 2027): another subdomain of the same site is not this origin. A page there
  // could send a write with the signed-in person's cookie ("same-site"), and it used to pass.
  it.each(["POST", "PUT", "PATCH", "DELETE"])("blocks a same-site %s to a normal API route", async (method) => {
    const res = (await proxy(request("/api/users", { method, fetchSite: "same-site", cookie: "token=abc" })));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: "Cross-site request blocked" });
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });

  it("allows a request the person started themselves (Sec-Fetch-Site: none)", async () => {
    const res = (await proxy(request("/api/leads", { method: "POST", fetchSite: "none" })));
    expect(res.status).toBe(200);
  });

  it("blocks a value it does not know, and an empty one", async () => {
    expect((await proxy(request("/api/leads", { method: "POST", fetchSite: "same-origin, none" }))).status).toBe(403);
    expect((await proxy(request("/api/leads", { method: "POST", fetchSite: "" }))).status).toBe(403);
  });

  describe("without Sec-Fetch-Site (older browsers, other programs)", () => {
    it("blocks a write whose Origin is another address", async () => {
      expect((await proxy(request("/api/leads", { method: "POST", origin: "https://www.example.com" }))).status).toBe(403);
      expect((await proxy(request("/api/leads", { method: "POST", origin: "https://app.example.com.evil.test" }))).status).toBe(403);
      expect((await proxy(request("/api/leads", { method: "POST", origin: "null" }))).status).toBe(403);
    });

    it("allows a write whose Origin is this address", async () => {
      expect((await proxy(request("/api/leads", { method: "POST", origin: "https://app.example.com" }))).status).toBe(200);
    });

    it("blocks the same host over another scheme or port", async () => {
      expect((await proxy(request("/api/leads", { method: "POST", origin: "http://app.example.com" }))).status).toBe(403);
      expect((await proxy(request("/api/leads", { method: "POST", origin: "https://app.example.com:8443" }))).status).toBe(403);
    });

    // Behind the web server the app sees its own inner address; the address the browser used is in Host and X-Forwarded-Proto.
    it("compares with the address the browser used, not the inner one", async () => {
      const behind = { method: "POST", url: "http://localhost:3000", host: "app.example.com", forwardedProto: "https" };
      expect((await proxy(request("/api/leads", { ...behind, origin: "https://app.example.com" }))).status).toBe(200);
      expect((await proxy(request("/api/leads", { ...behind, origin: "http://localhost:3000" }))).status).toBe(403);
      expect((await proxy(request("/api/leads", { ...behind, origin: "http://app.example.com" }))).status).toBe(403);
    });

    it("lets a provider's server call a signed address that is not exempt (no Origin)", async () => {
      expect((await proxy(request("/api/integrations/telephony/plivo/tenant-a/answer", { method: "POST" }))).status).toBe(200);
      expect((await proxy(request("/api/integrations/inbound/leads/tenant-a", { method: "POST" }))).status).toBe(200);
    });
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
    expect((await proxy(request(path, { method: "POST", fetchSite: "same-site" }))).status).toBe(200);
    expect((await proxy(request(path, { method: "POST", origin: "https://client-site.example" }))).status).toBe(200);
  });

  it("does not check paths outside /api (the AI apps' own addresses stay reachable)", async () => {
    for (const path of ["/oauth/token", "/oauth/revoke", "/mcp"]) {
      expect((await proxy(request(path, { method: "POST", fetchSite: "cross-site", origin: "https://ai-app.example" }))).status).toBe(200);
    }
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
