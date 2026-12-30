import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { fileBody } from "@/lib/server/portals/body";
import { addAsset, MAX_ASSET_MB } from "@/lib/server/portals/assets";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    const { bytes, fileName, get } = await fileBody(request, MAX_ASSET_MB);
    return NextResponse.json({ asset: await addAsset(user, (await params).id, { bytes, fileName, kind: get("kind") ?? undefined, alt: get("alt") ?? undefined, name: get("name") ?? undefined }) }, { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The file couldn't be uploaded. Try again.");
  }
}
