import { NextResponse } from "next/server";
import { PortalError, siteErrorResponse } from "@/lib/server/portals/errors";
import { paymentResult } from "@/lib/server/portals/payments/orders";
import { siteContext } from "@/lib/server/portals/site";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { checkRateLimit } from "@/lib/server/rate-limit";

/** For the page somebody comes back to, also without being signed in (a payment link). Nothing the address says is believed: the gateway is asked. */
export async function GET(request: Request) {
  try {
    const site = await siteContext(request);
    const limit = await checkRateLimit({ key: `portal-pay-status:${site.portalId}:${clientIpFromHeaders(request.headers)}`, limit: 240, windowSeconds: 600 });
    if (!limit.allowed) throw new PortalError("Please wait a moment and look again.", 429, { code: "SLOW_DOWN" });
    return NextResponse.json(await paymentResult(site, new URL(request.url).searchParams.get("ref") ?? ""), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return siteErrorResponse(error);
  }
}
