import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { removeInterviewer } from "@/lib/server/portals/interviews-staff";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string; userId: string }> }) {
  try {
    const user = await requireInternalUser(request), { id, userId } = await params;
    return NextResponse.json(await removeInterviewer(user, id, userId));
  } catch (error) {
    return portalErrorResponse(error, "They couldn't be removed. Try again.");
  }
}
