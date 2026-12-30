import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { listSubmissions } from "@/lib/server/portals/staff";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listSubmissions(user, new URL(request.url).searchParams));
  } catch (error) {
    return portalErrorResponse(error, "It couldn't be loaded. Try again.");
  }
}
