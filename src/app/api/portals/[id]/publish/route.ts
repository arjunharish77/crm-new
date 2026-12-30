import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { publishPortal } from "@/lib/server/portals/store";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await publishPortal(user, (await params).id, await jsonBody(request)));
  } catch (error) {
    return portalErrorResponse(error, "The portal couldn't be published. Try again.");
  }
}
