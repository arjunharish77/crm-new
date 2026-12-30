import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { changeFee, deleteFee } from "@/lib/server/portals/payments/catalog";

type Params = { params: Promise<{ feeId: string }> };
export async function PATCH(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await changeFee(user, (await params).feeId, await jsonBody(request)));
  } catch (error) {
    return portalErrorResponse(error, "The fee couldn't be saved. Try again.");
  }
}
export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await deleteFee(user, (await params).feeId));
  } catch (error) {
    return portalErrorResponse(error, "The fee couldn't be deleted. Try again.");
  }
}
