import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { createDiscount, listDiscounts } from "@/lib/server/portals/payments/catalog";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listDiscounts(user, new URL(request.url).searchParams.get("portalId")));
  } catch (error) {
    return portalErrorResponse(error, "The discounts couldn't be loaded. Try again.");
  }
}
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await createDiscount(user, await jsonBody(request)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The discount couldn't be saved. Try again.");
  }
}
