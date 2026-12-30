import { NextResponse } from "next/server";
import { jsonBody } from "@/lib/server/portals/body";
import { siteErrorResponse } from "@/lib/server/portals/errors";
import { payCharge } from "@/lib/server/portals/payments/visitor";
import { requireSitePerson } from "@/lib/server/portals/site";

/** Starts a payment. The amount is the server's; the browser only names the fee. Answers with the gateway's page. */
export async function POST(request: Request, { params }: { params: Promise<{ chargeId: string }> }) {
  try {
    const person = await requireSitePerson(request);
    return NextResponse.json(await payCharge(person, (await params).chargeId, await jsonBody(request, 16 * 1024)), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return siteErrorResponse(error);
  }
}
