import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { moveDueDay } from "@/lib/server/portals/payments/desk";
import { chargeHistory } from "@/lib/server/portals/payments/lists";

type Params = { params: Promise<{ chargeId: string }> };
export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await chargeHistory(user, (await params).chargeId));
  } catch (error) {
    return portalErrorResponse(error, "This fee couldn't be loaded. Try again.");
  }
}
export async function PATCH(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    await moveDueDay(user, (await params).chargeId, await jsonBody(request));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "The day couldn't be saved. Try again.");
  }
}
