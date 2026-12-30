import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { getVersion } from "@/lib/server/portals/store";

type Params = { params: Promise<{ id: string; versionId: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await getVersion(user, (await params).id, (await params).versionId));
  } catch (error) {
    return portalErrorResponse(error, "The version couldn't be loaded. Try again.");
  }
}
