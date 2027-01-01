import { NextResponse } from "next/server";
import { badRequest, forbidden, serverError, tooManyRequests } from "@/lib/server/http";
import { queryOneAsSystem } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { verifyTelephonyWebhookRequest } from "@/lib/server/telephony-webhook";
import { ingestSignedCallUpdate } from "@/lib/server/telephony-call-updates";
import { webhookGate } from "@/lib/server/rate-limit-keys";
import { readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { answerSignedOnce, type SignedWork } from "@/lib/server/signed-once";

// The same as the secret-URL address for call updates (webhook/u).
const MAX_BODY_BYTES = 64 * 1024;

export async function POST(request: Request) {
  try {
    const rawBody = await readAtMost(request, MAX_BODY_BYTES);
    let body: any = null, readable = rawBody !== null;
    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      readable = false;
    }
    // The workspace is named in the body, so this comes after it was read.
    const tenantId = body?.tenantId ? String(body.tenantId) : "";
    const gate = await webhookGate("telephony-webhook", tenantId, request, { accepted: 6000, refused: 600 });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    if (rawBody === null) return gate.refused(tooLargeResponse());
    if (!readable) return gate.refused(badRequest("Request body must be valid JSON"));
    if (!tenantId) return gate.refused(badRequest("tenantId is required"));
    if (String(body?.provider ?? "").toLowerCase() === "plivo") return gate.refused(forbidden("Plivo events require the native signed callback endpoint"));

    const timestamp = request.headers.get("x-webhook-timestamp");
    const auth = await runInWorkspace(tenantId, () => verifyTelephonyWebhookRequest(tenantId, rawBody, {
      signature: request.headers.get("x-webhook-signature"),
      timestamp,
    }));
    if (!auth.ok) return gate.refused(forbidden(auth.reason === "STALE_TIMESTAMP" ? "Request timestamp is missing or outside the allowed window" : "Invalid or missing webhook signature"));
    await gate.accepted();

    return await runInWorkspace(tenantId, () => answerSignedOnce({ kind: "telephony", tenantId, timestamp, rawBody }, async (): Promise<SignedWork> => {
      try {
        const result = await ingestSignedCallUpdate(tenantId, body);
        return { answer: NextResponse.json({ id: result.callLogId, status: result.status, deduped: result.deduped }), record: result.callLogId };
      } catch (error) {
        if (error instanceof Error && error.message === "NO_TENANT_USER") return { answer: badRequest("No active tenant user found for this event") };
        throw error;
      }
    }, async (callLogId) => {
      const call = await queryOneAsSystem<{ status: string }>(`select status from "TelephonyCallLog" where "tenantId" = $1 and id = $2`, [tenantId, callLogId]);
      return NextResponse.json({ id: callLogId, status: call?.status ?? null, deduped: true });
    }));
  } catch (error) {
    return serverError("Failed to ingest telephony webhook", error);
  }
}
