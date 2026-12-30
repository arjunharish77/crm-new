import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { listCharges } from "@/lib/server/portals/payments/lists";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listCharges(user, new URL(request.url).searchParams));
  } catch (error) {
    return portalErrorResponse(error, "The fees people owe couldn't be loaded. Try again.");
  }
}
