import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { cancelSignInLink, makeSignInLink, signInLink } from "@/lib/server/portals/staff-access";

type Context = { params: Promise<{ accountId: string }> };
const once = { headers: { "Cache-Control": "no-store" } };

/** Whether there is a link that still works. The link itself is only in the answer that made it. */
export async function GET(request: Request, { params }: Context) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await signInLink(user, (await params).accountId), once);
  } catch (error) { return portalErrorResponse(error, "The sign-in link couldn't be loaded. Try again."); }
}
export async function POST(request: Request, { params }: Context) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await makeSignInLink(user, (await params).accountId), { status: 201, ...once });
  } catch (error) { return portalErrorResponse(error, "The sign-in link couldn't be made. Try again."); }
}
export async function DELETE(request: Request, { params }: Context) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await cancelSignInLink(user, (await params).accountId), once);
  } catch (error) { return portalErrorResponse(error, "The sign-in link couldn't be cancelled. Try again."); }
}
