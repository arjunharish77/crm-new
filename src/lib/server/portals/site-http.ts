import { NextResponse } from "next/server";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { PortalError, siteErrorResponse } from "./errors";
import { assertOpen, CODE_COOKIE, requireSitePerson, SESSION_COOKIE, siteContext, type AccountRow, type SiteContext } from "./site";
import { STAFF_COOKIE } from "./staff-session";

// How the routes of a portal's own address answer: same words for every failure, nothing kept by a browser or a
// middleman, and the two cookies, which no script of the page can read.

type Params = Record<string, string>;
export type SiteCall = { request: Request; site: SiteContext; ip: string; userAgent: string | null; url: URL; params: Params };
export type PersonCall = SiteCall & { account: AccountRow };
type RouteContext = { params: Promise<Params> };

export const reply = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
const answer = (value: unknown) => (value instanceof Response ? value : reply(value ?? { ok: true }));
const about = (request: Request) => ({ request, ip: clientIpFromHeaders(request.headers) || "unknown", userAgent: request.headers.get("user-agent")?.slice(0, 300) ?? null, url: new URL(request.url) });

async function notTooMany(site: SiteContext, who: string, limit: number) {
  if (!(await checkRateLimit({ key: `portal:${site.portalId}:${who}`, limit, windowSeconds: 300 })).allowed) throw new PortalError("That was a lot at once. Please wait a minute and try again.", 429, { code: "SLOW_DOWN" });
}
/** Open to every visitor of a live portal, and to the testers on staging. */
export const openRoute = (work: (call: SiteCall) => Promise<unknown>, limit = 600) => siteRoute(async (call) => { await assertOpen(call.site, call.request.headers); return work(call); }, limit);
/** Open to everybody who knows the address, on staging too: signing in, and the files a page is drawn with. */
export const siteRoute = (work: (call: SiteCall) => Promise<unknown>, limit = 600) => async (request: Request, context: RouteContext) => {
  try {
    const site = await siteContext(request), call = about(request);
    await notTooMany(site, `ip:${call.ip}`, limit);
    return answer(await work({ ...call, site, params: await context.params }));
  } catch (error) { return siteErrorResponse(error); }
};
/** For the signed-in person, on their own things. */
export const personRoute = (work: (call: PersonCall) => Promise<unknown>, limit = 900) => async (request: Request, context: RouteContext) => {
  try {
    const { site, account } = await requireSitePerson(request), call = about(request);
    await notTooMany(site, account.staff ? `staff:${account.staff.id}` : `person:${account.id}`, limit);
    return answer(await work({ ...call, site, account, params: await context.params }));
  } catch (error) { return siteErrorResponse(error); }
};

const base = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;
export function withSession(response: NextResponse, session: { token: string; days: number } | null) {
  response.cookies.set(SESSION_COOKIE, session?.token ?? "", { ...base, maxAge: session ? session.days * 86400 : 0 });
  return withCode(response, null);
}
/** The staff member's own cookie: what else this browser is signed in with stays as it is. */
export function withStaff(response: NextResponse, session: { token: string; minutes: number } | null) {
  response.cookies.set(STAFF_COOKIE, session?.token ?? "", { ...base, maxAge: session ? session.minutes * 60 : 0 });
  return response;
}
export function withCode(response: NextResponse, challenge: string | null) {
  response.cookies.set(CODE_COOKIE, challenge ?? "", { ...base, maxAge: challenge ? 1800 : 0 });
  return response;
}
