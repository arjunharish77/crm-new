import { listConnections, readConnection } from "@/lib/server/capture/connections";
import { adminRoute } from "@/lib/server/capture/http";
import { switchHookOn } from "@/lib/server/capture/meta";

/** Asks Meta once more to post new leads to the CRM. */
export const POST = (request: Request, { params }: { params: Promise<{ connectionId: string }> }) => adminRoute(request, async (user) => {
  const connection = await readConnection(user.tenantId, (await params).connectionId);
  if (!connection || connection.kind !== "META") throw new Error("CONNECTION_NOT_FOUND");
  await switchHookOn(connection);
  return { connections: await listConnections(user.tenantId) };
}, { slow: true });
