import { NextResponse } from "next/server";
import { bookingCookie, LINK_COOKIE, publicRoute } from "@/lib/server/booking/http";
import { openLink } from "@/lib/server/booking/visitor";

/** The link we sent, out of the address bar and into a cookie. One that has ended leaves the page as it is for everybody. */
export const POST = (request: Request, { params }: { params: Promise<{ slug: string }> }) =>
  publicRoute(request, async (body) => {
    const link = await openLink((await params).slug, (body as { token?: unknown } | null)?.token), response = NextResponse.json({ ok: !!link });
    if (link) response.cookies.set(LINK_COOKIE, link.token, bookingCookie(link.slug, link.maxAge));
    return response;
  }, { slow: "link" });
