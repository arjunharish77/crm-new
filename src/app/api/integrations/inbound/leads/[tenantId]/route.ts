import { NextResponse } from "next/server";
import { badRequest, forbidden, serverError, tooManyRequests } from "@/lib/server/http";
import { captureInboundLead, runVerifiedInboundWebhookRequest } from "@/lib/server/inbound-webhooks";
import { webhookGate } from "@/lib/server/rate-limit-keys";
import { readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { answerSignedOnce, type SignedWork } from "@/lib/server/signed-once";

// One lead with its custom fields.
const MAX_BODY_BYTES = 256 * 1024;

type Params = {
  params: Promise<{ tenantId: string }>;
};

export async function POST(request: Request, { params }: Params) {
  try {
    const { tenantId } = await params;
    const gate = await webhookGate("inbound-lead", tenantId, request, { accepted: 6000, refused: 600 });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    const rawBody = await readAtMost(request, MAX_BODY_BYTES);
    if (rawBody === null) return gate.refused(tooLargeResponse());
    const timestamp = request.headers.get("x-webhook-timestamp");

    const auth = await runVerifiedInboundWebhookRequest(tenantId, rawBody, {
      signature: request.headers.get("x-webhook-signature"),
      timestamp,
    }, () => answerSignedOnce({ kind: "inbound", tenantId, timestamp, rawBody }, async (): Promise<SignedWork> => {
      let body: any = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        return { answer: badRequest("Request body must be valid JSON") };
      }

      const idempotencyKey = request.headers.get("x-idempotency-key");

      try {
        const result = await captureInboundLead(tenantId, body, idempotencyKey);
        if (result.duplicate) return { answer: NextResponse.json({ duplicate: true, leadId: result.leadId }), record: result.leadId };
        return { answer: NextResponse.json(result.lead, result.refused ? { status: 409 } : undefined), record: result.leadId };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to capture inbound lead";
        if (message.startsWith("VALIDATION:")) return { answer: badRequest(message.slice("VALIDATION:".length)) };
        if (message === "NO_TENANT_USER") return { answer: badRequest("No active tenant user found for inbound capture") };
        throw error;
      }
      // The exact repeat of a signed request: the same answer as to a repeated idempotency key.
    }, (leadId) => NextResponse.json({ duplicate: true, leadId })));
    if (!auth.ok) return gate.refused(forbidden(auth.reason === "STALE_TIMESTAMP" ? "Request timestamp is missing or outside the allowed window" : "Invalid or missing webhook signature"));
    await gate.accepted();

    return auth.value;
  } catch (error) {
    return serverError("Failed to capture inbound lead", error);
  }
}
