import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { assertCaseOpenable, canOpenCase, CASE_NOT_FOUND_MESSAGE } from "@/lib/server/case-access";
import { getCaseForTenant, updateCaseForTenant } from "@/lib/repositories/cases-postgres";
import { maskCaseForUser } from "@/lib/server/record-privacy";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    const record = await getCaseForTenant(user, id);
    if (!record) return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    return NextResponse.json(record);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "CASE_NOT_FOUND") return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch case", error);
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    await assertCaseOpenable(user, id);
    const updated = await updateCaseForTenant(user, id, body);
    if (!updated) return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    // Reassigning or moving a case can take it out of this person's own list (case-access.ts); the
    // page says so instead of reloading into an error.
    return NextResponse.json({ ...maskCaseForUser(user, updated), viewerCanOpen: await canOpenCase(user, id) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "CASE_NOT_FOUND") return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "CASE_STATUS_NOT_FOUND") return NextResponse.json({ message: "Case status not found" }, { status: 400 });
    if (error instanceof Error && error.message === "CASE_CONFIG_INVALID") return userMessage("Choose a case type, priority and queue from this workspace.", 400);
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Service Desk module is disabled for this tenant");
    return serverError("Failed to update case", error);
  }
}
