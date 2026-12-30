import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { assetResponse, changeAsset, removeAsset, staffAsset } from "@/lib/server/portals/assets";

type Params = { params: Promise<{ id: string; assetId: string }> };

export async function PATCH(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await changeAsset(user, (await params).id, (await params).assetId, await jsonBody(request)));
  } catch (error) {
    return portalErrorResponse(error, "This couldn't be saved. Try again.");
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    await removeAsset(user, (await params).id, (await params).assetId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "The file couldn't be removed. Try again.");
  }
}

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request), { id, assetId } = await params;
    return assetResponse(await staffAsset(user, id, assetId), "private, max-age=86400, immutable");
  } catch (error) {
    return portalErrorResponse(error, "The file couldn't be loaded. Try again.");
  }
}
