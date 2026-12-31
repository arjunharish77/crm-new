import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { AGENCY_COOKIE, visitor, type Visitor } from "@/lib/server/capture/agency-page";
import { captureFailed } from "@/lib/server/capture/http";
import { tooManyRequests, userMessage } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { readAtMost } from "@/lib/server/read-at-most";

const PRIVATE = { "Cache-Control": "no-store" };
/** A request of somebody signed in to an agency's page: always about the one source in the address, inside its workspace. */
export async function agencyRoute(request: Request, params: Promise<{ sourceId: string }>, run: (who: Visitor, body: any) => Promise<unknown>, maxBytes = 256 * 1024): Promise<NextResponse> {
  try {
    const { sourceId } = await params, who = await visitor(sourceId, (await cookies()).get(AGENCY_COOKIE)?.value);
    if (!who) return NextResponse.json({ message: "Sign in again." }, { status: 401, headers: PRIVATE });
    const limit = await checkRateLimit({ key: `agency:${who.contact.id}`, limit: 240, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many requests. Wait a minute.", limit.resetSeconds);
    let body: unknown = null;
    if (request.method !== "GET") {
      const text = await readAtMost(request, maxBytes);
      if (text === null) return userMessage("This is too large.", 413);
      try { body = text ? JSON.parse(text) : null; } catch { return userMessage("This can't be read."); }
    }
    return NextResponse.json(await runInWorkspace(who.source.tenantId, () => run(who, body)) ?? { ok: true }, { headers: PRIVATE });
  } catch (error) { return captureFailed(error); }
}
