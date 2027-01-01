import { requireTenantAdmin } from "@/lib/server/auth";
import { TargetError } from "@/lib/server/targets/errors";
import { bodyOf, dayOf, periodOf, targetAnswer } from "@/lib/server/targets/route";
import { copyLastPeriod, setNumbers, targetNumbers } from "@/lib/server/targets/store";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  return targetAnswer(request, async () => {
    const asked = new URL(request.url).searchParams;
    return targetNumbers(await requireTenantAdmin(request), (await params).id, periodOf(asked.get("period")), dayOf(asked.get("start")));
  }, "Failed to load the numbers");
}

export async function PUT(request: Request, { params }: Params) {
  return targetAnswer(request, async () => ({ saved: await setNumbers(await requireTenantAdmin(request), (await params).id, (await bodyOf(request)).numbers) }), "Failed to save the numbers");
}

/** Copies what was typed for the week or month before. */
export async function POST(request: Request, { params }: Params) {
  return targetAnswer(request, async () => {
    const user = await requireTenantAdmin(request);
    const body = await bodyOf(request);
    const [type, start] = [periodOf(body.periodType), dayOf(body.periodStart)];
    if (!type || !start) throw new TargetError("Choose a week or month first.", "numbers");
    return { saved: await copyLastPeriod(user, (await params).id, type, start) };
  }, "Failed to copy the numbers");
}
