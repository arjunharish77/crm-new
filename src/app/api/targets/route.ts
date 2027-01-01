import { requireTenantAdmin } from "@/lib/server/auth";
import { bodyOf, targetAnswer } from "@/lib/server/targets/route";
import { createTarget, listTargets } from "@/lib/server/targets/store";

export async function GET(request: Request) {
  return targetAnswer(request, async () => {
    const user = await requireTenantAdmin(request);
    return listTargets(user, { archived: new URL(request.url).searchParams.get("archived") === "true" });
  }, "Failed to load the targets");
}

export async function POST(request: Request) {
  return targetAnswer(request, async () => createTarget(await requireTenantAdmin(request), await bodyOf(request)), "Failed to add the target");
}
