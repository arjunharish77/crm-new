import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { askRefund } from "@/lib/server/portals/payments/refunds";

type Params = { params: Promise<{ paymentId: string }> };
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await askRefund(user, (await params).paymentId, await jsonBody(request)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The refund couldn't be asked for. Try again.");
  }
}
