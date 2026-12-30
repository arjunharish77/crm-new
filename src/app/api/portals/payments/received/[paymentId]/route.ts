import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { paymentHistory } from "@/lib/server/portals/payments/lists";

type Params = { params: Promise<{ paymentId: string }> };
export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await paymentHistory(user, (await params).paymentId));
  } catch (error) {
    return portalErrorResponse(error, "This payment couldn't be loaded. Try again.");
  }
}
