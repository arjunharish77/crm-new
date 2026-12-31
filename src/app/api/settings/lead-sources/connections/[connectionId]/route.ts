import { z } from "zod";
import { listConnections, removeConnection } from "@/lib/server/capture/connections";
import { adminRoute } from "@/lib/server/capture/http";
import { connect } from "@/lib/server/capture/meta-setup";
import { SourceError } from "@/lib/server/capture/sources";

type Params = { params: Promise<{ connectionId: string }> };
const input = z.object({ kind: z.enum(["META", "GOOGLE_ADS"]), name: z.string().max(200), appId: z.string().max(40).optional(), clientId: z.string().max(300).optional(), managerId: z.string().max(40).optional(), keys: z.record(z.string().max(40), z.string().max(2000)).default({}) }).strict();
export const PUT = (request: Request, { params }: Params) => adminRoute(request, async (user, body) => {
  const parsed = input.safeParse(body);
  if (!parsed.success) throw new SourceError("Check the fields and try again.");
  return connect(user, (await params).connectionId, parsed.data);
}, { slow: true });
export const DELETE = (request: Request, { params }: Params) => adminRoute(request, async (user) => {
  await removeConnection(user, (await params).connectionId);
  return { connections: await listConnections(user.tenantId) };
});
