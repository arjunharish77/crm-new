import { requireInternalUser } from "@/lib/server/auth";
import { previewManualEmail } from "@/lib/server/manual-email";
import { manualEmailErrorResponse, manualEmailJson } from "@/lib/server/manual-email-http";
import { sendIntentRateLimit } from "@/lib/server/comm-send-intent-http";

// Record email composer (piece 2): POST { entityType, entityId, subject, body } -> what the recipient
// will see on this workspace's route: the sanitized HTML as an inert, sandboxed preview document
// (Communications route) and the plain-text part (what the legacy connector sends). Nothing is sent.
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const limited = await sendIntentRateLimit(`comm-compose-preview:${user.tenantId}:${user.id}`, 60);
    if (limited) return limited;
    return manualEmailJson(await previewManualEmail(user as never, await request.json()));
  } catch (error) {
    return manualEmailErrorResponse(error, "Failed to preview the email");
  }
}
