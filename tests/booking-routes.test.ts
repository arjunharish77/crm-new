import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ cookies: {} as Record<string, string>, refuse: "", keys: [] as string[], user: null as Record<string, unknown> | null, lost: "" }));
const visitor = vi.hoisted(() => ({ pageForVisitor: vi.fn(), openLink: vi.fn(), sendCode: vi.fn(), bookByVisitor: vi.fn(), bookingForVisitor: vi.fn(), changeByVisitor: vi.fn(), calendarForVisitor: vi.fn(), timesForVisitor: vi.fn(), timesToMove: vi.fn() }));
const pages = vi.hoisted(() => ({ savePage: vi.fn(), deletePage: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.cookies[name] ? { name, value: world.cookies[name] } : undefined) }) }));
vi.mock("@/lib/server/rate-limit", () => ({ connectionFromRequest: () => "192.0.2.7", checkRateLimit: async ({ key }: { key: string }) => { world.keys.push(key); return { allowed: !world.refuse || !key.includes(world.refuse), resetSeconds: 60 }; } }));
vi.mock("@/lib/server/auth", () => ({ getCurrentUser: async () => world.user }));
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: async () => { if (world.lost) throw new Error(`MODULE_DISABLED:${world.lost}`); } }));
vi.mock("@/lib/server/booking/visitor", () => visitor);
vi.mock("@/lib/server/booking/pages", () => ({ ...pages, isBookingAdmin: (user: { isTenantAdmin?: boolean }) => !!user.isTenantAdmin }));

import { GET as showPage } from "../src/app/api/public/booking/[slug]/route";
import { POST as openLink } from "../src/app/api/public/booking/[slug]/link/route";
import { POST as sendCode } from "../src/app/api/public/booking/[slug]/code/route";
import { GET as times } from "../src/app/api/public/booking/[slug]/times/route";
import { POST as book } from "../src/app/api/public/booking/[slug]/book/route";
import { GET as calendar } from "../src/app/api/public/booking/manage/[token]/calendar/route";
import { PUT as savePage } from "../src/app/api/settings/booking-pages/[id]/route";
import { notOpen } from "../src/lib/server/booking/errors";

const at = (slug: string) => ({ params: Promise.resolve({ slug }) }), token = randomBytes(32).toString("base64url");
const request = (method = "GET", body?: unknown, headers: Record<string, string> = {}) => new Request("https://crm.example/api/public/booking/talk", { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
beforeEach(() => { vi.clearAllMocks(); Object.assign(world, { cookies: {}, refuse: "", keys: [], user: null, lost: "" }); });

describe("public booking routes", () => {
  it("are never kept or found by a search engine, and an answer about a closed page says only that", async () => {
    visitor.pageForVisitor.mockResolvedValueOnce({ title: "Talk" });
    const open = await showPage(request(), at("talk"));
    expect([open.status, open.headers.get("cache-control"), open.headers.get("x-robots-tag"), open.headers.get("referrer-policy")]).toEqual([200, "no-store", "noindex, nofollow", "no-referrer"]);
    visitor.pageForVisitor.mockRejectedValueOnce(notOpen());
    const shut = await showPage(request(), at("talk"));
    expect(shut.status).toBe(404); expect(await shut.json()).toMatchObject({ code: "NOT_OPEN", message: "This page isn't open." });
  });
  it("put a link into a cookie that no script reads and that only this page's routes get", async () => {
    visitor.openLink.mockResolvedValueOnce({ slug: "talk", token, maxAge: 100 });
    const good = await openLink(request("POST", { token }), at("Talk")), cookie = good.headers.get("set-cookie")!;
    expect(await good.json()).toEqual({ ok: true }); expect(cookie).toMatch(/HttpOnly/i); expect(cookie).toMatch(/SameSite=strict/i); expect(cookie).toContain("Path=/api/public/booking/talk"); expect(cookie).toContain("Max-Age=100");
    visitor.openLink.mockResolvedValueOnce(null);
    const ended = await openLink(request("POST", { token }), at("talk"));
    expect(await ended.json()).toEqual({ ok: false }); expect(ended.headers.get("set-cookie")).toBeNull();
  });
  it("keep the browser's half of a code out of the answer, and use both cookies to book", async () => {
    visitor.sendCode.mockResolvedValueOnce(token);
    const sent = await sendCode(request("POST", { channel: "EMAIL" }), at("talk"));
    expect(await sent.json()).toEqual({ ok: true }); expect(sent.headers.get("set-cookie")).toContain(token);
    world.cookies = { booking_link: "a", booking_code: "b" }; visitor.bookByVisitor.mockResolvedValueOnce({ token });
    await book(request("POST", { kind: "PHONE" }), at("talk"));
    expect(visitor.bookByVisitor).toHaveBeenCalledWith("talk", { kind: "PHONE" }, { ip: "192.0.2.7", link: "a", challenge: "b" });
  });
  it("refuse other sites, too many requests, too much text and what isn't JSON", async () => {
    expect((await book(request("POST", {}, { "sec-fetch-site": "cross-site" }), at("talk"))).status).toBe(403);
    expect((await book(request("POST", { note: "x".repeat(20_000) }), at("talk"))).status).toBe(413);
    expect((await book(new Request("https://crm.example/", { method: "POST", body: "{" }), at("talk"))).status).toBe(400);
    world.refuse = "booking:book"; expect((await book(request("POST", {}), at("talk"))).status).toBe(429);
    world.refuse = "booking:read"; expect((await showPage(request(), at("talk"))).status).toBe(429);
    world.refuse = "booking:times"; expect((await times(request(), at("talk"))).status).toBe(429); expect(visitor.timesForVisitor).not.toHaveBeenCalled();
    expect(visitor.bookByVisitor).not.toHaveBeenCalled(); expect(visitor.pageForVisitor).not.toHaveBeenCalled();
  });
  it("give the calendar file with the same headers", async () => {
    visitor.calendarForVisitor.mockResolvedValueOnce("BEGIN:VCALENDAR");
    const file = await calendar(request(), { params: Promise.resolve({ token }) });
    expect([file.headers.get("content-type"), file.headers.get("cache-control")]).toEqual(["text/calendar; charset=utf-8", "no-store"]);
  });
});
describe("the settings of booking pages", () => {
  const save = () => savePage(request("PUT", { version: 1 }), { params: Promise.resolve({ id: "page" }) });
  it("are for admins of a workspace with calling", async () => {
    expect((await save()).status).toBe(401);
    world.user = { id: "u", tenantId: "t" }; expect((await save()).status).toBe(403);
    world.user = { id: "u", tenantId: "t", isTenantAdmin: true }; world.lost = "TELEPHONY"; expect((await save()).status).toBe(403);
    expect(pages.savePage).not.toHaveBeenCalled();
    world.lost = ""; expect((await save()).status).toBe(200); expect(pages.savePage).toHaveBeenCalledWith(world.user, "page", { version: 1 });
  });
});
