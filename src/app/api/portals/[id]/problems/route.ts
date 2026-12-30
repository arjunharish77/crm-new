import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { draftProblems } from "@/lib/server/portals/store";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await draftProblems(user, (await params).id));
  } catch (error) {
    return portalErrorResponse(error, "The draft couldn't be checked. Try again.");
  }
}
