import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { assertCaseOpenable, canOpenCase, CASE_NOT_FOUND_MESSAGE } from "@/lib/server/case-access";
import { assignCaseToUser } from "@/lib/repositories/cases-postgres";
import { maskCaseForUser } from "@/lib/server/record-privacy";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!body?.newOwnerId || !body?.reason) return badRequest("newOwnerId and reason are required");
    await assertCaseOpenable(user, id);
    const updated = await assignCaseToUser(user, id, { newOwnerId: body.newOwnerId, reason: body.reason });
    if (!updated) return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    // Reassigning or moving a case can take it out of this person's own list (case-access.ts); the
    // page says so instead of reloading into an error.
    return NextResponse.json({ ...maskCaseForUser(user, updated), viewerCanOpen: await canOpenCase(user, id) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "CASE_NOT_FOUND") return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && (error.message === "CASE_ASSIGNMENT_REASON_REQUIRED" || error.message === "CASE_ASSIGNMENT_TARGET_REQUIRED")) {
      return badRequest("A reassignment reason and target user are required");
    }
    if (error instanceof Error && error.message === "CASE_ASSIGNMENT_TARGET_NOT_FOUND") return badRequest("Target user not found");
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Service Desk module is disabled for this tenant");
    return serverError("Failed to reassign case", error);
  }
}
