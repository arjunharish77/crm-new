import { DESIGN_RECORDS } from "@/lib/designed-report";
import { requireTenantAdmin } from "@/lib/server/auth";
import { targetChoices, targetFields } from "@/lib/server/targets/choices";
import { targetAnswer } from "@/lib/server/targets/route";

/** What the target window offers. `?records=lead`: the fields a custom target of those records can use. */
export async function GET(request: Request) {
  return targetAnswer(request, async () => {
    const user = await requireTenantAdmin(request);
    const records = DESIGN_RECORDS.find((kind) => kind === new URL(request.url).searchParams.get("records"));
    return records ? targetFields(user, records) : targetChoices(user);
  }, "Failed to load the choices");
}
