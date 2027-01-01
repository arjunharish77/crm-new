import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/server/auth";
import { forbidden, tooManyRequests } from "@/lib/server/http";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { checkRateLimit, connectionFromRequest } from "@/lib/server/rate-limit";
import { readAtMost } from "@/lib/server/read-at-most";
import { route } from "@/lib/server/route";
import { BookingError, publicFailed, staffFailed } from "./errors";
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
export function staffRoute(request: Request, run: (user: BookingUser, body: unknown) => Promise<unknown>, options: { admin?: boolean } = {}): Promise<Response> {
  const guard = async () => {
    const user = (await getCurrentUser(request)) as unknown as BookingUser | null;
    if (!user) throw new Error("UNAUTHORIZED");
    if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
    await assertTenantModule(user, "TELEPHONY");
    if (options.admin && !isBookingAdmin(user)) throw new Error("FORBIDDEN");
    return user;
  };
  return route({ guard, body: request.method === "DELETE" ? undefined : "json", maxBytes: 64 * 1024, words: { tooLarge: "This is too large." }, failed: "The bookings couldn't be loaded or saved", onError: staffFailed }, ({ user, body }) => run(user, body))(request);
}

/** A request from anybody. `slow`: it writes or sends something, so not too often from one connection. `times`: it looks through calendars. */
export async function publicRoute(request: Request, run: (body: unknown, ip: string) => Promise<unknown>, options: { slow?: string; times?: boolean } = {}): Promise<NextResponse> {
  try {
    const ip = connectionFromRequest(request), isWrite = request.method !== "GET";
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
