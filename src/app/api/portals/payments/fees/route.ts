import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { createFee, listFees } from "@/lib/server/portals/payments/catalog";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listFees(user, new URL(request.url).searchParams.get("portalId")));
  } catch (error) {
    return portalErrorResponse(error, "The fees couldn't be loaded. Try again.");
  }
}
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await createFee(user, await jsonBody(request)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The fee couldn't be saved. Try again.");
  }
}
