import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { decideRefund } from "@/lib/server/portals/payments/refunds";

type Params = { params: Promise<{ refundId: string }> };
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await decideRefund(user, (await params).refundId, await jsonBody(request)));
  } catch (error) {
    return portalErrorResponse(error, "The decision couldn't be saved. Try again.");
  }
}
