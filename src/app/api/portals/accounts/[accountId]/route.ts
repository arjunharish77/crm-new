import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { blockAccount } from "@/lib/server/portals/staff";

type Params = { params: Promise<{ accountId: string }> };

export async function PATCH(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    await blockAccount(user, (await params).accountId, await jsonBody(request));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "It couldn't be saved. Try again.");
  }
}
