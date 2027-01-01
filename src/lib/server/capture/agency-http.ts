import { cookies } from "next/headers";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { AGENCY_COOKIE, visitor, type Visitor } from "@/lib/server/capture/agency-page";
import { captureFailed, FAILED } from "@/lib/server/capture/http";
import { tooManyRequests, unauthorized } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { Answered, route } from "@/lib/server/route";

/** A request of somebody signed in to an agency's page: always about the one source in the address, inside its workspace. */
export function agencyRoute(request: Request, params: Promise<{ sourceId: string }>, run: (who: Visitor, body: any) => Promise<unknown>, maxBytes = 256 * 1024): Promise<Response> {
  const guard = async () => {
    const { sourceId } = await params, who = await visitor(sourceId, (await cookies()).get(AGENCY_COOKIE)?.value);
    if (!who) throw new Answered(unauthorized("Sign in again."));
    const limit = await checkRateLimit({ key: `agency:${who.contact.id}`, limit: 240, windowSeconds: 60 });
    if (!limit.allowed) throw new Answered(tooManyRequests("Too many requests. Wait a minute.", limit.resetSeconds));
    return who;
  };
  return route({ guard, body: "json", maxBytes, words: { tooLarge: "This is too large." }, failed: FAILED, onError: captureFailed }, ({ user: who, body }) => runInWorkspace(who.source.tenantId, () => run(who, body)))(request);
}
