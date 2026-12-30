import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { makeLink } from "@/lib/server/portals/assets";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await makeLink(user, (await params).id, await jsonBody(request)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The link couldn't be made. Try again.");
  }
}
