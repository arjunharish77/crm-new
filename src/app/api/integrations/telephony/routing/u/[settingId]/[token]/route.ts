import { NextResponse } from "next/server";
import { serverError, tooManyRequests } from "@/lib/server/http";
import { webhookGate } from "@/lib/server/rate-limit-keys";
import { readAtMost } from "@/lib/server/read-at-most";
import { lookupInboundRouteForSetting, routingAnswerText } from "@/lib/server/telephony-inbound-routing";

// Inbound routing lookup: the dialler asks which agent should take a call from a caller's number.
// Same secret-URL credential as the call-update URL (the token in the path), the same uniform 404
// for every refusal, and only the setting id is ever logged. Read-only.
const MAX_BODY_BYTES = 16 * 1024;

type RouteContext = { params: Promise<{ settingId: string; token: string }> };

async function handle(request: Request, context: RouteContext) {
  const { settingId, token } = await context.params;
  try {
    // What it accepts is counted for the setting, where the token is checked; here only what is refused, per connection.
    const gate = await webhookGate("telephony-routing", settingId, request, { accepted: null, refused: 600 });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    const method = request.method.toUpperCase();
    // Read with the limit: a body that is too large is dropped while it arrives, whether or not its length was stated.
    const rawBody = method === "GET" ? "" : await readAtMost(request, MAX_BODY_BYTES);
    if (rawBody === null) return gate.refused(NextResponse.json({ message: "Request body too large" }, { status: 413 }));
    const url = new URL(request.url);

    const result = await lookupInboundRouteForSetting({
      settingId, token, method,
      contentType: request.headers.get("content-type") ?? "",
      rawBody,
      query: url.searchParams,
    });
    // A wrong body or too many of them: the token was right.
    if (result.ok || result.reason === "BAD_BODY" || result.reason === "CALLER_MISSING" || result.reason === "RATE_LIMITED") await gate.accepted();
    if (result.ok) {
      const headers = { "cache-control": "no-store" };
      if (url.searchParams.get("format")?.toLowerCase() === "text") {
        return new NextResponse(routingAnswerText(result.answer), { status: 200, headers: { ...headers, "content-type": "text/plain; charset=utf-8" } });
      }
      return NextResponse.json(result.answer, { headers });
    }
    if (result.reason === "BAD_BODY") return NextResponse.json({ message: "Send JSON, a form, or query parameters" }, { status: 400 });
    if (result.reason === "CALLER_MISSING") return NextResponse.json({ message: "Send the caller's phone number as caller" }, { status: 400 });
    if (result.reason === "RATE_LIMITED") return NextResponse.json({ message: "Too many requests" }, { status: 429 });
    return gate.refused(NextResponse.json({ message: "Not found" }, { status: 404 }));
  } catch (error) {
    return serverError(`Failed to look up an inbound route (setting ${settingId})`, error);
  }
}

export const GET = handle;
export const POST = handle;
