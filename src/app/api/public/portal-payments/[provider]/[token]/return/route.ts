import { readGatewayMessage } from "@/lib/server/portals/payments/message-request";
import { receiveMessage } from "@/lib/server/portals/payments/orders";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { logEvent } from "@/lib/server/logger";

// PayU sends the person back with a form posted from its own site. That is only taken here, on the platform's address;
// from here they go on to the portal they came from, whose address is the one that was saved when the payment started
// and never one from the form. What the form says is checked with PayU before anything counts.
const page = (text: string, status: number) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Payment</title><p style="font:16px system-ui;padding:24px">${text}</p>`, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
export async function POST(request: Request, { params }: { params: Promise<{ provider: string; token: string }> }) {
  try {
    const message = await readGatewayMessage(request, await params);
    if (!message || message.provider !== "PAYU") return page("This page isn't available.", 404);
    const limit = await checkRateLimit({ key: `portal-gateway:${message.token}`, limit: 1200, windowSeconds: 60 });
    if (!limit.allowed) return page("Please go back to where you came from and look there in a few minutes.", 429);
    const received = await receiveMessage(message.provider, message.token, message.raw, request.headers);
    const back = received.result === "REFUSED" ? null : received.payment;
    if (!back?.returnOrigin) return page("Go back to where you started the payment. You will see there whether it worked.", received.result === "REFUSED" ? 404 : 200);
    return new Response(null, { status: 303, headers: { Location: `${back.returnOrigin}/pay/return?ref=${back.reference}`, "Cache-Control": "no-store" } });
  } catch (error) {
    logEvent("error", "portal_payment_return_failed", { error: error instanceof Error ? error.message : "" });
    return page("Go back to where you started the payment. You will see there whether it worked.", 500);
  }
}
