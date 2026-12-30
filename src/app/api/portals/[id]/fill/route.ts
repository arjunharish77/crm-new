import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { fillChoices, startNew } from "@/lib/server/portals/staff-access";

/** What can be filled in for somebody on this portal. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await fillChoices(user, (await params).id));
  } catch (error) { return portalErrorResponse(error, "The forms couldn't be loaded. Try again."); }
}
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await startNew(user, (await params).id, await jsonBody(request, 8192)), { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return portalErrorResponse(error, "This couldn't be started. Try again."); }
}
