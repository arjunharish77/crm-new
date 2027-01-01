import { NextResponse } from "next/server";
import { badRequest, forbidden, serverError, tooManyRequests } from "@/lib/server/http";
import { inboundWebhookMayBeReal, runVerifiedInboundWebhookRequest } from "@/lib/server/inbound-webhooks";
import { webhookGate } from "@/lib/server/rate-limit-keys";
import { readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { answerSignedOnce, type SignedWork } from "@/lib/server/signed-once";

const MAX_BODY_BYTES = 256 * 1024;
// A message may carry its files inside the body (base64), so this is the upload limit of the web server
// (deploy/vps/caddy/Caddyfile, @uploads). The signature can only be checked on the whole body: a request this large is
// read only when everything that can be known before looks right, and a connection has ten wrong ones a minute.
const MAX_BYTES_WITH_FILES = 30 * 1000 * 1000;
import { captureInboundCaseMessage } from "@/lib/repositories/case-inbound-postgres";

type Params = {
  params: Promise<{ tenantId: string }>;
};

// Email-to-case / message-to-case routing entry point (gap checklist Module 11, item 5).
// Reuses the tenant's existing inbound-webhook HMAC secret/verification (the same one
// captureInboundLead already uses) rather than a new per-purpose secret scheme.
export async function POST(request: Request, { params }: Params) {
  try {
    const { tenantId } = await params;
    const headers = { signature: request.headers.get("x-webhook-signature"), timestamp: request.headers.get("x-webhook-timestamp") };
    // No stated length: it may be a large one.
    const small = Number(request.headers.get("content-length") ?? Infinity) <= MAX_BODY_BYTES;
    const gate = await webhookGate(small ? "inbound-case" : "inbound-case-files", tenantId, request, { accepted: 6000, refused: small ? 600 : 10 });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    const rawBody = await readAtMost(request, !small && (await inboundWebhookMayBeReal(tenantId, headers)) ? MAX_BYTES_WITH_FILES : MAX_BODY_BYTES);
    if (rawBody === null) return gate.refused(tooLargeResponse());

    const auth = await runVerifiedInboundWebhookRequest(tenantId, rawBody, headers, () => answerSignedOnce({ kind: "inbound", tenantId, timestamp: headers.timestamp, rawBody }, async (): Promise<SignedWork> => {
      let body: any = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        return { answer: badRequest("Request body must be valid JSON") };
      }
      if (!body?.channel || !body?.fromAddress || !body?.body) {
        return { answer: badRequest("channel, fromAddress, and body are required") };
      }
      if (!["EMAIL", "WHATSAPP", "SMS"].includes(String(body.channel).toUpperCase())) {
        return { answer: badRequest("channel must be EMAIL, WHATSAPP, or SMS") };
      }

      const result = await captureInboundCaseMessage(tenantId, {
        channel: String(body.channel).toUpperCase() as "EMAIL" | "WHATSAPP" | "SMS",
        fromAddress: String(body.fromAddress),
        toAddress: body.toAddress ? String(body.toAddress) : null,
        subject: body.subject ? String(body.subject) : null,
        body: String(body.body),
        providerMessageId: body.providerMessageId ? String(body.providerMessageId) : null,
        rawPayload: body,
        attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
      });
      // Nothing was made while the service desk is off: the same request may come again.
      return { answer: NextResponse.json(result), ...(result.status === "REJECTED" ? {} : { record: result.caseId }) };
      // The exact repeat of a signed request: answered as one whose message id is known already.
    }, (caseId) => NextResponse.json({ status: "DUPLICATE", caseId })));
    if (!auth.ok) return gate.refused(forbidden(auth.reason === "STALE_TIMESTAMP" ? "Request timestamp is missing or outside the allowed window" : "Invalid or missing webhook signature"));
    await gate.accepted();

    return auth.value;
  } catch (error) {
    return serverError("Failed to capture inbound case message", error);
  }
}
