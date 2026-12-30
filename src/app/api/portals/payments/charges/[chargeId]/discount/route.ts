import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { discountCharge, removeDiscount } from "@/lib/server/portals/payments/desk";

type Params = { params: Promise<{ chargeId: string }> };
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await discountCharge(user, (await params).chargeId, await jsonBody(request)));
  } catch (error) {
    return portalErrorResponse(error, "The discount couldn't be given. Try again.");
  }
}
export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    await removeDiscount(user, (await params).chargeId, { discountId: new URL(request.url).searchParams.get("discountId") });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "The discount couldn't be taken off. Try again.");
  }
}
