import { adminRoute } from "@/lib/server/capture/http";
import { newSourceKey, showSource } from "@/lib/server/capture/sources";

/** A new key, given back this once. */
export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) => adminRoute(request, async (user) => {
  const { id } = await params, { key } = await newSourceKey(user, id);
  return { key, source: await showSource(user.tenantId, id) };
});
