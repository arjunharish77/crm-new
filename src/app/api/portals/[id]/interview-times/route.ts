import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { addTimes } from "@/lib/server/portals/interviews-staff";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await addTimes(user, (await params).id, await jsonBody(request, 8192)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The time couldn't be saved. Try again.");
  }
}
