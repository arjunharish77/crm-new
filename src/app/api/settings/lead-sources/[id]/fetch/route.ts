import { adminRoute } from "@/lib/server/capture/http";
import { fetchWeek } from "@/lib/server/capture/meta";
import { readSource } from "@/lib/server/capture/sources";

/** Looks for the leads of the last seven days that didn't come by themselves. */
export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) => adminRoute(request, async (user) => {
  const source = await readSource(user.tenantId, (await params).id);
  if (!source || source.archivedAt || source.kind !== "META") throw new Error("SOURCE_NOT_FOUND");
  return { found: await fetchWeek(source) };
}, { slow: true });
