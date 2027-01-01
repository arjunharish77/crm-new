import { NextResponse } from "next/server";
import { sendPublicFormCode } from "@/lib/repositories/forms-postgres";
import { publicFormError } from "@/lib/server/form-route-errors";
import { badRequest, forbidden, tooManyRequests } from "@/lib/server/http";
import { withPublicFormContext } from "@/lib/server/public-form-context";
import { checkRateLimit, clientIpFromRequest, connectionFromRequest } from "@/lib/server/rate-limit";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";

// The answers of the whole form come along, as in submit/route.ts.
const MAX_BODY_BYTES = 256 * 1024;

/**
 * Sends a visitor the code that a form asks for before it takes their entry. The browser's half comes back in the
 * answer and goes along with the entry: a cookie would be a third-party one in an embedded form, and not kept.
 */
export async function POST(request: Request, { params }: { params: Promise<{ identifier: string }> }) {
  try {
    const { identifier } = await params;
    // Only our own page asks for codes, also when it is embedded in another site.
    if (request.headers.get("sec-fetch-site") === "cross-site") return forbidden();
    const limit = await checkRateLimit({ key: `form-code:from:${connectionFromRequest(request)}`, limit: 30, windowSeconds: 600 });
    if (!limit.allowed) return tooManyRequests("Too many codes were asked for. Please try again later.", limit.resetSeconds);
    const { body, tooLarge } = await readJsonAtMost(request, MAX_BODY_BYTES);
    if (tooLarge) return tooLargeResponse();
    if (!body?.answers || typeof body.answers !== "object" || Array.isArray(body.answers)) return badRequest("Submission payload is required");
    const sent = await withPublicFormContext(identifier, () => sendPublicFormCode(identifier, { way: body.way, answers: body.answers }, { ip: clientIpFromRequest(request) }));
    return sent ? NextResponse.json(sent, { headers: { "Cache-Control": "no-store" } }) : badRequest("Form not found");
  } catch (error) {
    return publicFormError(error, "Failed to send the code");
  }
}
