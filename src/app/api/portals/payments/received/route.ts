import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { listPayments } from "@/lib/server/portals/payments/lists";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listPayments(user, new URL(request.url).searchParams));
  } catch (error) {
    return portalErrorResponse(error, "The payments couldn't be loaded. Try again.");
  }
}
