import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { checkPaymentNow } from "@/lib/server/portals/payments/staff";

type Params = { params: Promise<{ paymentId: string }> };
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await checkPaymentNow(user, (await params).paymentId));
  } catch (error) {
    return portalErrorResponse(error, "The payment couldn't be checked. Try again.");
  }
}
