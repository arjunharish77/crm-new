import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { archivePortal, changePortal, getPortal } from "@/lib/server/portals/store";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await getPortal(user, (await params).id));
  } catch (error) {
    return portalErrorResponse(error, "The portal couldn't be loaded. Try again.");
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await changePortal(user, (await params).id, await jsonBody(request)));
  } catch (error) {
    return portalErrorResponse(error, "This couldn't be saved. Try again.");
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    await archivePortal(user, (await params).id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "The portal couldn't be deleted. Try again.");
  }
}
