import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { changeConnection, deleteConnection } from "@/lib/server/portals/payments/connections";

type Params = { params: Promise<{ connectionId: string }> };
export async function PATCH(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await changeConnection(user, (await params).connectionId, await jsonBody(request)));
  } catch (error) {
    return portalErrorResponse(error, "The connection couldn't be saved. Try again.");
  }
}
export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    await deleteConnection(user, (await params).connectionId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "The connection couldn't be removed. Try again.");
  }
}
