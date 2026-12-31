import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { AlertsError } from "@/lib/server/push/devices";
import { checkRateLimit, RateLimitExceededError } from "@/lib/server/rate-limit";
import { readAtMost } from "@/lib/server/read-at-most";

type Me = Awaited<ReturnType<typeof requireCurrentUser>> & { tenantId: string };
export const GONE = "This device isn't on your list any more.";
export const answer = (body: unknown) => NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });

/** A request about the person's own devices. While somebody is signed in as another person, auth.ts lets them only look. */
export async function alertsRoute(request: Request, run: (user: Me, body: unknown) => Promise<NextResponse>): Promise<NextResponse> {
  try {
    const user = await requireCurrentUser(request), reads = request.method === "GET";
    // A Super Admin without a workspace has no alerts.
    if (!user.tenantId) return reads ? answer({ available: false }) : forbidden();
    if (reads) return await run(user as Me, null);
    const limit = await checkRateLimit({ key: `alerts-write:${user.id}`, limit: 60, windowSeconds: 600 });
    if (!limit.allowed) throw new RateLimitExceededError(limit.resetSeconds);
    const text = await readAtMost(request, 16 * 1024);
    if (text === null) return userMessage("This is too large to save.", 413);
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { return userMessage("This can't be read."); }
    return await run(user as Me, body);
  } catch (error) {
    if (error instanceof AlertsError) return userMessage(error.message);
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Your alerts couldn't be loaded or saved", error);
  }
}
