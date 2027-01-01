import { after, NextResponse } from "next/server";
import { serverError, tooManyRequests } from "@/lib/server/http";
import { logEvent } from "@/lib/server/logger";
import { webhookGate } from "@/lib/server/rate-limit-keys";
import { fetchReceivedFiles } from "@/lib/server/whatsapp/files";
import { processWebhookEvents, receiveWebhook, verifyWebhook } from "@/lib/server/whatsapp/inbound";

// Meta's WhatsApp webhook for one connection. The signature over the raw body is what proves the sender;
// an unknown connection and a wrong signature get the same answer. Meta's largest event is 3 MB.
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const RATE_LIMIT_PER_MINUTE = 6000;
type Params = { params: Promise<{ connectionId: string }> };
const notFound = () => NextResponse.json({ message: "Not found" }, { status: 404 });
// A connection's id. Anything else in the address gets the answer of an unknown one.
const CONNECTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function readRaw(request: Request): Promise<Buffer | null> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return null;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

export async function GET(request: Request, { params }: Params) {
  try {
    const { connectionId } = await params;
    const gate = await webhookGate("whatsapp-webhook-check", connectionId, request, { accepted: 60, refused: 60 });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    if (!CONNECTION_ID.test(connectionId)) return gate.refused(notFound());
    const challenge = await verifyWebhook(connectionId, new URL(request.url).searchParams);
    if (challenge === null) return gate.refused(notFound());
    await gate.accepted();
    return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  } catch (error) {
    return serverError("Failed to verify the WhatsApp webhook", error);
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const { connectionId } = await params;
    const gate = await webhookGate("whatsapp-webhook", connectionId, request, { accepted: RATE_LIMIT_PER_MINUTE, refused: RATE_LIMIT_PER_MINUTE });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    if (!CONNECTION_ID.test(connectionId)) return gate.refused(notFound());
    const raw = await readRaw(request);
    if (raw === null) return gate.refused(NextResponse.json({ message: "Payload too large" }, { status: 413 }));
    const received = await receiveWebhook(connectionId, raw, request.headers.get("x-hub-signature-256"));
    if (received.result === "REFUSED") return gate.refused(notFound());
    await gate.accepted();
    // STORED, a repeat, or a body that couldn't be read (recorded as such): all are answered, so Meta doesn't
    // send it again. The event is stored: answer Meta now, process it next. The worker picks it up if this is interrupted.
    if (received.result === "STORED") after(() => processWebhookEvents({ eventId: received.eventId }).then(() => fetchReceivedFiles({ tenantId: received.tenantId })).then(() => undefined, () => logEvent("warn", "whatsapp_event_deferred", { eventId: received.eventId })));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return serverError("Failed to record the WhatsApp webhook", error);
  }
}
