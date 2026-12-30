import { NextResponse } from "next/server";
import { siteErrorResponse } from "@/lib/server/portals/errors";
import { feesForPortal } from "@/lib/server/portals/payments";
import { assertOpen, siteContext } from "@/lib/server/portals/site";

/** What the portal costs, for everybody who can open it. */
export async function GET(request: Request) {
  try {
    const site = await siteContext(request);
    await assertOpen(site, request.headers);
    return NextResponse.json({ fees: await feesForPortal(site.tenantId, site.portalId, new URL(request.url).searchParams.get("programId")?.slice(0, 64)) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return siteErrorResponse(error);
  }
}
