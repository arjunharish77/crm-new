import { requireTenantAdmin } from "@/lib/server/auth";
import { applyImport, checkImport } from "@/lib/server/targets/import";
import { bodyOf, targetAnswer } from "@/lib/server/targets/route";

/** Numbers from a file: checked first, and saved only with `save`. */
export async function POST(request: Request) {
  return targetAnswer(request, async () => {
    const user = await requireTenantAdmin(request);
    const body = await bodyOf(request);
    const targetId = typeof body.targetId === "string" ? body.targetId : null;
    return body.save === true ? applyImport(user, body.rows, targetId, body.lines) : checkImport(user, body.rows, targetId, body.lines);
  }, "Failed to read the file");
}
