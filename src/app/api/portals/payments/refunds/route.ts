import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { listRefunds } from "@/lib/server/portals/payments/lists";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listRefunds(user, new URL(request.url).searchParams));
  } catch (error) {
    return portalErrorResponse(error, "The refunds couldn't be loaded. Try again.");
  }
}
