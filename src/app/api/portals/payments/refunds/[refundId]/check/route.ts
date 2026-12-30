import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { checkRefundNow } from "@/lib/server/portals/payments/staff";

type Params = { params: Promise<{ refundId: string }> };
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await checkRefundNow(user, (await params).refundId));
  } catch (error) {
    return portalErrorResponse(error, "The refund couldn't be checked. Try again.");
  }
}
