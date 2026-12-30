import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { createPaymentLink } from "@/lib/server/portals/payments/desk";

type Params = { params: Promise<{ chargeId: string }> };
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await createPaymentLink(user, (await params).chargeId, await jsonBody(request)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The payment link couldn't be made. Try again.");
  }
}
