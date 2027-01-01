import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { assertCaseOpenable, canOpenCase, CASE_NOT_FOUND_MESSAGE } from "@/lib/server/case-access";
import { getCaseForTenant, updateCaseForTenant, type UpdateCaseInput } from "@/lib/repositories/cases-postgres";
import { maskCaseForUser } from "@/lib/server/record-privacy";
import { caseUpdate } from "@/lib/record-input";
import { route } from "@/lib/server/route";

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

export const PATCH = route(
  {
    guard: requireInternalUser, params: ["id"], body: caseUpdate, maxBytes: 1024 * 1024, failed: "Failed to update case",
    onError: (error) => {
      const message = error instanceof Error ? error.message : "";
      if (message === "CASE_NOT_FOUND") return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
      if (message === "CASE_STATUS_NOT_FOUND") return badRequest("Case status not found");
      if (message === "CASE_CONFIG_INVALID") return userMessage("Choose a case type, priority and queue from this workspace.", 400);
      if (message.startsWith("MODULE_DISABLED")) return forbidden("Service desk is not enabled for this workspace");
    },
  },
  async ({ user, params: { id }, body }) => {
    await assertCaseOpenable(user, id);
    const updated = await updateCaseForTenant(user, id, body as UpdateCaseInput);
    if (!updated) return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    // Reassigning or moving a case can take it out of this person's own list (case-access.ts); the
    // page says so instead of reloading into an error.
    return { ...maskCaseForUser(user, updated), viewerCanOpen: await canOpenCase(user, id) };
  },
);
