import { NextResponse } from "next/server";
import { serverError, tooManyRequests } from "@/lib/server/http";
import { webhookGate } from "@/lib/server/rate-limit-keys";
import { readAtMost } from "@/lib/server/read-at-most";
import { receiveCallUpdateForSetting } from "@/lib/server/telephony-call-updates";

// The token in the path is this workspace's own secret: most diallers can't add headers or sign
// a request, they call a URL. The workspace and the call come from the setting and from our own
// call rows, never from the request. Every refusal looks the same (404) so nothing is confirmed,
// and only the setting id is ever logged, never the token.
const MAX_BODY_BYTES = 64 * 1024;

type RouteContext = { params: Promise<{ settingId: string; token: string }> };

async function handle(request: Request, context: RouteContext) {
  const { settingId, token } = await context.params;
  try {
    // What it accepts is counted for the setting, where the token is checked; here only what is refused, per connection.
    const gate = await webhookGate("telephony-call-update", settingId, request, { accepted: null, refused: 600 });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    const method = request.method.toUpperCase();
    // Read with the limit: a body that is too large is dropped while it arrives, whether or not its length was stated.
    const rawBody = method === "GET" ? "" : await readAtMost(request, MAX_BODY_BYTES);
    if (rawBody === null) return gate.refused(NextResponse.json({ message: "Request body too large" }, { status: 413 }));

    const result = await receiveCallUpdateForSetting({
      settingId, token, method,
      contentType: request.headers.get("content-type") ?? "",
      rawBody,
      query: new URL(request.url).searchParams,
    });
    // A wrong body or too many of them: the token was right.
    if (result.ok || result.reason === "BAD_BODY" || result.reason === "RATE_LIMITED") await gate.accepted();
    if (result.ok) return NextResponse.json({ ok: true, callLogId: result.callLogId });
    if (result.reason === "BAD_BODY") return NextResponse.json({ message: "Send JSON, a form, or query parameters" }, { status: 400 });
    if (result.reason === "RATE_LIMITED") return NextResponse.json({ message: "Too many requests" }, { status: 429 });
    return gate.refused(NextResponse.json({ message: "Not found" }, { status: 404 }));
  } catch (error) {
    return serverError(`Failed to record call update (setting ${settingId})`, error);
  }
}

export const GET = handle;
export const POST = handle;
