import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { createPortal, listPortals } from "@/lib/server/portals/store";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listPortals(user));
  } catch (error) {
    return portalErrorResponse(error, "The portals couldn't be loaded. Try again.");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await createPortal(user, await jsonBody(request)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The portal couldn't be created. Try again.");
  }
}
