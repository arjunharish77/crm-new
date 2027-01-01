import { requireInternalUser } from "@/lib/server/auth";
import { getManualEmailContext, parseManualEmailRecord, sendManualRecordEmail } from "@/lib/server/manual-email";
import { composerQuery, manualEmailErrorResponse, manualEmailJson } from "@/lib/server/manual-email-http";
import { sendIntentRateLimit } from "@/lib/server/comm-send-intent-http";
import { route } from "@/lib/server/route";

// Record email composer (piece 2, 2026-12-16): "Send email" on a lead or opportunity page.
// GET  ?entityType=LEAD|OPPORTUNITY&entityId=…  what the composer needs: the record's own address (or
//      why it can't be emailed), the workspace's email route, the senders this person may use, the
//      one-to-one templates (never MARKETING), and whether a second admin's approval applies.
// POST { entityType, entityId, subject, body (rich-text document) | templateId (designed), senderId? }
//      202 { status: QUEUED | PENDING_APPROVAL, … }; 200 { status: SUPPRESSED } when the legacy queue
//      recorded it as blocked. The workspace and the person come from the session only.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return manualEmailJson(await getManualEmailContext(user as never, parseManualEmailRecord(composerQuery(request))));
  } catch (error) {
    return manualEmailErrorResponse(error, "Failed to load the email composer");
  }
}

export const POST = route(
  {
    guard: requireInternalUser, body: "json", maxBytes: 1024 * 1024, once: "EMAIL_SEND", failed: "Failed to send the email",
    words: { unreadable: "Request body must be valid JSON" },
    onError: (error) => manualEmailErrorResponse(error, "Failed to send the email"),
  },
  async ({ user, body }) => {
    const limited = await sendIntentRateLimit(`comm-compose:${user.tenantId}:${user.id}`, 60);
    if (limited) return limited;
    const outcome = await sendManualRecordEmail(user as never, body);
    return manualEmailJson(outcome, outcome.status === "SUPPRESSED" ? 200 : 202);
  },
);
