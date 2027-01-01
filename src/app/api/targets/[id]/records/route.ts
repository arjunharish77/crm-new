import { requireInternalUser } from "@/lib/server/auth";
import { TargetError } from "@/lib/server/targets/errors";
import { assertSees } from "@/lib/server/targets/progress";
import { targetRecords } from "@/lib/server/targets/records";
import { dayOf, periodOf, targetAnswer } from "@/lib/server/targets/route";
import { periodStart } from "@/lib/targets";

/** The records behind one person's or team's number. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return targetAnswer(request, async () => {
    const user = await requireInternalUser(request);
    const asked = new URL(request.url).searchParams;
    const [type, start, person, team] = [periodOf(asked.get("period")), dayOf(asked.get("start")), asked.get("person"), asked.get("team")];
    if (!type || !start || !(person || team)) throw new TargetError("Choose a person or team, and a week or month.");
    const who = person ? { kind: "PERSON" as const, id: person } : { kind: "TEAM" as const, id: team! };
    await assertSees(user, who.kind, who.id);
    return targetRecords(user, (await params).id, type, periodStart(start, type), who);
  }, "Failed to load the records");
}
