import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { listInterviews } from "@/lib/server/portals/interviews-staff";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listInterviews(user, new URL(request.url).searchParams));
  } catch (error) {
    return portalErrorResponse(error, "The interviews couldn't be loaded. Try again.");
  }
}
