import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { removeTester } from "@/lib/server/portals/team";

type Params = { params: Promise<{ id: string; testerId: string }> };

export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await removeTester(user, (await params).id, (await params).testerId));
  } catch (error) {
    return portalErrorResponse(error, "The tester couldn't be removed. Try again.");
  }
}
