import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { askAgain, waiveCharge } from "@/lib/server/portals/payments/desk";

type Params = { params: Promise<{ chargeId: string }> };
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    await waiveCharge(user, (await params).chargeId, await jsonBody(request));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "The fee couldn't be waived. Try again.");
  }
}
export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    await askAgain(user, (await params).chargeId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "The fee couldn't be asked for again. Try again.");
  }
}
