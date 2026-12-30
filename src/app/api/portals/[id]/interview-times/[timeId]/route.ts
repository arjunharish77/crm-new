import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { removeTime } from "@/lib/server/portals/interviews-staff";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string; timeId: string }> }) {
  try {
    const user = await requireInternalUser(request), { id, timeId } = await params;
    return NextResponse.json(await removeTime(user, id, timeId));
  } catch (error) {
    return portalErrorResponse(error, "The time couldn't be removed. Try again.");
  }
}
