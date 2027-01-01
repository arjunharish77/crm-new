import { NextResponse } from "next/server";
import { submitPublicForm } from "@/lib/server/crm";
import { clientIpFromRequest } from "@/lib/server/rate-limit";
import { badRequest, serverError, tooManyRequests } from "@/lib/server/http";
import { withPublicFormContext } from "@/lib/server/public-form-context";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";

// The answers of one form are short text (the hosted form has no file fields).
const MAX_BODY_BYTES = 256 * 1024;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ identifier: string }> }
) {
  try {
    const { identifier } = await params;
    const { body, tooLarge } = await readJsonAtMost(request, MAX_BODY_BYTES);
    if (tooLarge) return tooLargeResponse();
    if (!body) return badRequest("Submission payload is required");
    const result = await withPublicFormContext(identifier, () => submitPublicForm(identifier, body, { ip: clientIpFromRequest(request), userAgent: request.headers.get("user-agent") }));
    if (!result) return badRequest("Form not found");
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "FORM_NOT_FOUND") {
      return badRequest("Form not found");
    }
    if (error instanceof Error && error.message === "FORM_INACTIVE") {
      return badRequest("This form is currently inactive");
    }
    if (error instanceof Error && error.message === "RATE_LIMITED") {
      return tooManyRequests("This form is receiving too many submissions right now. Please try again later.");
    }
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) {
      return badRequest("This form is not currently accepting submissions");
    }
    return serverError("Failed to submit form", error);
  }
}
