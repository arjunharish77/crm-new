import { requireInternalUser } from "@/lib/server/auth";
import { renderManualEmailTemplate } from "@/lib/server/manual-email";
import { composerQuery, manualEmailErrorResponse, manualEmailJson } from "@/lib/server/manual-email-http";
import { sendIntentRateLimit } from "@/lib/server/comm-send-intent-http";

// Record email composer (piece 2): GET ?entityType&entityId&templateId -> a simple template's subject and
// body with this record's values filled in by the server (the person's record scope and field
// permissions), or a designed template's read-only sandboxed preview. Workspace from the session only.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const limited = await sendIntentRateLimit(`comm-compose-template:${user.tenantId}:${user.id}`, 60);
    if (limited) return limited;
    return manualEmailJson(await renderManualEmailTemplate(user as never, composerQuery(request)));
  } catch (error) {
    return manualEmailErrorResponse(error, "Failed to load the template");
  }
}
