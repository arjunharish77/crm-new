import { NextResponse } from "next/server";
import { bookingCookie, CODE_COOKIE, publicRoute } from "@/lib/server/booking/http";
import { sendCode } from "@/lib/server/booking/visitor";

/** Sends a code. The answer never says whether anybody here knows the address. */
export const POST = (request: Request, { params }: { params: Promise<{ slug: string }> }) =>
  publicRoute(request, async (body, ip) => {
    const slug = (await params).slug.toLowerCase(), challenge = await sendCode(slug, body, ip), response = NextResponse.json({ ok: true });
    response.cookies.set(CODE_COOKIE, challenge, bookingCookie(slug, 45 * 60));
    return response;
  }, { slow: "code" });
