import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { countPayment } from "@/lib/server/portals/payments/desk";

type Params = { params: Promise<{ paymentId: string }> };
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    await countPayment(user, (await params).paymentId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "The payment couldn't be counted. Try again.");
  }
}
