import type { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { SourceError } from "@/lib/server/capture/sources";
import { conflict, forbidden, notFound, serverError, tooManyRequests, unauthorized, userMessage } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { Answered, route } from "@/lib/server/route";

// What the routes of the lead sources have in common. Settings: tenant admins. The agency's page: see agencyRoute.

export type CaptureAdmin = Awaited<ReturnType<typeof requireTenantAdmin>> & { tenantId: string };

export const FAILED = "The lead sources couldn't be loaded or saved";
export function captureFailed(error: unknown): NextResponse {
  if (error instanceof SourceError) return userMessage(error.message);
  const message = error instanceof Error ? error.message : "";
  if (message === "UNAUTHORIZED") return unauthorized();
  if (message === "FORBIDDEN") return forbidden();
  if (["SOURCE_NOT_FOUND", "CONNECTION_NOT_FOUND", "CONTACT_NOT_FOUND", "UPLOAD_NOT_FOUND", "SPEND_NOT_FOUND"].includes(message)) return notFound("This isn't there any more. Reload the page.");
  if (message === "SOURCE_STALE") return conflict("Somebody else changed this source. Reload the page, then make your change again.");
  return serverError(FAILED, error);
}

/** A request of a tenant admin. `slow`: it asks Meta or Google, so not too often. */
export function adminRoute(request: Request, run: (user: CaptureAdmin, body: any) => Promise<unknown>, options: { slow?: boolean; maxBytes?: number } = {}): Promise<Response> {
  const guard = async () => {
    const user = await requireTenantAdmin(request);
    if (options.slow && user.tenantId) {
      const limit = await checkRateLimit({ key: `capture-ask:${user.tenantId}`, limit: 60, windowSeconds: 300 });
      if (!limit.allowed) throw new Answered(tooManyRequests("Wait a few minutes, then try again.", limit.resetSeconds));
    }
    return user as CaptureAdmin;
  };
  return route({
    guard, workspace: "Select a workspace first", body: request.method === "DELETE" ? undefined : "json", maxBytes: options.maxBytes ?? 512 * 1024,
    words: { tooLarge: "This is too large to save." }, failed: FAILED, onError: captureFailed,
  }, ({ user, body }) => run(user, body))(request);
}
