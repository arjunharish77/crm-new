import { requireTenantAdmin } from "@/lib/server/auth";
import { targetAnswer } from "@/lib/server/targets/route";
import { restoreTarget } from "@/lib/server/targets/store";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return targetAnswer(request, async () => restoreTarget(await requireTenantAdmin(request), (await params).id), "Failed to restore the target");
}
