import { NextResponse } from "next/server";
import { serverError } from "@/lib/server/http";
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
    const declared = Number(request.headers.get("content-length") ?? 0);
    if (declared > MAX_BODY_BYTES) return NextResponse.json({ message: "Request body too large" }, { status: 413 });
    const method = request.method.toUpperCase();
    const rawBody = method === "GET" ? "" : await request.text();
    if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) return NextResponse.json({ message: "Request body too large" }, { status: 413 });

    const result = await receiveCallUpdateForSetting({
      settingId, token, method,
      contentType: request.headers.get("content-type") ?? "",
      rawBody,
      query: new URL(request.url).searchParams,
    });
    if (result.ok) return NextResponse.json({ ok: true, callLogId: result.callLogId });
    if (result.reason === "BAD_BODY") return NextResponse.json({ message: "Send JSON, a form, or query parameters" }, { status: 400 });
    if (result.reason === "RATE_LIMITED") return NextResponse.json({ message: "Too many requests" }, { status: 429 });
    return NextResponse.json({ message: "Not found" }, { status: 404 });
  } catch (error) {
    return serverError(`Failed to record call update (setting ${settingId})`, error);
  }
}

export const GET = handle;
export const POST = handle;
