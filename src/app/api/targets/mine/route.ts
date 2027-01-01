import { requireCurrentUser } from "@/lib/server/auth";
import { myTargets } from "@/lib/server/targets/progress";
import { targetAnswer } from "@/lib/server/targets/route";

export async function GET(request: Request) {
  return targetAnswer(request, async () => myTargets(await requireCurrentUser(request)), "Failed to load your targets");
}
