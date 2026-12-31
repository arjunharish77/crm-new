import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { SourceError } from "@/lib/server/capture/sources";
import { conflict, forbidden, notFound, serverError, tooManyRequests, unauthorized, userMessage } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { readAtMost } from "@/lib/server/read-at-most";

// What the routes of the lead sources have in common. Settings: tenant admins. The agency's page: see agencyRoute.

export type CaptureAdmin = Awaited<ReturnType<typeof requireTenantAdmin>> & { tenantId: string };

export function captureFailed(error: unknown): NextResponse {
  if (error instanceof SourceError) return userMessage(error.message);
  const message = error instanceof Error ? error.message : "";
  if (message === "UNAUTHORIZED") return unauthorized();
  if (message === "FORBIDDEN") return forbidden();
  if (["SOURCE_NOT_FOUND", "CONNECTION_NOT_FOUND", "CONTACT_NOT_FOUND", "UPLOAD_NOT_FOUND", "SPEND_NOT_FOUND"].includes(message)) return notFound("This isn't there any more. Reload the page.");
  if (message === "SOURCE_STALE") return conflict("Somebody else changed this source. Reload the page, then make your change again.");
  return serverError("The lead sources couldn't be loaded or saved", error);
}

/** A request of a tenant admin. `slow`: it asks Meta or Google, so not too often. */
export async function adminRoute(request: Request, run: (user: CaptureAdmin, body: any) => Promise<unknown>, options: { slow?: boolean; maxBytes?: number } = {}): Promise<NextResponse> {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Select a workspace first");
    if (options.slow) {
      const limit = await checkRateLimit({ key: `capture-ask:${user.tenantId}`, limit: 60, windowSeconds: 300 });
      if (!limit.allowed) return tooManyRequests("Wait a few minutes, then try again.", limit.resetSeconds);
    }
    let body: unknown = null;
    if (request.method !== "GET" && request.method !== "DELETE") {
      const text = await readAtMost(request, options.maxBytes ?? 512 * 1024);
      if (text === null) return userMessage("This is too large to save.", 413);
      try { body = text ? JSON.parse(text) : null; } catch { return userMessage("This can't be read."); }
    }
    const answer = await run(user as CaptureAdmin, body);
    return answer instanceof NextResponse ? answer : NextResponse.json(answer ?? { ok: true });
  } catch (error) { return captureFailed(error); }
}
