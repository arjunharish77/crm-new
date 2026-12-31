import { adminRoute } from "@/lib/server/capture/http";
import { listSpend, removeSpend } from "@/lib/server/capture/spend";

export const DELETE = (request: Request, { params }: { params: Promise<{ id: string; spendId: string }> }) => adminRoute(request, async (user) => {
  const { id, spendId } = await params;
  await removeSpend(user, id, spendId);
  return { spend: await listSpend(user.tenantId, id) };
});
