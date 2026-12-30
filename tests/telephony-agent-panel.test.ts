import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settings: { config: {} as Record<string, unknown> },
  primaryTeam: null as string | null,
  user: null as unknown,
  guard: vi.fn(async (_url: string) => undefined),
}));

vi.mock("@/lib/server/telephony-settings", () => ({ getTelephonySettingsForTenant: vi.fn(async () => mocks.settings) }));
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneSettings: vi.fn(async () => ({ defaultPhoneCountry: "IN", phoneDisplayFormat: "E164" })) }));
vi.mock("@/lib/db/query", () => ({
  queryOne: vi.fn(async () => ({ name: "Rep One", email: "r a@example.com", phone: "" })),
  query: vi.fn(async () => (mocks.primaryTeam ? [{ teamId: mocks.primaryTeam }] : [])),
}));
vi.mock("@/lib/server/auth", () => ({
  requireCurrentUser: vi.fn(async () => {
    if (!mocks.user) throw new Error("UNAUTHORIZED");
    return mocks.user;
  }),
}));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/outbound-request-guard")>();
  return { ...actual, assertSafeOutboundUrl: (url: string) => (url.includes("softphone") || url.includes("sales-phone") ? mocks.guard(url) : actual.assertSafeOutboundUrl(url)) };
});

import { agentPanelForUser, agentPanelFrameHeaders, agentPanelFrameHtml } from "@/lib/server/telephony-agent-panel";
import { GET as frameGet } from "@/app/api/integrations/telephony/agent-panel/frame/route";
import { GET as viewGet } from "@/app/api/integrations/telephony/agent-panel/route";

const user = { id: "user-1", tenantId: "tenant-1", email: "r a@example.com" } as any;

function primeSettings(config: Record<string, unknown>, opts: { primaryTeam?: string } = {}) {
  mocks.settings = { config };
  mocks.primaryTeam = opts.primaryTeam ?? null;
}

beforeEach(() => {
  mocks.user = user;
  primeSettings({});
});

describe("frame headers and html", () => {
  it("emits only the panel's origin in the frame's CSP and permissions policy", () => {
    const headers = agentPanelFrameHeaders("https://softphone.example.com", ["microphone", "autoplay"]);
    expect(headers["Content-Security-Policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; frame-src https://softphone.example.com; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
    expect(headers["Permissions-Policy"]).toBe('microphone=(self "https://softphone.example.com"), autoplay=(self "https://softphone.example.com"), camera=(), geolocation=()');
    expect(headers["X-Frame-Options"]).toBe("SAMEORIGIN");
    expect(headers["Cache-Control"]).toBe("no-store");
  });

  it("cannot be steered by a path, quote or space after the origin", () => {
    const headers = agentPanelFrameHeaders('https://softphone.example.com/a b"; frame-src *', ["microphone"]);
    expect(headers["Content-Security-Policy"]).toContain("frame-src https://softphone.example.com;");
    expect(headers["Content-Security-Policy"]).not.toContain("*");
    expect(headers["Permissions-Policy"]).toBe('microphone=(self "https://softphone.example.com"), autoplay=(), camera=(), geolocation=()');
  });

  it("renders an escaped iframe with only the allowed permissions", () => {
    const html = agentPanelFrameHtml('https://softphone.example.com/agent?ext=201&x="><script>', "Phone <1>", ["microphone"]);
    expect(html).toContain('allow="microphone"');
    expect(html).toContain('sandbox="allow-scripts allow-same-origin allow-forms allow-popups"');
    expect(html).toContain('referrerpolicy="no-referrer"');
    expect(html).not.toContain("<script>");
    expect(html).toContain("Phone &lt;1&gt;");
  });
});

describe("agentPanelForUser", () => {
  it("resolves the team's panel URL with the agent's extension, https only", async () => {
    primeSettings({
      agentPanelEnabled: true, agentPanelUrl: "https://softphone.example.com/agent?ext={{agent.extension}}", enableTeamAssignment: true,
      teamTelephony: [{ teamId: "team-s", callerId: "", inboundNumber: "", agentPanelUrl: "https://sales-phone.example.com/a?ext={{agent.extension}}&e={{agent.email}}" }],
      userAgentMappings: [{ userId: "user-1", phoneNumber: "", agentId: "201" }],
    }, { primaryTeam: "team-s" });
    const result = await agentPanelForUser(user);
    expect(result.panelUrl).toBe("https://sales-phone.example.com/a?ext=201&e=r%20a%40example.com");
    expect(result.view).toMatchObject({ enabled: true, width: 420, height: 620, frameUrl: "/api/integrations/telephony/agent-panel/frame" });
  });

  it("falls back to the workspace URL, reads permissions from old text, and blanks unknown tokens", async () => {
    primeSettings({ agentPanelUrl: "https://softphone.example.com/agent?ext={{agent.extension}}&z={{nope}}", agentPanelPermissions: "microphone; autoplay; camera" });
    const result = await agentPanelForUser(user);
    expect(result.panelUrl).toBe("https://softphone.example.com/agent?ext=&z=");
    expect(result.permissions).toEqual(["microphone", "autoplay"]);
  });

  it.each([
    ["http", { agentPanelEnabled: true, agentPanelUrl: "http://softphone.example.com/a" }],
    ["empty", { agentPanelEnabled: true, agentPanelUrl: "" }],
    ["switched off", { agentPanelEnabled: false, agentPanelUrl: "https://softphone.example.com/a" }],
    ["javascript scheme", { agentPanelEnabled: true, agentPanelUrl: "javascript:alert(1)" }],
    ["loopback", { agentPanelEnabled: true, agentPanelUrl: "https://127.0.0.1/a" }],
    ["cloud metadata", { agentPanelEnabled: true, agentPanelUrl: "https://169.254.169.254/latest" }],
    ["private range", { agentPanelEnabled: true, agentPanelUrl: "https://10.0.0.5/a" }],
    ["localhost name", { agentPanelEnabled: true, agentPanelUrl: "https://localhost/a" }],
    ["token in the host", { agentPanelEnabled: true, agentPanelUrl: "https://{{agent.name}}.softphone.example.com/a" }],
    ["credentials in the address", { agentPanelEnabled: true, agentPanelUrl: "https://user:pw@softphone.example.com/a" }],
  ])("is disabled for %s", async (_label, config) => {
    primeSettings(config);
    const result = await agentPanelForUser(user);
    expect(result.view).toEqual({ enabled: false });
    expect(result.panelUrl).toBeNull();
  });

  it("reads a workspace saved before the switch existed as on when it has a URL", async () => {
    primeSettings({ agentPanelUrl: "https://softphone.example.com/a" });
    expect((await agentPanelForUser(user)).view.enabled).toBe(true);
  });

  // TR-M10: a team's panel URL works on its own, with the workspace panel off (no URL).
  const salesTeam = (agentPanelUrl: string) => ({ enableTeamAssignment: true, teamTelephony: [{ teamId: "team-s", callerId: "", inboundNumber: "", agentPanelUrl }] });
  it("uses a team's panel URL when the workspace has no panel URL", async () => {
    primeSettings({ agentPanelUrl: "", ...salesTeam("https://sales-phone.example.com/a") }, { primaryTeam: "team-s" });
    const result = await agentPanelForUser(user);
    expect(result.view.enabled).toBe(true);
    expect(result.panelUrl).toBe("https://sales-phone.example.com/a");
  });
  it("keeps the panel off for a user outside that team when the workspace has no panel URL", async () => {
    primeSettings({ agentPanelUrl: "", ...salesTeam("https://sales-phone.example.com/a") });
    expect((await agentPanelForUser(user)).view).toEqual({ enabled: false });
  });
  it("keeps the https-only and saved-URL rules for a team URL on its own", async () => {
    primeSettings({ agentPanelUrl: "", ...salesTeam("http://sales-phone.example.com/a") }, { primaryTeam: "team-s" });
    expect((await agentPanelForUser(user)).panelUrl).toBeNull();
    primeSettings({ agentPanelUrl: "", ...salesTeam("https://169.254.169.254/latest") }, { primaryTeam: "team-s" });
    expect((await agentPanelForUser(user)).panelUrl).toBeNull();
    primeSettings({ agentPanelUrl: "", ...salesTeam("https://{{agent.name}}.sales-phone.example.com/a") }, { primaryTeam: "team-s" });
    expect((await agentPanelForUser(user)).panelUrl).toBeNull();
  });
  it("an explicit agentPanelEnabled false (API) still turns every panel off, team panels included", async () => {
    primeSettings({ agentPanelEnabled: false, agentPanelUrl: "", ...salesTeam("https://sales-phone.example.com/a") }, { primaryTeam: "team-s" });
    expect((await agentPanelForUser(user)).view).toEqual({ enabled: false });
  });
  it("the frame route frames the team's saved URL when the workspace has none", async () => {
    primeSettings({ agentPanelUrl: "", ...salesTeam("https://sales-phone.example.com/a") }, { primaryTeam: "team-s" });
    const response = await frameGet(new Request("https://crm.example.com/api/integrations/telephony/agent-panel/frame?url=https://evil.example.net"));
    const html = await response.text();
    expect(html).toContain('src="https://sales-phone.example.com/a"');
    expect(html).not.toContain("evil.example.net");
  });
});

describe("routes", () => {
  it("the frame route sends the wrapper headers for the saved panel and requires a signed-in user", async () => {
    primeSettings({ agentPanelUrl: "https://softphone.example.com/agent", agentPanelPermissions: "microphone" });
    const response = await frameGet(new Request("https://crm.example.com/api/integrations/telephony/agent-panel/frame"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("content-security-policy")).toBe(agentPanelFrameHeaders("https://softphone.example.com", ["microphone"])["Content-Security-Policy"]);
    expect(await response.text()).toContain('src="https://softphone.example.com/agent"');

    mocks.user = null;
    expect((await frameGet(new Request("https://crm.example.com/x"))).status).toBe(401);
  });

  it("never frames a URL from the query string", async () => {
    primeSettings({ agentPanelUrl: "https://softphone.example.com/agent" });
    const response = await frameGet(new Request("https://crm.example.com/api/integrations/telephony/agent-panel/frame?url=https://evil.example.net/phish&panelUrl=https://evil.example.net&src=https://evil.example.net"));
    const html = await response.text();
    expect(html).toContain("softphone.example.com");
    expect(html).not.toContain("evil.example.net");
    expect(response.headers.get("content-security-policy")).not.toContain("evil.example.net");
    expect(response.headers.get("permissions-policy")).not.toContain("evil.example.net");
  });

  it("sends an inert page with no frame-src when the panel is off or unsafe", async () => {
    primeSettings({ agentPanelEnabled: true, agentPanelUrl: "https://169.254.169.254/latest" });
    const response = await frameGet(new Request("https://crm.example.com/x"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).not.toContain("frame-src");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await response.text()).not.toContain("<iframe");
  });

  it("the view route never returns the panel URL", async () => {
    primeSettings({ agentPanelUrl: "https://softphone.example.com/agent?ext=1", agentPanelTitle: "Dialer", agentPanelWidth: 500 });
    const body = await (await viewGet(new Request("https://crm.example.com/x"))).json();
    expect(body).toEqual({ enabled: true, title: "Dialer", width: 500, height: 620, frameUrl: "/api/integrations/telephony/agent-panel/frame" });
    expect(JSON.stringify(body)).not.toContain("softphone.example.com");
  });
});

describe("header rules", () => {
  it("next.config keeps the app CSP off the frame route and on everything else", async () => {
    const rules = await (await import("../next.config")).default.headers!();
    const general = rules.find((rule) => rule.headers.some((header) => header.key === "Content-Security-Policy" && header.value.includes("frame-ancestors 'none'")))!;
    expect(general.source).toBe("/:path((?!f/|public-form/|api/integrations/telephony/agent-panel/frame).*)*");
    expect(general.headers.find((header) => header.key === "Content-Security-Policy")!.value).toContain("frame-src 'self'");
  });

  it("the Caddyfile leaves the frame route's own headers alone", async () => {
    const caddy = (await import("node:fs")).readFileSync("deploy/vps/caddy/Caddyfile", "utf8");
    expect(caddy).toContain("@appPages not path /f/* /public-form/* /api/public/forms/* /api/integrations/telephony/agent-panel/frame");
    // TR-M11: Caddy's own Permissions-Policy would replace or duplicate the wrapper's, which grants
    // the panel's host the microphone.
    expect(caddy).toContain("@crmPages not path /f/* /public-form/* /api/public/forms/* /api/integrations/telephony/agent-panel/frame");
    // Only the form-embed matcher (which never matches the frame path) sets another policy in the CRM's site block.
    const crmSite = caddy.slice(0, caddy.indexOf("www."));
    expect([...crmSite.matchAll(/^\s*header (@\w+) \??Permissions-Policy/gm)].map((match) => match[1]).sort()).toEqual(["@crmPages", "@formEmbeds"]);
    expect(crmSite).toContain("@formEmbeds path /f/* /public-form/* /api/public/forms/*\n");
  });
});
