import { after, NextResponse } from "next/server";
import { z } from "zod";
import { askForLink } from "@/lib/server/capture/agency-page";
import { captureFailed } from "@/lib/server/capture/http";
import { tooManyRequests, userMessage } from "@/lib/server/http";
import { checkRateLimit, clientIpFromRequest } from "@/lib/server/rate-limit";
import { hashOf } from "@/lib/server/capture/sources";
import { readAtMost } from "@/lib/server/read-at-most";

/** Emails a sign-in link. The answer, and how long it takes, don't tell whether the address belongs to an agency. */
export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  try {
    const { sourceId } = await params, text = await readAtMost(request, 4096);
    let body: unknown = null;
    try { body = JSON.parse(text ?? ""); } catch { /* the check below says it */ }
    const email = z.object({ email: z.string().trim().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/) }).safeParse(body).data?.email.toLowerCase();
    if (!email || !/^[0-9a-f-]{36}$/.test(sourceId)) return userMessage("Enter your email address.");
    const [here, address] = await Promise.all([
      checkRateLimit({ key: `agency-link-ip:${clientIpFromRequest(request)}`, limit: 20, windowSeconds: 3600 }),
      checkRateLimit({ key: `agency-link:${sourceId}:${hashOf(email)}`, limit: 5, windowSeconds: 3600 }),
    ]);
    if (!here.allowed || !address.allowed) return tooManyRequests("Too many links were asked for. Try again in an hour.", Math.max(here.resetSeconds, address.resetSeconds));
    after(() => askForLink(sourceId, email).catch(() => undefined));
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return captureFailed(error); }
}
