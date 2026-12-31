import { z } from "zod";
import { adminRoute } from "@/lib/server/capture/http";
import { processNow, tryAgain } from "@/lib/server/capture/intake";
import "@/lib/server/capture/meta";

/** Tries what was refused again: one row now, or all of them in the next minute. */
export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) => adminRoute(request, async (user, body) => {
  const eventId = z.object({ eventId: z.string().max(100).nullable() }).safeParse(body).data?.eventId ?? null;
  const count = await tryAgain(user.tenantId, (await params).id, eventId);
  if (!eventId || !count) return { count };
  const done = await processNow(user.tenantId, eventId);
  return { count, state: done.state, reason: done.state === "REFUSED" ? done.reason : null };
});
