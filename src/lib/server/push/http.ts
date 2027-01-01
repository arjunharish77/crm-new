import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { forbidden, userMessage } from "@/lib/server/http";
import { AlertsError } from "@/lib/server/push/devices";
import { checkRateLimit, RateLimitExceededError } from "@/lib/server/rate-limit";
import { Answered, route } from "@/lib/server/route";

type Me = Awaited<ReturnType<typeof requireCurrentUser>> & { tenantId: string };
export const GONE = "This device isn't on your list any more.";
export const answer = (body: unknown) => NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });

/** A request about the person's own devices. While somebody is signed in as another person, auth.ts lets them only look. */
export function alertsRoute(request: Request, run: (user: Me, body: unknown) => Promise<NextResponse>): Promise<Response> {
  const guard = async () => {
    const user = await requireCurrentUser(request), reads = request.method === "GET";
    // A Super Admin without a workspace has no alerts.
    if (!user.tenantId) throw new Answered(reads ? answer({ available: false }) : forbidden());
    if (reads) return user as Me;
    const limit = await checkRateLimit({ key: `alerts-write:${user.id}`, limit: 60, windowSeconds: 600 });
    if (!limit.allowed) throw new RateLimitExceededError(limit.resetSeconds);
    return user as Me;
  };
  return route({
    guard, body: "json", maxBytes: 16 * 1024, words: { tooLarge: "This is too large to save." }, failed: "Your alerts couldn't be loaded or saved",
    onError: (error) => (error instanceof AlertsError ? userMessage(error.message) : null),
  }, ({ user, body }) => run(user, body))(request);
}
