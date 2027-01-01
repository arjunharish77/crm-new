import { NextResponse } from "next/server";
import { serverError, tooManyRequests } from "@/lib/server/http";
import { readGatewayMessage } from "@/lib/server/portals/payments/message-request";
import { receiveMessage } from "@/lib/server/portals/payments/orders";
import { hashToken } from "@/lib/server/portals/site";
import { webhookGate } from "@/lib/server/rate-limit-keys";

// Where a payment gateway tells what became of a payment or a refund. The gateway's signature over the body exactly as
// it came is the proof; an unknown address and a wrong signature get the same answer.
export async function POST(request: Request, { params }: { params: Promise<{ provider: string; token: string }> }) {
  try {
    const named = await params;
    // The token in the address is a secret: only its hash is kept.
    const gate = await webhookGate("portal-gateway", hashToken(named.token), request, { accepted: 1200, refused: 1200 });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    const message = await readGatewayMessage(request, named);
    if (!message) return gate.refused(NextResponse.json({ message: "Not found" }, { status: 404 }));
    const received = await receiveMessage(message.provider, message.token, message.raw, request.headers);
    if (received.result === "REFUSED") return gate.refused(NextResponse.json({ message: "Not found" }, { status: 404 }));
    await gate.accepted();
    // Not dealt with yet: the gateway sends it again.
    if (received.result === "LATER") return NextResponse.json({ message: "Try again" }, { status: 503 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return serverError("Failed to take a payment message", error);
  }
}
