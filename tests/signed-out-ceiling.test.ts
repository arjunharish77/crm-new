import { readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { signAuthToken, signMfaPendingToken } from "@/lib/server/auth";
import { CLIENT_SITE_PER_MINUTE, resetSignedOutCeilingForTests, SERVERS_PER_MINUTE, SIGNED_OUT_PER_MINUTE } from "@/lib/server/signed-out-ceiling";

// ATK-08 (audit of January 2027): nothing held back somebody without a sign-in who calls any address at any rate.
const mocks = vi.hoisted(() => ({ rows: vi.fn(), one: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ queryAsSystem: mocks.rows, queryOneAsSystem: mocks.one, query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), executeAsSystem: vi.fn() }));

const HERE = "203.0.113.7";
type Options = { from?: string; cookie?: string; host?: string; method?: string; bearer?: string };
const call = (path: string, { from = HERE, cookie, host = "app.example.com", method = "GET", bearer }: Options = {}) =>
  proxy(new NextRequest(`https://${host}${path}`, { method, headers: { "x-forwarded-for": from, ...(cookie ? { cookie } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) } }));
const times = async (count: number, path: string, options?: Options) => { let last!: Response; for (let n = 0; n < count; n += 1) last = await call(path, options); return last; };

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2027-01-01T10:00:00Z") });
  vi.stubEnv("APP_URL", "https://app.example.com");
  vi.stubEnv("JWT_SECRET", "a-test-only-word");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  resetSignedOutCeilingForTests();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("the ceiling for requests without a sign-in", () => {
  it("is 1,200 a minute per connection, and lets go after the minute", async () => {
    expect(SIGNED_OUT_PER_MINUTE).toBe(1_200);
    expect((await times(SIGNED_OUT_PER_MINUTE, "/api/public/help")).status).toBe(200);
    const refused = await call("/api/public/help");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect(refused.headers.get("x-request-id")).toBeTruthy();
    expect(await refused.json()).toEqual({ message: "Too many requests from your connection. Wait a minute, then try again." });
    expect((await call("/login")).status).toBe(429);
    expect((await call("/login", { from: "203.0.113.8" })).status).toBe(200);
    vi.advanceTimersByTime(60_000);
    expect((await call("/login")).status).toBe(200);
  });

  it("counts a home's whole IPv6 network as one", async () => {
    for (let n = 0; n < SIGNED_OUT_PER_MINUTE; n += 1) await call("/login", { from: `2001:db8:1:2::${n.toString(16)}` });
    expect((await call("/login", { from: "2001:db8:1:2:aaaa::1" })).status).toBe(429);
    expect((await call("/login", { from: "2001:db8:1:3::1" })).status).toBe(200);
  });

  it("a made-up cookie or pass doesn't get around it, nor one from before the second sign-in step", async () => {
    await times(SIGNED_OUT_PER_MINUTE, "/login");
    expect((await call("/api/leads", { cookie: "token=abc" })).status).toBe(429);
    expect((await call("/api/leads", { cookie: "token=aaa.bbb.ccc" })).status).toBe(429);
    expect((await call("/api/leads", { bearer: "aaa.bbb.ccc" })).status).toBe(429);
    expect((await call("/api/leads", { cookie: `token=${await signMfaPendingToken("u1")}` })).status).toBe(429);
    expect((await call("/api/leads", { cookie: `token=${await signAuthToken({ sub: "u1", email: "", tenantId: null }, { expiresIn: -10 })}` })).status).toBe(429);
  });

  it("signed-in people behind the same address go on, and don't use it up", async () => {
    const cookie = `token=${await signAuthToken({ sub: "u1", email: "", tenantId: null, sid: "s1" })}`;
    await times(SIGNED_OUT_PER_MINUTE + 50, "/api/leads", { cookie });
    expect((await call("/login")).status).toBe(200);
    await times(SIGNED_OUT_PER_MINUTE, "/login");
    expect((await call("/login")).status).toBe(429);
    expect((await call("/dashboard", { cookie })).status).toBe(200);
  });

  it("one session has a ceiling too, far above a person's own: it may have been ended since", async () => {
    const cookie = `token=${await signAuthToken({ sub: "u1", email: "", tenantId: null, sid: "s1" })}`;
    for (let n = 0; n < SERVERS_PER_MINUTE; n += 1) await call("/api/leads", { cookie, from: `198.51.100.${n % 250}` });
    expect((await call("/api/leads", { cookie })).status).toBe(429);
  }, 30_000);

  it.each(["/api/communications/webhooks/whatsapp/c1", "/api/communications/webhooks/provider/c1/t1", "/api/integrations/telephony/webhook/u/s/t", "/api/integrations/telephony/routing/u/s/t", "/api/integrations/telephony/plivo/t/answer",
    "/api/integrations/inbound/leads/t", "/api/public/capture/meta/c", "/api/public/portal-payments/p/t", "/api/v1/leads", "/api/scim/v2/Users", "/mcp", "/oauth/token", "/t/o/x", "/api/public/comm/unsubscribe/x"])("%s is called by other companies' servers: counted apart, ten times as high", async (path) => {
    expect(SERVERS_PER_MINUTE).toBe(12_000);
    await times(SIGNED_OUT_PER_MINUTE + 1, "/login");
    expect((await times(SIGNED_OUT_PER_MINUTE + 1, path, { method: "POST" })).status).toBe(200);
  });

  it("but not without end", async () => {
    await times(SERVERS_PER_MINUTE, "/api/v1/leads");
    expect((await call("/api/v1/leads")).status).toBe(429);
    expect((await call("/login")).status).toBe(200);
  }, 30_000);

  it("an address that only looks like one of those counts as usual", async () => {
    await times(SIGNED_OUT_PER_MINUTE, "/login");
    for (const path of ["/api/v1x", "/mcpx", "/api/integrations/telephony/webhook-secret", "/api/integrations/inbound/settings", "/t"]) expect((await call(path)).status, path).toBe(429);
  });

  it("the files of public/ don't count as requests", async () => {
    const files = readdirSync("public", { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.endsWith(".md")).map((entry) => `${entry.parentPath.replace(/^public/, "")}/${entry.name}`);
    expect(files.length).toBeGreaterThan(20);
    await times(SIGNED_OUT_PER_MINUTE, "/login");
    for (const path of [...files, "/favicon.ico", "/icon.png"]) expect((await call(path)).status, path).toBe(200);
  });

  it("the server's own calls are never refused: the health check in the container, and the other services", async () => {
    await times(SERVERS_PER_MINUTE + 1, "/api/health", { from: "127.0.0.1" });
    for (const from of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) expect((await call("/api/health", { from })).status).toBe(200);
    await times(SERVERS_PER_MINUTE + 1, "/api/internal/communications/claim", { from: "172.18.0.9", method: "POST" });
    expect((await call("/api/internal/communications/claim", { from: "172.18.0.9", method: "POST" })).status).toBe(200);
  }, 60_000);

  it("an inner address may stand for many people (IPv6 through Docker): only the high ceiling", async () => {
    expect((await times(SIGNED_OUT_PER_MINUTE + 1, "/login", { from: "172.18.0.1" })).status).toBe(200);
  });

  it("writes one line per connection and minute, for the guide docs/runbooks/UNDER_ATTACK.md", async () => {
    await times(SIGNED_OUT_PER_MINUTE + 20, "/login");
    const lines = vi.mocked(console.warn).mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "warn", msg: "signed_out_ceiling", address: HERE, limit: SIGNED_OUT_PER_MINUTE });
  });

  it("needs neither Redis nor the database", async () => {
    vi.stubEnv("REDIS_URL", "redis://127.0.0.1:1");
    await times(SIGNED_OUT_PER_MINUTE, "/login");
    expect((await call("/login")).status).toBe(429);
    expect(mocks.one).not.toHaveBeenCalled();
    expect(mocks.rows).not.toHaveBeenCalled();
  });
});

describe("clients' own web addresses", () => {
  beforeEach(async () => {
    vi.stubEnv("TENANT_CUSTOM_DOMAINS_ENABLED", "true");
    (await import("@/lib/server/client-hostnames")).forgetClientHostnames();
    mocks.one.mockReset().mockResolvedValue(null);
    mocks.rows.mockReset().mockResolvedValue([{ hostname: "apply.college.example" }]);
  });

  it("a portal's visitors have their own, higher count: a whole college may sit behind one address", async () => {
    expect(CLIENT_SITE_PER_MINUTE).toBe(6_000);
    await times(CLIENT_SITE_PER_MINUTE, "/some-page", { host: "apply.college.example" });
    expect((await call("/some-page", { host: "apply.college.example" })).status).toBe(429);
    expect((await call("/login")).status).toBe(200);
  }, 30_000);

  it("made-up names cost one look at the list, not one or two each, and count as usual", async () => {
    for (let n = 0; n < SIGNED_OUT_PER_MINUTE; n += 1) expect((await call("/login", { host: `h${n}.example.net` })).status).toBe(421);
    expect(mocks.rows).toHaveBeenCalledTimes(1);
    expect(mocks.one).not.toHaveBeenCalled();
    expect((await call("/login", { host: "one-more.example.net" })).status).toBe(429);
  });
});
