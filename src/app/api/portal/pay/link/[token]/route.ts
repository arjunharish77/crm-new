import { NextResponse } from "next/server";
import { jsonBody } from "@/lib/server/portals/body";
import { PortalError, siteErrorResponse } from "@/lib/server/portals/errors";
import { openPaymentLink, payByLink } from "@/lib/server/portals/payments/visitor";
import { siteContext, type SiteContext } from "@/lib/server/portals/site";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { checkRateLimit } from "@/lib/server/rate-limit";

type Params = { params: Promise<{ token: string }> };
async function slowly(site: SiteContext, request: Request) {
  const limit = await checkRateLimit({ key: `portal-pay-links:${site.portalId}:${clientIpFromHeaders(request.headers)}`, limit: 60, windowSeconds: 600 });
  if (!limit.allowed) throw new PortalError("Too many tries in a short time. Please wait a few minutes.", 429, { code: "SLOW_DOWN" });
}
/** One fee for whoever holds the link: its name and amount, nothing about the person. */
export async function GET(request: Request, { params }: Params) {
  try {
    const site = await siteContext(request);
    await slowly(site, request);
    return NextResponse.json(await openPaymentLink(site, (await params).token), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return siteErrorResponse(error);
  }
}
export async function POST(request: Request, { params }: Params) {
  try {
    const site = await siteContext(request);
    await slowly(site, request);
    return NextResponse.json(await payByLink(site, (await params).token, await jsonBody(request, 16 * 1024)), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return siteErrorResponse(error);
  }
}
