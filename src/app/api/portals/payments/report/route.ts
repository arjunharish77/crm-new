import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { collectionReport } from "@/lib/server/portals/payments/lists";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await collectionReport(user, new URL(request.url).searchParams));
  } catch (error) {
    return portalErrorResponse(error, "The report couldn't be loaded. Try again.");
  }
}
