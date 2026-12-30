import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { paymentChoices } from "@/lib/server/portals/payments/staff";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await paymentChoices(user));
  } catch (error) {
    return portalErrorResponse(error, "The choices couldn't be loaded. Try again.");
  }
}
