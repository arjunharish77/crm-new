import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { inviteChoices, sendInvitation } from "@/lib/server/portals/invitations";

/** Which portals' links can be sent to a lead, and how. */
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await inviteChoices(user, new URL(request.url).searchParams.get("leadId") ?? ""));
  } catch (error) { return portalErrorResponse(error, "The portals couldn't be loaded. Try again."); }
}
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await sendInvitation(user, await jsonBody(request, 4096)));
  } catch (error) { return portalErrorResponse(error, "The link couldn't be sent. Try again."); }
}
