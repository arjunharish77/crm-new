import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { portalOptions } from "@/lib/server/portals/team";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await portalOptions(user));
  } catch (error) {
    return portalErrorResponse(error, "The choices couldn't be loaded. Try again.");
  }
}
