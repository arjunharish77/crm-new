import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { assertCaseOpenable, CASE_NOT_FOUND_MESSAGE } from "@/lib/server/case-access";
import { listCaseSurveyResponsesForTenant } from "@/lib/repositories/case-survey-postgres";
import { hideContactsInText } from "@/lib/server/record-privacy";

// The requester's rating of this case and their comment.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    await assertCaseOpenable(user, id);
    const rows = await listCaseSurveyResponsesForTenant(user, id);
    return NextResponse.json(rows.map((row) => ({
      id: row.id, score: row.score, comment: row.comment ? hideContactsInText(user, row.comment) : null, sentAt: row.sentAt, respondedAt: row.respondedAt,
    })));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "CASE_NOT_FOUND") return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Service Desk module is disabled for this tenant");
    return serverError("Failed to fetch the customer rating", error);
  }
}
