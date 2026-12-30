import { NextResponse } from "next/server";
import { siteErrorResponse } from "@/lib/server/portals/errors";
import { myCharges } from "@/lib/server/portals/payments/visitor";
import { requireSitePerson } from "@/lib/server/portals/site";

/** Everything the signed-in person has to pay or has paid. */
export async function GET(request: Request) {
  try {
    return NextResponse.json({ charges: await myCharges(await requireSitePerson(request)) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return siteErrorResponse(error);
  }
}
