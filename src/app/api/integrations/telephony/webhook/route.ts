import { NextResponse } from "next/server";
import { badRequest, forbidden, serverError } from "@/lib/server/http";
import { verifyTelephonyWebhookRequest } from "@/lib/server/telephony-webhook";
import { ingestSignedCallUpdate } from "@/lib/server/telephony-call-updates";
import { readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";

// The same as the secret-URL address for call updates (webhook/u).
const MAX_BODY_BYTES = 64 * 1024;

export async function POST(request: Request) {
  try {
    const rawBody = await readAtMost(request, MAX_BODY_BYTES);
    if (rawBody === null) return tooLargeResponse();
    let body: any = null;
    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      return badRequest("Request body must be valid JSON");
    }

    const tenantId = body?.tenantId ? String(body.tenantId) : "";
    if (!tenantId) return badRequest("tenantId is required");
    if (String(body?.provider ?? "").toLowerCase() === "plivo") return forbidden("Plivo events require the native signed callback endpoint");

    const auth = await verifyTelephonyWebhookRequest(tenantId, rawBody, {
      signature: request.headers.get("x-webhook-signature"),
      timestamp: request.headers.get("x-webhook-timestamp"),
    });
    if (!auth.ok) {
      if (auth.reason === "STALE_TIMESTAMP") return forbidden("Request timestamp is missing or outside the allowed window");
      return forbidden("Invalid or missing webhook signature");
    }

    try {
      const result = await ingestSignedCallUpdate(tenantId, body);
      return NextResponse.json({ id: result.callLogId, status: result.status, deduped: result.deduped });
    } catch (error) {
      if (error instanceof Error && error.message === "NO_TENANT_USER") return badRequest("No active tenant user found for this event");
      throw error;
    }
  } catch (error) {
    return serverError("Failed to ingest telephony webhook", error);
  }
}
