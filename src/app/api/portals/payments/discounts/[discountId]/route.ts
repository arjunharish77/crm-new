import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { changeDiscount, deleteDiscount } from "@/lib/server/portals/payments/catalog";

type Params = { params: Promise<{ discountId: string }> };
export async function PATCH(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await changeDiscount(user, (await params).discountId, await jsonBody(request)));
  } catch (error) {
    return portalErrorResponse(error, "The discount couldn't be saved. Try again.");
  }
}
export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await deleteDiscount(user, (await params).discountId));
  } catch (error) {
    return portalErrorResponse(error, "The discount couldn't be deleted. Try again.");
  }
}
