import { z } from "zod";
import { adminRoute } from "@/lib/server/capture/http";
import { createSource, listSources, showSource, SourceError, sourceOptions } from "@/lib/server/capture/sources";
import { followPageOf } from "@/lib/server/capture/meta-setup";

// Settings › Integrations › Lead sources.
export const GET = (request: Request) => adminRoute(request, async (user) => {
  const [sources, options] = await Promise.all([listSources(user.tenantId), sourceOptions(user.tenantId)]);
  return { sources, options };
});

const input = z.object({ kind: z.enum(["META", "GOOGLE_ADS", "AGENCY"]), name: z.string().max(200), isActive: z.boolean().default(true), connectionId: z.string().max(100).nullable().default(null), settings: z.unknown() }).strict();
export const POST = (request: Request) => adminRoute(request, async (user, body) => {
  const parsed = input.safeParse(body);
  if (!parsed.success) throw new SourceError("This source can't be saved.");
  const id = await createSource(user, parsed.data);
  const note = await followPageOf(user.tenantId, id);
  return { source: await showSource(user.tenantId, id), note };
});
