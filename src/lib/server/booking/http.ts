import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/server/auth";
import { forbidden, tooManyRequests, unauthorized } from "@/lib/server/http";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { checkRateLimit, clientIpFromRequest } from "@/lib/server/rate-limit";
import { readAtMost } from "@/lib/server/read-at-most";
import { BookingError, publicFailed, staffFailed } from "./errors";
import { connectionOf } from "./limits";
import { isBookingAdmin, type BookingUser } from "./pages";

// What the routes of booking have in common.

const PRIVATE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" };
async function bodyOf(request: Request, maxBytes: number): Promise<unknown> {
  if (request.method === "GET" || request.method === "DELETE") return null;
  const text = await readAtMost(request, maxBytes);
  if (text === null) throw new BookingError("This is too large.", 413);
  try { return text ? JSON.parse(text) : null; } catch { throw new BookingError("This can't be read."); }
}

/** A request of somebody of the workspace. `admin`: only for those who may change the Calling settings. */
export async function staffRoute(request: Request, run: (user: BookingUser, body: unknown) => Promise<unknown>, options: { admin?: boolean } = {}): Promise<NextResponse> {
  try {
    const user = (await getCurrentUser(request)) as unknown as BookingUser | null;
    if (!user) return unauthorized();
    if (!user.tenantId) return forbidden("Open a workspace first.");
    await assertTenantModule(user, "TELEPHONY");
    if (options.admin && !isBookingAdmin(user)) return forbidden();
    const answer = await run(user, await bodyOf(request, 64 * 1024));
    return NextResponse.json(answer ?? { ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return staffFailed(error); }
}

/** A request from anybody. `slow`: it writes or sends something, so not too often from one connection. `times`: it looks through calendars. */
export async function publicRoute(request: Request, run: (body: unknown, ip: string) => Promise<unknown>, options: { slow?: string; times?: boolean } = {}): Promise<NextResponse> {
  try {
    const ip = connectionOf(clientIpFromRequest(request)), isWrite = request.method !== "GET";
    // The cross-site check of the CRM leaves public routes out. This one is only ever used by our own page.
    if (isWrite && request.headers.get("sec-fetch-site") === "cross-site") return forbidden();
    const limits = [{ key: `booking:${isWrite ? "write" : "read"}:${ip}`, limit: isWrite ? 60 : 180, windowSeconds: 60 }, ...(options.slow ? [{ key: `booking:${options.slow}:${ip}`, limit: 30, windowSeconds: 600 }] : []), ...(options.times ? [{ key: `booking:times:${ip}`, limit: 40, windowSeconds: 60 }] : [])];
    for (const limit of limits) {
      const answer = await checkRateLimit(limit);
      if (!answer.allowed) return tooManyRequests("Too many requests. Wait a few minutes, then try again.", answer.resetSeconds);
    }
    const answer = await run(await bodyOf(request, 16 * 1024), ip);
    if (!(answer instanceof NextResponse)) return NextResponse.json(answer ?? { ok: true }, { headers: PRIVATE });
    for (const [name, value] of Object.entries(PRIVATE)) answer.headers.set(name, value);
    return answer;
  } catch (error) { return publicFailed(error); }
}

export const LINK_COOKIE = "booking_link", CODE_COOKIE = "booking_code";
/** Only sent to this page's own routes: two pages in one browser don't get in each other's way. */
export const bookingCookie = (slug: string, maxAge: number) => ({ httpOnly: true, sameSite: "strict" as const, secure: process.env.NODE_ENV === "production", path: `/api/public/booking/${slug}`, maxAge });
