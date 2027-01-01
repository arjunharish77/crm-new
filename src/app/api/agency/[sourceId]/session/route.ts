import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { AGENCY_COOKIE, signIn, signOut, visitor } from "@/lib/server/capture/agency-page";
import { captureFailed } from "@/lib/server/capture/http";
import { tooManyRequests, userMessage } from "@/lib/server/http";
import { checkRateLimit, connectionFromRequest } from "@/lib/server/rate-limit";
import { readAtMost } from "@/lib/server/read-at-most";

type Params = { params: Promise<{ sourceId: string }> };
// Only for this agency's own address: two agencies' pages in one browser don't sign each other out.
const cookie = (sourceId: string, maxAge: number) => ({ httpOnly: true, sameSite: "strict" as const, secure: process.env.NODE_ENV === "production", path: `/api/agency/${sourceId}`, maxAge });

/** Changes the emailed link into a sign-in. The person presses a button for it, so that a mail scanner that opens links doesn't use it up. */
export async function POST(request: Request, { params }: Params) {
  try {
    const { sourceId } = await params, limit = await checkRateLimit({ key: `agency-in:${connectionFromRequest(request)}`, limit: 60, windowSeconds: 3600 });
    if (!limit.allowed) return tooManyRequests("Too many tries. Wait an hour.", limit.resetSeconds);
    const text = await readAtMost(request, 4096);
    let body: unknown = null;
    try { body = JSON.parse(text ?? ""); } catch { /* the check below says it */ }
    const token = z.object({ token: z.string().max(100) }).safeParse(body).data?.token, session = token ? await signIn(sourceId, token) : null;
    if (!session) return userMessage("This link was used already or is too old. Ask for a new one below.");
    const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    response.cookies.set(AGENCY_COOKIE, session.session, cookie(sourceId, session.maxAge));
    return response;
  } catch (error) { return captureFailed(error); }
}
export async function DELETE(_request: Request, { params }: Params) {
  try {
    const { sourceId } = await params, session = (await cookies()).get(AGENCY_COOKIE)?.value, who = await visitor(sourceId, session);
    if (who && session) await signOut(who.source, session);
    const response = NextResponse.json({ ok: true });
    response.cookies.set(AGENCY_COOKIE, "", cookie(sourceId, 0));
    return response;
  } catch (error) { return captureFailed(error); }
}
