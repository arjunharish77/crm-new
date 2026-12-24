import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { maskCaseForUser } from "@/lib/server/record-privacy";
import { assertCaseOpenable, CASE_NOT_FOUND_MESSAGE } from "@/lib/server/case-access";
import { resumeCaseSla } from "@/lib/repositories/cases-postgres";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    await assertCaseOpenable(user, id);
    const updated = await resumeCaseSla(user, id);
    if (!updated) return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    return NextResponse.json(maskCaseForUser(user, updated));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "CASE_NOT_FOUND") return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Service Desk module is disabled for this tenant");
    return serverError("Failed to resume case SLA", error);
  }
}
