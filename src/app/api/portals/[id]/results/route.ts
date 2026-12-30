import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { portalResults } from "@/lib/server/portals/results";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request), chosen = new URL(request.url).searchParams;
    chosen.set("portalId", (await params).id);
    return NextResponse.json(await portalResults(user, chosen));
  } catch (error) {
    return portalErrorResponse(error, "The results couldn't be loaded. Try again.");
  }
}
