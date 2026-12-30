import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { resolveComment } from "@/lib/server/portals/team";

type Params = { params: Promise<{ id: string; commentId: string }> };

export async function PATCH(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await resolveComment(user, (await params).id, (await params).commentId, await jsonBody(request)));
  } catch (error) {
    return portalErrorResponse(error, "This couldn't be saved. Try again.");
  }
}
