import { requireInternalUser } from "@/lib/server/auth";
import { targetPage } from "@/lib/server/targets/progress";
import { dayOf, periodOf, targetAnswer } from "@/lib/server/targets/route";

/** One week or month of a target: the people and teams this person may see. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return targetAnswer(request, async () => {
    const asked = new URL(request.url).searchParams;
    return targetPage(await requireInternalUser(request), (await params).id, periodOf(asked.get("period")), dayOf(asked.get("start")));
  }, "Failed to load the target");
}
