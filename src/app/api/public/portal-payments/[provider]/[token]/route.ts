import { NextResponse } from "next/server";
import { serverError, tooManyRequests } from "@/lib/server/http";
import { readGatewayMessage } from "@/lib/server/portals/payments/message-request";
import { receiveMessage } from "@/lib/server/portals/payments/orders";
import { checkRateLimit } from "@/lib/server/rate-limit";

// Where a payment gateway tells what became of a payment or a refund. The gateway's signature over the body exactly as
// it came is the proof; an unknown address and a wrong signature get the same answer.
export async function POST(request: Request, { params }: { params: Promise<{ provider: string; token: string }> }) {
  try {
    const message = await readGatewayMessage(request, await params);
    if (!message) return NextResponse.json({ message: "Not found" }, { status: 404 });
    const limit = await checkRateLimit({ key: `portal-gateway:${message.token}`, limit: 1200, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many requests", limit.resetSeconds);
    const received = await receiveMessage(message.provider, message.token, message.raw, request.headers);
    if (received.result === "REFUSED") return NextResponse.json({ message: "Not found" }, { status: 404 });
    // Not dealt with yet: the gateway sends it again.
    if (received.result === "LATER") return NextResponse.json({ message: "Try again" }, { status: 503 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return serverError("Failed to take a payment message", error);
  }
}
