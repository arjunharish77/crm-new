import { requireTenantAdmin } from "@/lib/server/auth";
import { bodyOf, targetAnswer } from "@/lib/server/targets/route";
import { archiveTarget, getTarget, updateTarget } from "@/lib/server/targets/store";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  return targetAnswer(request, async () => getTarget(await requireTenantAdmin(request), (await params).id), "Failed to load the target");
}

export async function PATCH(request: Request, { params }: Params) {
  return targetAnswer(request, async () => updateTarget(await requireTenantAdmin(request), (await params).id, await bodyOf(request)), "Failed to save the target");
}

export async function DELETE(request: Request, { params }: Params) {
  return targetAnswer(request, async () => archiveTarget(await requireTenantAdmin(request), (await params).id), "Failed to delete the target");
}
