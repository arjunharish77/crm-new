import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { makeSignInLinkForLead } from "@/lib/server/portals/staff-access";

/** For a lead: its account on this portal is made when there is none. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await makeSignInLinkForLead(user, (await params).id, await jsonBody(request, 1024)), { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return portalErrorResponse(error, "The sign-in link couldn't be made. Try again."); }
}
