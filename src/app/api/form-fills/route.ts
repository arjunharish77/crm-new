import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { submitContextualFormForUser } from "@/lib/server/form-fills";
import { badRequest, forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";

// Filling in a form shown on a record inside the CRM (contextual forms panel). Signed in; only for
// records the user can open. Not under /api/forms on purpose: filling in forms on a record is
// allowed whatever the role's Forms level (module-access.ts); the record modules' write levels are
// checked instead.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => null);
    const answers = body?.answers;
    if (!body || typeof body.formId !== "string" || typeof body.placement !== "string" || !answers || typeof answers !== "object" || Array.isArray(answers)) {
      return badRequest("formId, placement and answers are required");
    }
    const context = body.context && typeof body.context === "object" && !Array.isArray(body.context) ? body.context : {};
    return NextResponse.json(await submitContextualFormForUser(user, { formId: body.formId, placement: body.placement, context, answers }));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "UNAUTHORIZED") return unauthorized();
    if (message === "FORM_FILL_RECORD_NOT_FOUND") return forbidden("You can't open this record.");
    if (message === "FORM_NOT_AVAILABLE" || message === "FORM_NOT_FOUND") return notFound("This form isn't available to you.");
    if (message === "FORM_FILL_PLACEMENT_INVALID") return badRequest("This form can't be filled in here.");
    if (message === "FORM_FILL_EMPTY") return badRequest("Answer at least one question.");
    if (message === "FORM_FILL_RECORD_MISMATCH") return badRequest("These records don't belong together.");
    if (message === "FORM_FILL_EDIT_RECORD") return badRequest("Answers about this record are saved by editing the record itself.");
    if (message.startsWith("FORM_FILL_MODULE_WRITE:")) return forbidden("Your role can't add the records this form creates.");
    if (message.startsWith("FEATURE_DISABLED")) return badRequest("Forms is not enabled for this workspace");
    return serverError("Failed to save the form", error);
  }
}
