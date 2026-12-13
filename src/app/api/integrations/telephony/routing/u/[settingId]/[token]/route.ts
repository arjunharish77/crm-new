import { NextResponse } from "next/server";
import { serverError } from "@/lib/server/http";
import { lookupInboundRouteForSetting, routingAnswerText } from "@/lib/server/telephony-inbound-routing";

// Inbound routing lookup: the dialler asks which agent should take a call from a caller's number.
// Same secret-URL credential as the call-update URL (the token in the path), the same uniform 404
// for every refusal, and only the setting id is ever logged. Read-only.
const MAX_BODY_BYTES = 16 * 1024;

type RouteContext = { params: Promise<{ settingId: string; token: string }> };

async function handle(request: Request, context: RouteContext) {
  const { settingId, token } = await context.params;
  try {
    const declared = Number(request.headers.get("content-length") ?? 0);
    if (declared > MAX_BODY_BYTES) return NextResponse.json({ message: "Request body too large" }, { status: 413 });
    const method = request.method.toUpperCase();
    const rawBody = method === "GET" ? "" : await request.text();
    if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) return NextResponse.json({ message: "Request body too large" }, { status: 413 });
    const url = new URL(request.url);

    const result = await lookupInboundRouteForSetting({
      settingId, token, method,
      contentType: request.headers.get("content-type") ?? "",
      rawBody,
      query: url.searchParams,
    });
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
    return NextResponse.json({ message: "Not found" }, { status: 404 });
  } catch (error) {
    return serverError(`Failed to look up an inbound route (setting ${settingId})`, error);
  }
}

export const GET = handle;
export const POST = handle;
