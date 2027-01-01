import { beforeEach, describe, expect, it, vi } from "vitest";

// P2 WP-H public routes: the no-JavaScript preference page, post/redirect/get, RFC 8058 one-click,
// scanner-safe GET, rate limits, uniform failures and no address or token in logs. The service is
// mocked here; tests/comm-wph-service.test.ts covers it, and the native PG16 check runs it for real.
const service = vi.hoisted(() => ({
  loadPreferencePage: vi.fn(),
  applyPreferenceForm: vi.fn(),
  applyOneClickUnsubscribe: vi.fn(),
}));
vi.mock("@/lib/server/comm-preferences", () => ({ ...service, PREFERENCE_ERROR_MESSAGES: {}, PREFERENCE_ERROR_STATUS: {}, PreferenceServiceError: class extends Error {} }));
const limiter = vi.hoisted(() => ({ allowed: true }));
vi.mock("@/lib/server/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: limiter.allowed, remaining: 0, resetSeconds: 42 })),
  connectionFromRequest: () => "203.0.113.9",
}));

const TOKEN = `pt1.k202612.${"A".repeat(120)}`;
const ADDRESS = "parent.secret@example.com";
const params = (token = TOKEN) => ({ params: Promise.resolve({ token }) });
// Owner decision 14 Dec 2026: the page is one "unsubscribe from all" button, a confirmation and an undo.
const view = {
  state: "valid" as const, token: TOKEN, displayName: "Acme <Academy>", maskedAddress: "p*****@e***.com", channel: "EMAIL" as const,
  unsubscribed: false, canUndo: false, deliveryBlocked: false,
  links: { privacyPolicyUrl: "https://acme.example/privacy", acceptableUseUrl: null, supportEmail: "help@acme.example", supportUrl: null },
};

beforeEach(() => {
  limiter.allowed = true;
  for (const fn of Object.values(service)) fn.mockReset();
});

describe("GET /preferences/[token]", () => {
  it("renders a complete page that works without JavaScript and leaks nothing", async () => {
    service.loadPreferencePage.mockResolvedValue(view);
    const { GET } = await import("@/app/preferences/[token]/route");
    const response = await GET(new Request(`https://crm.example.com/preferences/${TOKEN}`), params());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-robots-tag")).toContain("noindex");
    const html = await response.text();
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/\son[a-z]+=/i); // no inline event handlers
    expect(html).toMatch(new RegExp(`<form method="post" action="/preferences/${TOKEN}"`));
    expect(html).not.toContain('name="purpose"'); // no per-purpose choices any more
    expect(html).toContain('name="action" value="unsubscribe"');
    expect(html).not.toContain('value="undo"');
    expect(html).toContain("Acme &lt;Academy&gt;"); // escaped
    expect(html).toContain('href="https://acme.example/privacy" rel="noreferrer noopener"');
    expect(html).not.toContain("Acceptable use"); // empty I6 setting: not shown
    expect(html).toContain("p*****@e***.com");
  });

  it("an invalid, unknown or malformed token gets the same generic 404 page", async () => {
    service.loadPreferencePage.mockResolvedValue({ state: "invalid" });
    const { GET } = await import("@/app/preferences/[token]/route");
    const unknown = await GET(new Request("https://x/preferences/t"), params());
    const malformed = await GET(new Request("https://x/preferences/t"), params("../../etc"));
    expect(unknown.status).toBe(404);
    expect(malformed.status).toBe(404);
    expect(await unknown.text()).toBe(await malformed.text());
    expect(service.loadPreferencePage).toHaveBeenCalledTimes(1); // malformed never reaches the service
  });

  it("is rate-limited", async () => {
    limiter.allowed = false;
    const { GET } = await import("@/app/preferences/[token]/route");
    const response = await GET(new Request("https://x/preferences/t"), params());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("42");
    expect(service.loadPreferencePage).not.toHaveBeenCalled();
  });

  it("an expired link shows only the unsubscribe form", async () => {
    service.loadPreferencePage.mockResolvedValue({ ...view, state: "expired" });
    const { GET } = await import("@/app/preferences/[token]/route");
    const html = await (await GET(new Request("https://x/preferences/t"), params())).text();
    expect(html).toContain("can only unsubscribe you");
    expect(html).not.toContain('value="undo"');
  });

  it("unsubscribed: a confirmation and, for the person's own unsubscribe, 'I unsubscribed by mistake'", async () => {
    service.loadPreferencePage.mockResolvedValue({ ...view, unsubscribed: true, canUndo: true });
    const { GET } = await import("@/app/preferences/[token]/route");
    const html = await (await GET(new Request(`https://x/preferences/t?n=unsubscribed`), params())).text();
    expect(html).toContain("You're unsubscribed");
    expect(html).toContain('name="action" value="undo"');
    expect(html).toContain("I unsubscribed by mistake");
    expect(html).not.toContain('value="unsubscribe"');
    service.loadPreferencePage.mockResolvedValue({ ...view, unsubscribed: true, canUndo: false });
    const noUndo = await (await GET(new Request(`https://x/preferences/t`), params())).text();
    expect(noUndo).not.toContain('value="undo"');
  });
});

describe("POST /preferences/[token] (the form)", () => {
  it("unsubscribes and answers 303 to the page (post/redirect/get) with a relative Location; a repeat says 'unchanged'", async () => {
    service.applyPreferenceForm.mockResolvedValueOnce({ ok: true, changed: 3, expired: false }).mockResolvedValueOnce({ ok: true, changed: 0, expired: false });
    const { POST } = await import("@/app/preferences/[token]/route");
    const send = () => POST(new Request("https://x/preferences/t", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "action=unsubscribe" }), params());
    const response = await send();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/preferences/${TOKEN}?n=unsubscribed`);
    expect(service.applyPreferenceForm).toHaveBeenCalledWith(TOKEN, { action: "unsubscribe" });
    expect((await send()).headers.get("location")).toMatch(/n=unchanged$/);
  });
  it("undo answers 303 with the 'resubscribed' notice", async () => {
    const { POST } = await import("@/app/preferences/[token]/route");
    service.applyPreferenceForm.mockResolvedValueOnce({ ok: true, changed: 3, expired: false });
    const response = await POST(new Request("https://x/preferences/t", { method: "POST", body: "action=undo" }), params());
    expect(response.headers.get("location")).toBe(`/preferences/${TOKEN}?n=resubscribed`);
    expect(service.applyPreferenceForm).toHaveBeenCalledWith(TOKEN, { action: "undo" });
  });
  it("a refused token gets the generic 404 page", async () => {
    service.applyPreferenceForm.mockResolvedValue({ ok: false });
    const { POST } = await import("@/app/preferences/[token]/route");
    expect((await POST(new Request("https://x/preferences/t", { method: "POST", body: "action=save" }), params())).status).toBe(404);
  });
});

describe("RFC 8058 one-click: /api/public/comm/unsubscribe/[token]", () => {
  it("POST List-Unsubscribe=One-Click unsubscribes and is idempotent (repeat answers 200)", async () => {
    service.applyOneClickUnsubscribe.mockResolvedValueOnce({ ok: true, changed: 1, expired: false }).mockResolvedValueOnce({ ok: true, changed: 0, expired: false });
    const { POST } = await import("@/app/api/public/comm/unsubscribe/[token]/route");
    const post = () => POST(new Request("https://x/api/public/comm/unsubscribe/t", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" }), params());
    const first = await post();
    const second = await post();
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true });
    expect(service.applyOneClickUnsubscribe).toHaveBeenCalledTimes(2);
  });
  it("GET (a link scanner or a person clicking) never unsubscribes: it redirects to the page", async () => {
    const { GET } = await import("@/app/api/public/comm/unsubscribe/[token]/route");
    const response = await GET(new Request("https://x/api/public/comm/unsubscribe/t"), params());
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/preferences/${TOKEN}`);
    expect(service.applyOneClickUnsubscribe).not.toHaveBeenCalled();
  });
  it("bad or unknown tokens: 404 without detail; rate limited: 429", async () => {
    const { POST } = await import("@/app/api/public/comm/unsubscribe/[token]/route");
    service.applyOneClickUnsubscribe.mockResolvedValue({ ok: false });
    expect((await POST(new Request("https://x", { method: "POST", body: "" }), params())).status).toBe(404);
    expect((await POST(new Request("https://x", { method: "POST", body: "" }), params("short"))).status).toBe(404);
    limiter.allowed = false;
    expect((await POST(new Request("https://x", { method: "POST", body: "" }), params())).status).toBe(429);
  });
});

describe("no address or token in logs", () => {
  it("a failure logs a fixed code and the SQL state only", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const failure = Object.assign(new Error(`duplicate key value (address)=(${ADDRESS}) for ${TOKEN}`), { code: "23505" });
      service.applyOneClickUnsubscribe.mockRejectedValue(failure);
      service.loadPreferencePage.mockRejectedValue(failure);
      service.applyPreferenceForm.mockRejectedValue(failure);
      const oneClick = await import("@/app/api/public/comm/unsubscribe/[token]/route");
      const page = await import("@/app/preferences/[token]/route");
      expect((await oneClick.POST(new Request("https://x", { method: "POST", body: "" }), params())).status).toBe(500);
      expect((await page.GET(new Request("https://x"), params())).status).toBe(500);
      expect((await page.POST(new Request("https://x", { method: "POST", body: "action=save" }), params())).status).toBe(500);
      expect(lines.length).toBe(3);
      for (const line of lines) {
        expect(line).not.toContain(ADDRESS);
        expect(line).not.toContain(TOKEN.slice(12, 40));
        expect(JSON.parse(line)).toMatchObject({ sqlState: "23505", errorClass: "Error" });
      }
    } finally {
      spy.mockRestore();
    }
  });
});
