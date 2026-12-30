import { NextResponse } from "next/server";
import { jsonBody } from "@/lib/server/portals/body";
import { siteErrorResponse } from "@/lib/server/portals/errors";
import { applyVoucher } from "@/lib/server/portals/payments/visitor";
import { requireSitePerson } from "@/lib/server/portals/site";

export async function POST(request: Request, { params }: { params: Promise<{ chargeId: string }> }) {
  try {
    const person = await requireSitePerson(request);
    return NextResponse.json(await applyVoucher(person, (await params).chargeId, await jsonBody(request, 4 * 1024)), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return siteErrorResponse(error);
  }
}
