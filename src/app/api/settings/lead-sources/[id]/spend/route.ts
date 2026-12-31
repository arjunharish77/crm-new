import { adminRoute } from "@/lib/server/capture/http";
import { addSpend, listSpend, workspaceCurrency } from "@/lib/server/capture/spend";

type Params = { params: Promise<{ id: string }> };
export const GET = (request: Request, { params }: Params) => adminRoute(request, async (user) => ({ spend: await listSpend(user.tenantId, (await params).id), currency: await workspaceCurrency(user.tenantId) }));
export const POST = (request: Request, { params }: Params) => adminRoute(request, async (user, body) => {
  const { id } = await params;
  await addSpend(user, id, body);
  return { spend: await listSpend(user.tenantId, id) };
});
