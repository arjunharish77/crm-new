import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// CQ-06 (audit of January 2027): the module wrappers call route() instead of repeating its frame. Each of them must
// answer exactly as it did before: the same status and the same words. Written against the wrappers as they were.
const mocks = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  moduleOn: true,
  allowed: true,
  botLevel: true,
  visitor: null as Record<string, unknown> | null,
  limits: [] as string[],
}));
const signedIn = () => { if (!mocks.user) throw new Error("UNAUTHORIZED"); return mocks.user; };

vi.mock("@/lib/server/auth", () => ({
  getCurrentUser: async () => mocks.user,
  requireCurrentUser: async () => signedIn(),
  requireInternalUser: async () => signedIn(),
  requirePlatformAdmin: async () => { const user = signedIn(); if (!user.isPlatformAdmin) throw new Error("FORBIDDEN"); return user; },
  requireTenantAdmin: async () => { const user = signedIn(); if (!user.isTenantAdmin) throw new Error("FORBIDDEN"); return user; },
}));
vi.mock("@/lib/server/module-entitlements", async (original) => ({
  ...(await original<object>()),
  assertTenantModule: async (_user: unknown, key: string) => { if (!mocks.moduleOn) throw new Error(`MODULE_DISABLED:${key}`); },
}));
vi.mock("@/lib/server/voice-bot-access", () => ({
  requireVoiceBotAccess: async () => { if (!mocks.moduleOn) throw new Error("MODULE_DISABLED:VOICE_BOT"); if (!mocks.botLevel) throw new Error("FORBIDDEN"); },
}));
vi.mock("@/lib/server/rate-limit", async (original) => ({
  ...(await original<object>()),
  checkRateLimit: async ({ key }: { key: string }) => { mocks.limits.push(key); return { allowed: mocks.allowed, remaining: 1, resetSeconds: 30 }; },
}));
vi.mock("@/lib/server/capture/agency-page", () => ({ AGENCY_COOKIE: "agency", visitor: async () => mocks.visitor }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/server/user-onboarding", () => {
  class OnboardingError extends Error {}
  return {
    OnboardingError,
    resendInvitation: async (_admin: unknown, id: string) => { if (id === "gone") throw new OnboardingError("USER_NOT_FOUND"); if (id === "broken") throw new Error("boom"); return { id }; },
    revokeInvitation: async (_admin: unknown, id: string) => ({ revoked: id }),
  };
});

vi.mock("@/lib/server/platform-actor", () => ({ requireSavedPlatformAdmin: async () => undefined }));
vi.mock("@/lib/server/platform-settings", () => {
  class PlatformSettingsError extends Error { status = 409; }
  return {
    PlatformSettingsError, getPlatformSettings: async () => ({ a: 1 }),
    savePlatformSettings: async (user: { id: string }, body: any) => { if (body?.old) throw new PlatformSettingsError("Somebody else saved this."); if (body?.broken) throw new Error("boom"); return { by: user.id, body }; },
  };
});

const URL_ = "http://crm.test/api/thing";
const get = () => new Request(URL_);
const send = (body: string, method = "POST") => new Request(URL_, { method, body });
const person = { id: "u1", tenantId: "t1", isTenantAdmin: false };
const admin = { ...person, isTenantAdmin: true };
const big = (bytes: number) => JSON.stringify({ text: "x".repeat(bytes) });
/** Status and body; the reference of a 500 differs every time. */
async function told(answer: Promise<Response> | Response) {
  const response = await answer, body = await response.json();
  if (body && typeof body === "object" && "reference" in body) { expect(body.reference).toMatch(/^ref-|./); delete body.reference; }
  return [response.status, body];
}
const shown = (message: string) => ({ code: "USER_MESSAGE", message });

beforeEach(() => {
  Object.assign(mocks, { user: admin, moduleOn: true, allowed: true, botLevel: true, visitor: null, limits: [] });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("firstCallRoute answers as before", () => {
  const load = () => import("@/lib/server/first-call/http");
  it("answers", async () => {
    const { firstCallRoute } = await load();
    const answer = await firstCallRoute(send('{"a":1}'), async (user, body) => ({ who: user.id, body }));
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await told(answer)).toEqual([200, { who: "u1", body: { a: 1 } }]);
    expect(await told(firstCallRoute(get(), async (_user, body) => { expect(body).toBeNull(); return undefined; }))).toEqual([200, { ok: true }]);
    expect(await told(firstCallRoute(send("not json", "DELETE"), async (_user, body) => ({ body })))).toEqual([200, { body: null }]);
  });
  it("refuses", async () => {
    const { firstCallRoute } = await load(), { FirstCallError } = await import("@/lib/server/first-call/store");
    const run = async () => ({});
    expect(await told(firstCallRoute(send(big(130 * 1024)), run))).toEqual([413, shown("This is too large.")]);
    expect(await told(firstCallRoute(send("{"), run))).toEqual([400, shown("This can't be read.")]);
    expect(await told(firstCallRoute(get(), async () => { throw new FirstCallError("Choose a person.", 409); }))).toEqual([409, shown("Choose a person.")]);
    expect(await told(firstCallRoute(get(), async () => { throw new Error("boom"); }))).toEqual([500, { message: "The first calls couldn't be loaded or saved" }]);
    mocks.user = person;
    expect(await told(firstCallRoute(get(), run, { admin: true }))).toEqual([403, { message: "Forbidden" }]);
    mocks.user = { ...person, tenantId: null };
    expect(await told(firstCallRoute(get(), run))).toEqual([403, shown("Open a workspace first.")]);
    mocks.user = { ...person, role: { permissions: { isPartnerRole: true } } };
    expect(await told(firstCallRoute(get(), run))).toEqual([403, shown("First calls are for the workspace's own staff.")]);
    mocks.user = null;
    expect(await told(firstCallRoute(get(), run))).toEqual([401, { message: "Unauthorized" }]);
    mocks.user = person; mocks.moduleOn = false;
    expect(await told(firstCallRoute(get(), run))).toEqual([403, { message: "Telephony isn't turned on for this workspace." }]);
  });
});

describe("staffRoute (booking) answers as before", () => {
  const load = () => import("@/lib/server/booking/http");
  it("answers", async () => {
    const { staffRoute } = await load();
    const answer = await staffRoute(send('{"a":1}'), async (user, body) => ({ who: user.id, body }));
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await told(answer)).toEqual([200, { who: "u1", body: { a: 1 } }]);
    expect(await told(staffRoute(get(), async () => null))).toEqual([200, { ok: true }]);
  });
  it("refuses", async () => {
    const { staffRoute } = await load(), { BookingError } = await import("@/lib/server/booking/errors");
    const run = async () => ({});
    expect(await told(staffRoute(send(big(65 * 1024)), run))).toEqual([413, shown("This is too large.")]);
    expect(await told(staffRoute(send("{"), run))).toEqual([400, shown("This can't be read.")]);
    expect(await told(staffRoute(get(), async () => { throw new BookingError("Look at the name.", 400, { fields: { name: "Too long" } }); })))
      .toEqual([400, { ...shown("Look at the name."), fields: { name: "Too long" }, fieldErrors: { name: "Too long" } }]);
    expect(await told(staffRoute(get(), async () => { throw new Error("boom"); }))).toEqual([500, { message: "The bookings couldn't be loaded or saved" }]);
    mocks.user = person;
    expect(await told(staffRoute(get(), run, { admin: true }))).toEqual([403, { message: "Forbidden" }]);
    mocks.user = { ...person, tenantId: null };
    expect(await told(staffRoute(get(), run))).toEqual([403, { message: "Open a workspace first." }]);
    mocks.user = null;
    expect(await told(staffRoute(get(), run))).toEqual([401, { message: "Unauthorized" }]);
    mocks.user = person; mocks.moduleOn = false;
    expect(await told(staffRoute(get(), run))).toEqual([403, { message: "Telephony isn't turned on for this workspace." }]);
  });
});

describe("adminRoute (lead sources) answers as before", () => {
  const load = () => import("@/lib/server/capture/http");
  it("answers", async () => {
    const { adminRoute } = await load();
    expect(await told(adminRoute(send('{"a":1}'), async (user, body) => ({ who: user.id, body })))).toEqual([200, { who: "u1", body: { a: 1 } }]);
    expect(await told(adminRoute(get(), async () => undefined))).toEqual([200, { ok: true }]);
    expect(await told(adminRoute(get(), async () => NextResponse.json({ own: true }, { status: 201 })))).toEqual([201, { own: true }]);
    expect(mocks.limits).toEqual([]);
  });
  it("refuses", async () => {
    const { adminRoute } = await load(), { SourceError } = await import("@/lib/server/capture/sources");
    const run = async () => ({});
    expect(await told(adminRoute(send(big(513 * 1024)), run))).toEqual([413, shown("This is too large to save.")]);
    expect(await told(adminRoute(send(big(200)), run, { maxBytes: 100 }))).toEqual([413, shown("This is too large to save.")]);
    expect(await told(adminRoute(send("{"), run))).toEqual([400, shown("This can't be read.")]);
    const fails = (error: Error) => told(adminRoute(get(), async () => { throw error; }));
    expect(await fails(new SourceError("Choose a form."))).toEqual([400, shown("Choose a form.")]);
    expect(await fails(new Error("SOURCE_NOT_FOUND"))).toEqual([404, { message: "This isn't there any more. Reload the page." }]);
    expect(await fails(new Error("SOURCE_STALE"))).toEqual([409, { message: "Somebody else changed this source. Reload the page, then make your change again." }]);
    expect(await fails(new Error("boom"))).toEqual([500, { message: "The lead sources couldn't be loaded or saved" }]);
    mocks.allowed = false;
    const slow = await adminRoute(get(), run, { slow: true });
    expect(slow.headers.get("retry-after")).toBe("30");
    expect(await told(slow)).toEqual([429, { message: "Wait a few minutes, then try again." }]);
    expect(mocks.limits).toEqual(["capture-ask:t1"]);
    mocks.user = { ...admin, tenantId: null };
    expect(await told(adminRoute(get(), run))).toEqual([403, { message: "Select a workspace first" }]);
    mocks.user = person;
    expect(await told(adminRoute(get(), run))).toEqual([403, { message: "Forbidden" }]);
    mocks.user = null;
    expect(await told(adminRoute(get(), run))).toEqual([401, { message: "Unauthorized" }]);
  });
});

describe("agencyRoute answers as before", () => {
  const load = () => import("@/lib/server/capture/agency-http");
  const params = Promise.resolve({ sourceId: "s1" });
  const who = { source: { id: "s1", tenantId: "t1" }, contact: { id: "c1" } };
  it("answers inside the source's workspace", async () => {
    const { agencyRoute } = await load(), { getTenantContext } = await import("@/lib/db/tenant-context");
    mocks.visitor = who;
    const answer = await agencyRoute(send('{"a":1}'), params, async (visitor, body) => ({ who: visitor.contact.id, body, in: getTenantContext()?.tenantId }));
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await told(answer)).toEqual([200, { who: "c1", body: { a: 1 }, in: "t1" }]);
    expect(await told(agencyRoute(get(), params, async () => undefined))).toEqual([200, { ok: true }]);
    expect(mocks.limits).toEqual(["agency:c1", "agency:c1"]);
  });
  it("refuses", async () => {
    const { agencyRoute } = await load(), { SourceError } = await import("@/lib/server/capture/sources");
    const run = async () => ({});
    const signedOut = await agencyRoute(get(), params, run);
    expect(signedOut.headers.get("cache-control")).toBe("no-store");
    expect(await told(signedOut)).toEqual([401, { message: "Sign in again." }]);
    mocks.visitor = who;
    expect(await told(agencyRoute(send(big(200)), params, run, 100))).toEqual([413, shown("This is too large.")]);
    expect(await told(agencyRoute(send("{"), params, run))).toEqual([400, shown("This can't be read.")]);
    expect(await told(agencyRoute(get(), params, async () => { throw new SourceError("Choose a file."); }))).toEqual([400, shown("Choose a file.")]);
    expect(await told(agencyRoute(get(), params, async () => { throw new Error("boom"); }))).toEqual([500, { message: "The lead sources couldn't be loaded or saved" }]);
    mocks.allowed = false;
    expect(await told(agencyRoute(get(), params, run))).toEqual([429, { message: "Too many requests. Wait a minute." }]);
  });
});

describe("alertsRoute answers as before", () => {
  const load = () => import("@/lib/server/push/http");
  it("answers", async () => {
    const { alertsRoute, answer } = await load();
    expect(await told(alertsRoute(get(), async (user, body) => answer({ who: user.id, body })))).toEqual([200, { who: "u1", body: null }]);
    expect(mocks.limits).toEqual([]);
    expect(await told(alertsRoute(send('{"a":1}', "PATCH"), async (_user, body) => answer({ body })))).toEqual([200, { body: { a: 1 } }]);
    expect(await told(alertsRoute(new Request(URL_, { method: "DELETE" }), async (_user, body) => answer({ body })))).toEqual([200, { body: null }]);
    expect(mocks.limits).toEqual(["alerts-write:u1", "alerts-write:u1"]);
  });
  it("refuses", async () => {
    const { alertsRoute, answer } = await load(), { AlertsError } = await import("@/lib/server/push/devices");
    const run = async () => answer({});
    expect(await told(alertsRoute(send(big(17 * 1024)), run))).toEqual([413, shown("This is too large to save.")]);
    expect(await told(alertsRoute(send("{"), run))).toEqual([400, shown("This can't be read.")]);
    expect(await told(alertsRoute(get(), async () => { throw new AlertsError("Try another browser."); }))).toEqual([400, shown("Try another browser.")]);
    expect(await told(alertsRoute(get(), async () => { throw new Error("boom"); }))).toEqual([500, { message: "Your alerts couldn't be loaded or saved" }]);
    mocks.allowed = false;
    const limited = await alertsRoute(send("{}"), run);
    expect(limited.headers.get("retry-after")).toBe("30");
    expect(await told(limited)).toEqual([429, { message: "Too many requests -- please slow down." }]);
    mocks.user = { ...person, tenantId: null };
    expect(await told(alertsRoute(get(), run))).toEqual([200, { available: false }]);
    expect(await told(alertsRoute(send("{}"), run))).toEqual([403, { message: "Forbidden" }]);
    mocks.user = null;
    expect(await told(alertsRoute(get(), run))).toEqual([401, { message: "Unauthorized" }]);
  });
});

describe("whatsAppRoute answers as before", () => {
  const load = () => import("@/lib/server/whatsapp/http");
  it("answers", async () => {
    const { whatsAppRoute, readJson } = await load();
    const request = send('{"a":1}');
    expect(await told(whatsAppRoute(request, "Failed", async (user) => ({ who: user.id, body: await readJson(request) })))).toEqual([200, { who: "u1", body: { a: 1 } }]);
    expect(await told(whatsAppRoute(get(), "Failed", async () => undefined))).toEqual([200, { ok: true }]);
    const file = await whatsAppRoute(get(), "Failed", async () => new Response("bytes", { headers: { "Cache-Control": "private, max-age=300" } }));
    expect(file.headers.get("cache-control")).toBe("private, max-age=300");
    expect(await file.text()).toBe("bytes");
  });
  it("refuses", async () => {
    const { whatsAppRoute } = await load(), { WhatsAppError } = await import("@/lib/server/whatsapp/access"), { UsageLimitError } = await import("@/lib/server/usage-limits");
    const fails = (error: Error) => told(whatsAppRoute(get(), "Failed to load WhatsApp", async () => { throw error; }));
    const refusal = new WhatsAppError("CHAT_NOT_FOUND");
    expect(await fails(refusal)).toEqual([refusal.status, shown(refusal.userMessage)]);
    expect(await fails(new UsageLimitError("maxMonthlyMessages" as never, 5, "The month's messages are used up."))).toEqual([409, shown("USAGE_LIMIT_REACHED:maxMonthlyMessages")]);
    expect(await fails(new Error("FORBIDDEN"))).toEqual([403, { message: "Forbidden" }]);
    expect(await fails(new Error("boom"))).toEqual([500, { message: "Failed to load WhatsApp" }]);
    mocks.user = { ...person, tenantId: null };
    expect(await told(whatsAppRoute(get(), "Failed", async () => ({})))).toEqual([403, { message: "Tenant context required" }]);
    mocks.user = null;
    expect(await told(whatsAppRoute(get(), "Failed", async () => ({})))).toEqual([401, { message: "Unauthorized" }]);
  });
});

describe("voiceBotRoute answers as before", () => {
  const load = () => import("@/lib/server/voice-bot-route");
  const ok = async () => NextResponse.json({ ok: true });
  it("answers", async () => {
    const { voiceBotRoute, readJson } = await load();
    const request = send('{"a":1}');
    expect(await told(voiceBotRoute(request, "use", async (user) => NextResponse.json({ who: user.id, body: await readJson(request) })))).toEqual([200, { who: "u1", body: { a: 1 } }]);
  });
  it("refuses", async () => {
    const { voiceBotRoute } = await load();
    const fails = (code: string, extra: object = {}) => told(voiceBotRoute(get(), "use", async () => { throw Object.assign(new Error(code), extra); }));
    expect(await fails("VOICE_BOT_NOT_FOUND")).toEqual([404, { message: "Not found. It may have been archived." }]);
    expect(await fails("VOICE_BOT_CALL_NOT_FOUND")).toEqual([404, { message: "That call wasn't found." }]);
    expect(await fails("VOICE_BOT_NAME_TAKEN")).toEqual([409, shown("Another bot already has this name.")]);
    expect(await fails("VOICE_BOT_CONFIG_INVALID", { issues: [1] })).toEqual([400, { ...shown("Some settings aren't valid. Check the highlighted fields."), issues: [1] }]);
    expect(await fails("VOICE_BOT_CALL_NUMBER_REFUSED", { detail: "Not that country." })).toEqual([400, shown("Not that country.")]);
    expect((await fails("VOICE_BOT_SOURCE_TAKEN", { detail: { source: "Web", botName: "Asha" } }))[0]).toBe(409);
    expect(await fails("boom")).toEqual([500, { message: "The voice bot request failed" }]);
    mocks.botLevel = false;
    expect(await told(voiceBotRoute(get(), "manage", ok))).toEqual([403, { message: "Building voice bots needs the Manage level for Voice bots on your role." }]);
    expect(await told(voiceBotRoute(get(), "use", ok))).toEqual([403, { message: "Your role doesn't allow this." }]);
    mocks.moduleOn = false;
    const off = await told(voiceBotRoute(get(), "use", ok));
    expect([off[0], off[1].code, off[1].module]).toEqual([403, "MODULE_DISABLED", "VOICE_BOT"]);
    mocks.user = null;
    expect(await told(voiceBotRoute(get(), "use", ok))).toEqual([401, { message: "Unauthorized" }]);
  });
});

describe("targetAnswer answers as before", () => {
  const load = () => import("@/lib/server/targets/route");
  it("answers and refuses", async () => {
    const { targetAnswer, bodyOf } = await load(), { TargetError } = await import("@/lib/server/targets/errors");
    const run = (work: () => Promise<unknown>) => told(targetAnswer(get(), work, "Failed to load the targets"));
    expect(await run(async () => ({ a: 1 }))).toEqual([200, { a: 1 }]);
    expect(await run(async () => undefined)).toEqual([200, { ok: true }]);
    expect(await run(async () => { throw new TargetError("Give it a name.", "name"); })).toEqual([400, { ...shown("Give it a name."), part: "name" }]);
    expect(await run(async () => { throw new TargetError("Too late.", null, 409); })).toEqual([409, { ...shown("Too late."), part: null }]);
    expect(await run(async () => bodyOf(send("nothing")))).toEqual([400, { ...shown("Nothing was sent. Try again."), part: null }]);
    expect(await run(async () => { throw new Error("UNAUTHORIZED"); })).toEqual([401, { message: "Unauthorized" }]);
    expect(await run(async () => { throw new Error("FORBIDDEN"); })).toEqual([403, { message: "Forbidden" }]);
    expect(await run(async () => { throw new Error("TENANT_CONTEXT_REQUIRED"); })).toEqual([404, { message: "Open a workspace first" }]);
    expect(await run(async () => { throw new Error("boom"); })).toEqual([500, { message: "Failed to load the targets" }]);
  });
});

describe("the invitation routes answer as before", () => {
  const load = () => import("@/app/api/admin/users/[id]/invitation/route");
  const of = (id: string) => ({ params: Promise.resolve({ id }) });
  it("answers and refuses", async () => {
    const { POST, DELETE } = await load();
    expect(await told(POST(send(""), of("p1")))).toEqual([200, { invitation: { id: "p1" } }]);
    expect(await told(DELETE(new Request(URL_, { method: "DELETE" }), of("p1")))).toEqual([200, { revoked: "p1" }]);
    expect(await told(POST(send(""), of("gone")))).toEqual([404, { message: "User not found" }]);
    expect(await told(POST(send(""), of("broken")))).toEqual([500, { message: "Failed to resend the invitation" }]);
    mocks.user = { ...admin, tenantId: null };
    expect(await told(POST(send(""), of("p1")))).toEqual([400, { message: "A tenant context is required" }]);
    mocks.user = person;
    expect(await told(POST(send(""), of("p1")))).toEqual([403, { message: "Forbidden" }]);
    mocks.user = null;
    expect(await told(DELETE(new Request(URL_, { method: "DELETE" }), of("p1")))).toEqual([401, { message: "Unauthorized" }]);
  });
});

describe("the platform settings routes answer as before", () => {
  const load = () => import("@/app/api/platform-admin/settings/route");
  it("answers and refuses", async () => {
    const { GET, PUT } = await load();
    expect(await told(GET(get()))).toEqual([403, { message: "Forbidden" }]);
    mocks.user = { id: "p1", tenantId: null, isPlatformAdmin: true };
    const shownSettings = await GET(get());
    expect(shownSettings.headers.get("cache-control")).toBe("no-store");
    expect(await told(shownSettings)).toEqual([200, { a: 1 }]);
    expect(await told(PUT(send('{"b":2}', "PUT")))).toEqual([200, { by: "p1", body: { b: 2 } }]);
    expect(await told(PUT(send('{"old":1}', "PUT")))).toEqual([409, shown("Somebody else saved this.")]);
    expect(await told(PUT(send('{"broken":1}', "PUT")))).toEqual([500, { message: "Failed to save the platform settings" }]);
    mocks.user = { ...mocks.user, isImpersonating: true };
    expect((await told(GET(get())))[0]).toBe(403);
    mocks.user = null;
    expect(await told(GET(get()))).toEqual([401, { message: "Unauthorized" }]);
  });
});
