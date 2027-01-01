import { requireTenantAdmin } from "@/lib/server/auth";
import { checkTargetDefinition } from "@/lib/server/targets/definition";
import { TargetError } from "@/lib/server/targets/errors";
import { previewTarget } from "@/lib/server/targets/records";
import { bodyOf, dayOf, periodOf, targetAnswer } from "@/lib/server/targets/route";
import { periodEnd, periodStart } from "@/lib/targets";

/** What a target would count in one week or month, before it is saved. */
export async function POST(request: Request) {
  return targetAnswer(request, async () => {
    const user = await requireTenantAdmin(request);
    const body = await bodyOf(request);
    const [type, day] = [periodOf(body.periodType), dayOf(body.day)];
    if (!type || !day) throw new TargetError("Choose a week or month first.");
    const start = periodStart(day, type);
    return previewTarget(user, await checkTargetDefinition(user, body.definition), start, periodEnd(start, type));
  }, "Failed to count this");
}
